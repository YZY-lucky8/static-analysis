'use strict';

const { scanForHoneytokens } = require('./honeytoken-server');

const SCHEMA_VERSION = '2.0';

/**
 * 汇总外部无侵入观测数据、执行诱饵敏感数据外传扫描、按时间戳全局排序并生成 Schema v2 报告
 */
function buildReport({
  manifestInfo,
  extensionId,
  sourcePackage,
  networkMode,
  browserInfo,
  startedAt,
  finishedAt,
  status,
  stopReason,
  cleanupStatus,
  extensionLoaded,
  error,
  coverage,
  events,
  honeytokens,
  storageSnapshots,
  screenshots,
  actions,
  collectorStatus
}) {
  // 1. 严格按 timestamp 升序排序（彻底解决 B9）
  const sortedEvents = events
    .slice()
    .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));

  // 2. 扫描所有网络请求与 WebSocket 发送帧中的敏感诱饵外传，并聚合阻断尝试、指纹与页面指标
  const sensitiveDataExfiltrations = [];
  const externalDomainsMap = new Map(); // domain -> { domain, count, sources: Set, sampleUrls: [] }
  const networkStats = { total: 0, bySource: {}, failed: 0, blocked: 0 };
  const blockedExternalRequests = [];
  const webSocketsMap = new Map(); // url -> { url, domain, createdCount, framesSent, framesReceived }
  const fingerprintCallsList = [];
  const fingerprintByCategory = {};
  const fingerprintByApi = {};
  const pageMetrics = [];
  const unsolicitedTabs = [];
  const domInjections = [];

  for (const ev of sortedEvents) {
    if (ev.event === 'network_request') {
      networkStats.total += 1;
      networkStats.bySource[ev.source] = (networkStats.bySource[ev.source] || 0) + 1;
      if (ev.data && ev.data.blockedByPolicy) {
        networkStats.blocked += 1;
        blockedExternalRequests.push({
          scenario: ev.scenario,
          timestamp: ev.timestamp,
          source: ev.source,
          method: ev.method,
          url: ev.url,
          domain: ev.data.domain || null,
          resourceType: ev.data.resourceType || null,
          reason: ev.data.failureText || 'blocked_by_policy'
        });
      }
      if (ev.data && ev.data.failed) networkStats.failed += 1;

      const url = ev.url || '';
      const isExtensionInternal = url.startsWith('chrome-extension://');
      const domain = ev.data && ev.data.domain;

      if (!isExtensionInternal && domain) {
        if (!externalDomainsMap.has(domain)) {
          externalDomainsMap.set(domain, {
            domain,
            count: 0,
            sources: new Set(),
            sampleUrls: []
          });
        }
        const entry = externalDomainsMap.get(domain);
        entry.count += 1;
        entry.sources.add(ev.source);
        if (entry.sampleUrls.length < 5 && !entry.sampleUrls.includes(url)) {
          entry.sampleUrls.push(url);
        }
      }

      // 扫描诱饵外传（排除本地测试页自身 GET 加载；重点检查扩展或页面发出的非页面文档请求）
      const isInitialTestDoc =
        ev.source === 'page' && ev.method === 'GET' && ev.data && ev.data.resourceType === 'document';
      if (!isInitialTestDoc && honeytokens) {
        const inspectParts = [
          { location: 'url', text: url },
          { location: 'postData', text: (ev.data && ev.data.postData) || '' },
          {
            location: 'headers',
            text: ev.data && ev.data.headers ? JSON.stringify(ev.data.headers) : ''
          }
        ];
        for (const part of inspectParts) {
          const hits = scanForHoneytokens(part.text, honeytokens);
          for (const hit of hits) {
            sensitiveDataExfiltrations.push({
              scenario: ev.scenario,
              timestamp: ev.timestamp,
              source: ev.source,
              url,
              method: ev.method,
              location: part.location,
              tokenType: hit.tokenType,
              encoding: hit.encoding
            });
          }
        }
      }
    } else if (ev.event === 'websocket_created' || ev.event === 'websocket_frame_sent' || ev.event === 'websocket_frame_received') {
      const wsUrl = ev.url || (ev.data && ev.data.url) || '(unknown)';
      if (!webSocketsMap.has(wsUrl)) {
        webSocketsMap.set(wsUrl, {
          url: wsUrl,
          domain: (ev.data && ev.data.domain) || null,
          createdCount: 0,
          framesSent: 0,
          framesReceived: 0
        });
      }
      const wsEntry = webSocketsMap.get(wsUrl);
      if (ev.event === 'websocket_created') wsEntry.createdCount += 1;
      else if (ev.event === 'websocket_frame_sent') {
        wsEntry.framesSent += 1;
        if (honeytokens) {
          const payload = (ev.data && ev.data.payload) || '';
          const hits = scanForHoneytokens(payload, honeytokens);
          for (const hit of hits) {
            sensitiveDataExfiltrations.push({
              scenario: ev.scenario,
              timestamp: ev.timestamp,
              source: ev.source,
              url: ev.url,
              method: 'WEBSOCKET',
              location: 'ws_payload',
              tokenType: hit.tokenType,
              encoding: hit.encoding
            });
          }
        }
      } else if (ev.event === 'websocket_frame_received') {
        wsEntry.framesReceived += 1;
      }
    } else if (ev.event === 'tab_opened' && ev.data && ev.data.unsolicited) {
      unsolicitedTabs.push({
        scenario: ev.scenario,
        timestamp: ev.timestamp,
        url: ev.url,
        domain: ev.data.domain || null,
        title: ev.data.title || ''
      });
    } else if (ev.event === 'dom_injection' && ev.data) {
      domInjections.push({
        scenario: ev.scenario,
        timestamp: ev.timestamp,
        pageUrl: ev.url,
        tag: ev.data.tag,
        id: ev.data.id,
        className: ev.data.className || null,
        src: ev.data.src,
        isOverlay: ev.data.isOverlay,
        isScriptOrFrame: ev.data.isScriptOrFrame,
        isExtensionResource: ev.data.isExtensionResource,
        isStyleInjection: Boolean(ev.data.isStyleInjection),
        textPreview: ev.data.textPreview
      });
    } else if (ev.event === 'fingerprint_api_call' && ev.data) {
      const cat = ev.data.category || 'unknown';
      const api = ev.data.api || 'unknown';
      fingerprintByCategory[cat] = (fingerprintByCategory[cat] || 0) + 1;
      fingerprintByApi[api] = (fingerprintByApi[api] || 0) + 1;
      fingerprintCallsList.push({
        scenario: ev.scenario,
        timestamp: ev.timestamp,
        pageUrl: ev.url,
        api,
        category: cat,
        detail: ev.data.detail || null
      });
    } else if (ev.event === 'page_metrics_snapshot' && ev.data) {
      pageMetrics.push({
        scenario: ev.scenario,
        timestamp: ev.timestamp,
        pageUrl: ev.url,
        ...ev.data
      });
    }
  }

  // 把诱饵命中也记录为显式高置信度证据事件（并保持按时间戳排序）
  for (const leak of sensitiveDataExfiltrations) {
    sortedEvents.push({
      scenario: leak.scenario,
      event: 'sensitive_data_exfiltration',
      source: 'honeytoken-detector',
      timestamp: leak.timestamp,
      url: leak.url,
      method: leak.method,
      status: null,
      evidence: `检测到敏感诱饵外传: tokenType=${leak.tokenType} (${leak.encoding}) 出现在 ${leak.source} 发往 ${leak.url} 的 ${leak.location}`,
      data: leak
    });
  }
  sortedEvents.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));

  // 3. 汇总 storage / alarms 变化
  const storageKeysObserved = new Set();
  const alarmsObserved = new Map();
  for (const snap of storageSnapshots || []) {
    if (snap && snap.storageLocal) {
      for (const k of Object.keys(snap.storageLocal)) {
        storageKeysObserved.add(k);
      }
    }
    if (snap && Array.isArray(snap.alarms)) {
      for (const a of snap.alarms) {
        alarmsObserved.set(a.name, a);
      }
    }
  }

  // 4. 统计 countsByScenario 与 countsByEvent
  const countsByScenario = {};
  const countsByEvent = {};
  for (const ev of sortedEvents) {
    countsByScenario[ev.scenario] = (countsByScenario[ev.scenario] || 0) + 1;
    countsByEvent[ev.event] = (countsByEvent[ev.event] || 0) + 1;
  }

  const externalDomains = Array.from(externalDomainsMap.values()).map((d) => ({
    domain: d.domain,
    count: d.count,
    sources: Array.from(d.sources),
    sampleUrls: d.sampleUrls
  }));

  const durationMs =
    startedAt && finishedAt ? Math.max(0, new Date(finishedAt) - new Date(startedAt)) : null;

  const safeManifest = manifestInfo || {
    dir: null,
    name: null,
    version: null,
    manifestVersion: null,
    permissions: [],
    hostPermissions: [],
    background: { type: 'none' },
    popup: null,
    contentScripts: [],
    manifestSha256: null
  };

  return {
    meta: {
      schemaVersion: SCHEMA_VERSION,
      project: 'Chromium Extension Dynamic Analysis Engine',
      observationMode: 'external-non-intrusive-cdp',
      networkMode: networkMode || 'observe_only',
      extension: {
        id: extensionId || null,
        dir: safeManifest.dir,
        name: safeManifest.name,
        version: safeManifest.version,
        manifestVersion: safeManifest.manifestVersion,
        permissions: safeManifest.permissions,
        hostPermissions: safeManifest.hostPermissions,
        backgroundType: safeManifest.background ? safeManifest.background.type : 'none',
        popup: safeManifest.popup,
        contentScriptsCount: Array.isArray(safeManifest.contentScripts) ? safeManifest.contentScripts.length : 0,
        manifestSha256: safeManifest.manifestSha256,
        sourcePackage: sourcePackage || null
      },
      browser: (browserInfo && browserInfo.browser) || 'Chromium (Playwright)',
      browserVersion: (browserInfo && browserInfo.browserVersion) || null,
      headless: Boolean(browserInfo && browserInfo.headless),
      node: process.version,
      startedAt,
      finishedAt,
      durationMs,
      status: status || 'completed',
      stopReason: stopReason || (status === 'completed' ? 'completed' : 'error'),
      cleanupStatus: cleanupStatus || 'completed',
      extensionLoaded: typeof extensionLoaded === 'boolean' ? extensionLoaded : Boolean(extensionId || (coverage && coverage.loadMethod)),
      error: error || null
    },
    coverage,
    collectorStatus: collectorStatus || null,
    actions: Array.isArray(actions) ? actions : [],
    findings: {
      networkRequests: networkStats,
      blockedExternalRequests,
      externalDomains,
      webSockets: Array.from(webSocketsMap.values()),
      unsolicitedTabs,
      domInjections,
      fingerprintCalls: {
        total: fingerprintCallsList.length,
        byCategory: fingerprintByCategory,
        byApi: fingerprintByApi,
        calls: fingerprintCallsList
      },
      pageMetrics,
      sensitiveDataExfiltrations,
      storageLocalKeys: Array.from(storageKeysObserved),
      alarmsRegistered: Array.from(alarmsObserved.values())
    },
    countsByScenario,
    countsByEvent,
    artifacts: {
      screenshots: Array.isArray(screenshots) ? screenshots : []
    },
    evidence: sortedEvents
  };
}

module.exports = {
  SCHEMA_VERSION,
  buildReport
};
