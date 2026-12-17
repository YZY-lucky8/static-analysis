'use strict';

const MAX_POST_DATA_CHARS = 8192;
const MAX_RESPONSE_BODY_CHARS = 8192;
const MAX_WS_PAYLOAD_CHARS = 4096;

function truncate(str, limit) {
  if (typeof str !== 'string') return str;
  if (str.length <= limit) return str;
  return `${str.slice(0, limit)}... [truncated ${str.length - limit} chars]`;
}

function truncateWithMeta(str, limit) {
  if (typeof str !== 'string') return { value: str, truncated: false };
  if (str.length <= limit) return { value: str, truncated: false };
  return {
    value: `${str.slice(0, limit)}... [truncated ${str.length - limit} chars]`,
    truncated: true
  };
}

function safeDomain(url) {
  try {
    return new URL(url).host;
  } catch (_) {
    return null;
  }
}

function isFaviconUrl(url) {
  try {
    return new URL(url).pathname === '/favicon.ico';
  } catch (_) {
    return false;
  }
}

const DEFAULT_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const ALLOWED_INTERNAL_PROTOCOLS = new Set([
  'chrome-extension:',
  'chrome:',
  'devtools:',
  'data:',
  'blob:',
  'about:',
  'filesystem:'
]);

function isAllowedNetworkUrl(url, allowHosts = []) {
  if (!url || typeof url !== 'string') return true;
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    return true;
  }
  if (ALLOWED_INTERNAL_PROTOCOLS.has(parsed.protocol)) {
    return true;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    const host = (parsed.hostname || '').toLowerCase();
    if (DEFAULT_LOOPBACK_HOSTS.has(host)) return true;
    for (const rawAllowed of allowHosts || []) {
      const allowed = String(rawAllowed || '').trim().toLowerCase();
      if (!allowed) continue;
      if (host === allowed || host.endsWith(`.${allowed}`)) return true;
    }
    return false;
  }
  return false;
}

function simplifyInitiator(initiator) {
  if (!initiator) return null;
  const out = { type: initiator.type || 'other' };
  if (initiator.url) out.url = initiator.url;
  if (typeof initiator.lineNumber === 'number') out.lineNumber = initiator.lineNumber;
  if (initiator.stack && Array.isArray(initiator.stack.callFrames)) {
    out.stack = initiator.stack.callFrames.slice(0, 5).map((f) => ({
      functionName: f.functionName || '(anonymous)',
      url: f.url || '',
      lineNumber: f.lineNumber,
      columnNumber: f.columnNumber
    }));
  }
  return out;
}

/**
 * 注入到非扩展网页的只读 DOM/样式变更观察 + T07 指纹 API 采集 Hook
 * 不依赖硬编码元素 ID，捕获扩展注入的脚本、iframe、悬浮层、样式表/根属性改写及指纹采集调用。
 */
const PAGE_AUDIT_INIT_SCRIPT = () => {
  if (location.protocol === 'chrome-extension:' || location.href === 'about:blank') return;
  if (window.__extAuditInstalled) return;
  window.__extAuditInstalled = true;

  const mutations = [];
  const seenMutKeys = new Set();
  let sentMutCount = 0;
  let pageSettled = false;

  const fingerprints = [];
  let sentFpCount = 0;

  const markSettled = () => {
    setTimeout(() => {
      pageSettled = true;
    }, 0);
  };
  if (document.readyState === 'interactive' || document.readyState === 'complete') {
    markSettled();
  } else {
    document.addEventListener('DOMContentLoaded', markSettled, { once: true });
  }

  function pushMutation(item) {
    if (mutations.length >= 200) return;
    const key = item.tag === 'html[attr]'
      ? `${item.tag}|${item.id || ''}|${item.className || ''}`
      : `${item.tag}|${item.id || ''}|${item.className || ''}|${item.src || ''}|${(item.textPreview || '').slice(0, 60)}`;
    if (seenMutKeys.has(key)) return;
    seenMutKeys.add(key);
    mutations.push(item);
  }

  function inspectElement(el, forceStyleCheck = false) {
    if (!el || el.nodeType !== 1) return;
    const tag = (el.tagName || '').toLowerCase();
    const id = el.id || null;
    const className = typeof el.className === 'string' && el.className.trim()
      ? el.className.trim().slice(0, 120)
      : null;
    const src = (el.getAttribute && (el.getAttribute('src') || el.getAttribute('href'))) || null;
    const styleAttr = (el.getAttribute && el.getAttribute('style')) || '';
    const relAttr = String((el.getAttribute && el.getAttribute('rel')) || '').toLowerCase();
    const hasDataAttr = Boolean(
      el.getAttributeNames && el.getAttributeNames().some((a) => a.startsWith('data-'))
    );
    const isExtensionResource = Boolean(src && src.startsWith('chrome-extension://'));
    const isScriptOrFrame = tag === 'script' || tag === 'iframe' || tag === 'object' || tag === 'embed';
    const isOverlay = /position\s*:\s*(fixed|sticky)/i.test(styleAttr);
    const isStyleNode = tag === 'style' || (tag === 'link' && relAttr === 'stylesheet');
    const isStyleInjection = isStyleNode && (
      pageSettled || forceStyleCheck || Boolean(id || className || hasDataAttr || isExtensionResource)
    );

    if (
      pageSettled ||
      isExtensionResource ||
      isOverlay ||
      isStyleInjection ||
      (isScriptOrFrame && document.readyState !== 'loading')
    ) {
      let textPreview = '';
      if (isStyleNode) {
        const cssLen = (el.textContent || '').trim().length;
        textPreview = cssLen > 0 ? `[stylesheet ${cssLen} chars]` : (src || '[stylesheet]');
      } else {
        textPreview = (el.textContent || '').trim().slice(0, 160);
      }
      pushMutation({
        timestamp: new Date().toISOString(),
        tag,
        id,
        className,
        src,
        textPreview,
        isExtensionResource,
        isOverlay,
        isScriptOrFrame,
        isStyleInjection
      });
    }
  }

  function scanExistingStyleInjections() {
    try {
      const nodes = document.querySelectorAll('style[id], style[class], link[rel="stylesheet"][href^="chrome-extension://"]');
      for (const n of nodes) {
        inspectElement(n, true);
      }
      if (document.documentElement && document.documentElement.getAttributeNames) {
        for (const attr of document.documentElement.getAttributeNames()) {
          if (attr.startsWith('data-')) {
            const val = String(document.documentElement.getAttribute(attr) || '').slice(0, 120);
            pushMutation({
              timestamp: new Date().toISOString(),
              tag: 'html[attr]',
              id: attr,
              className: val || null,
              src: null,
              textPreview: `${attr}=${val}`,
              isExtensionResource: false,
              isOverlay: false,
              isScriptOrFrame: false,
              isStyleInjection: true
            });
          }
        }
      }
    } catch (_) {}
  }

  const observer = new MutationObserver((records) => {
    for (const rec of records) {
      if (rec.type === 'childList') {
        for (const node of rec.addedNodes) {
          inspectElement(node);
        }
      } else if (
        rec.type === 'attributes' &&
        rec.target === document.documentElement &&
        rec.attributeName &&
        rec.attributeName.startsWith('data-')
      ) {
        const val = String(document.documentElement.getAttribute(rec.attributeName) || '').slice(0, 120);
        pushMutation({
          timestamp: new Date().toISOString(),
          tag: 'html[attr]',
          id: rec.attributeName,
          className: val || null,
          src: null,
          textPreview: `${rec.attributeName}=${val}`,
          isExtensionResource: false,
          isOverlay: false,
          isScriptOrFrame: false,
          isStyleInjection: true
        });
      }
    }
  });

  observer.observe(document.documentElement || document, {
    childList: true,
    subtree: true,
    attributes: true
  });

  window.__extAuditGetMutations = () => {
    scanExistingStyleInjections();
    return mutations.slice();
  };
  window.__extAuditDrainMutations = () => {
    scanExistingStyleInjections();
    const out = mutations.slice(sentMutCount);
    sentMutCount = mutations.length;
    return out;
  };

  // T07: 用户追踪与指纹采集只读 Hook（Canvas / WebGL / Audio）
  function recordFingerprint(api, category, detail) {
    if (fingerprints.length >= 100) return;
    fingerprints.push({
      timestamp: new Date().toISOString(),
      api,
      category,
      detail: detail ? String(detail).slice(0, 120) : null
    });
  }

  try {
    if (typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement.prototype) {
      const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
      if (typeof origToDataURL === 'function') {
        HTMLCanvasElement.prototype.toDataURL = function (...args) {
          recordFingerprint('HTMLCanvasElement.toDataURL', 'canvas', args[0] || 'image/png');
          return origToDataURL.apply(this, args);
        };
      }
      const origToBlob = HTMLCanvasElement.prototype.toBlob;
      if (typeof origToBlob === 'function') {
        HTMLCanvasElement.prototype.toBlob = function (...args) {
          recordFingerprint('HTMLCanvasElement.toBlob', 'canvas', args[1] || 'image/png');
          return origToBlob.apply(this, args);
        };
      }
    }
  } catch (_) {}

  try {
    if (typeof CanvasRenderingContext2D !== 'undefined' && CanvasRenderingContext2D.prototype) {
      const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
      if (typeof origGetImageData === 'function') {
        CanvasRenderingContext2D.prototype.getImageData = function (sx, sy, sw, sh, ...rest) {
          recordFingerprint('CanvasRenderingContext2D.getImageData', 'canvas', `${sw}x${sh}`);
          return origGetImageData.call(this, sx, sy, sw, sh, ...rest);
        };
      }
    }
  } catch (_) {}

  try {
    for (const ctorName of ['WebGLRenderingContext', 'WebGL2RenderingContext']) {
      const Ctor = window[ctorName];
      if (Ctor && Ctor.prototype && typeof Ctor.prototype.getParameter === 'function') {
        const origGetParam = Ctor.prototype.getParameter;
        Ctor.prototype.getParameter = function (pname) {
          recordFingerprint(`${ctorName}.getParameter`, 'webgl', `param=${pname}`);
          return origGetParam.call(this, pname);
        };
      }
    }
  } catch (_) {}

  try {
    for (const audioName of ['AudioContext', 'webkitAudioContext', 'OfflineAudioContext']) {
      const OrigAudio = window[audioName];
      if (typeof OrigAudio === 'function') {
        window[audioName] = new Proxy(OrigAudio, {
          construct(target, args, newTarget) {
            recordFingerprint(`${audioName}.construct`, 'audio', args.length ? `args=${args.length}` : null);
            return Reflect.construct(target, args, newTarget);
          }
        });
      }
    }
    if (typeof AnalyserNode !== 'undefined' && AnalyserNode.prototype && typeof AnalyserNode.prototype.getFloatFrequencyData === 'function') {
      const origFreq = AnalyserNode.prototype.getFloatFrequencyData;
      AnalyserNode.prototype.getFloatFrequencyData = function (...args) {
        recordFingerprint('AnalyserNode.getFloatFrequencyData', 'audio', null);
        return origFreq.apply(this, args);
      };
    }
  } catch (_) {}

  window.__extAuditDrainFingerprints = () => {
    const out = fingerprints.slice(sentFpCount);
    sentFpCount = fingerprints.length;
    return out;
  };
};

const DOM_MUTATION_INIT_SCRIPT = PAGE_AUDIT_INIT_SCRIPT;

const ISOLATED_FINGERPRINT_HOOK_EXPR = `(() => {
  if (window.__extAuditIsoFpInstalled) return;
  window.__extAuditIsoFpInstalled = true;
  function send(api, category, detail) {
    try {
      if (typeof window.__extAuditFpBinding === 'function') {
        window.__extAuditFpBinding(JSON.stringify({
          timestamp: new Date().toISOString(),
          api,
          category,
          detail: detail ? String(detail).slice(0, 120) : null
        }));
      }
    } catch (_) {}
  }
  try {
    if (typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement.prototype) {
      const o1 = HTMLCanvasElement.prototype.toDataURL;
      if (typeof o1 === 'function') {
        HTMLCanvasElement.prototype.toDataURL = function (...args) {
          send('HTMLCanvasElement.toDataURL', 'canvas', args[0] || 'image/png');
          return o1.apply(this, args);
        };
      }
      const o2 = HTMLCanvasElement.prototype.toBlob;
      if (typeof o2 === 'function') {
        HTMLCanvasElement.prototype.toBlob = function (...args) {
          send('HTMLCanvasElement.toBlob', 'canvas', args[1] || 'image/png');
          return o2.apply(this, args);
        };
      }
    }
  } catch (_) {}
  try {
    if (typeof CanvasRenderingContext2D !== 'undefined' && CanvasRenderingContext2D.prototype) {
      const o3 = CanvasRenderingContext2D.prototype.getImageData;
      if (typeof o3 === 'function') {
        CanvasRenderingContext2D.prototype.getImageData = function (sx, sy, sw, sh, ...rest) {
          send('CanvasRenderingContext2D.getImageData', 'canvas', sw + 'x' + sh);
          return o3.call(this, sx, sy, sw, sh, ...rest);
        };
      }
    }
  } catch (_) {}
  try {
    for (const cname of ['WebGLRenderingContext', 'WebGL2RenderingContext']) {
      const Ctor = window[cname];
      if (Ctor && Ctor.prototype && typeof Ctor.prototype.getParameter === 'function') {
        const og = Ctor.prototype.getParameter;
        Ctor.prototype.getParameter = function (pname) {
          send(cname + '.getParameter', 'webgl', 'param=' + pname);
          return og.call(this, pname);
        };
      }
    }
  } catch (_) {}
  try {
    for (const aname of ['AudioContext', 'webkitAudioContext', 'OfflineAudioContext']) {
      const OrigA = window[aname];
      if (typeof OrigA === 'function') {
        window[aname] = new Proxy(OrigA, {
          construct(target, args, newTarget) {
            send(aname + '.construct', 'audio', args.length ? 'args=' + args.length : null);
            return Reflect.construct(target, args, newTarget);
          }
        });
      }
    }
  } catch (_) {}
})()`;

/**
 * 外部无侵入观测器（Playwright BrowserContext + Page/Popup CDP）
 * 特点：
 *  - 捕获 Service Worker / Page / Popup 全量 HTTP(S) 请求（URL/Method/Headers/PostData/Response）
 *  - 捕获 Page/Popup 的 CDP initiator 调用栈与 WebSocket 帧
 *  - 捕获扩展安装或运行期间主动打开的新标签页（tabs.create）
 *  - 捕获 SW / Page / Popup 控制台日志与异常
 *  - 捕获只读 DOM 注入变更与 extension storage / alarms 快照
 */
class CdpObserver {
  constructor(options = {}) {
    this.ignoreFavicon = options.ignoreFavicon !== false;
    this.networkMode = options.networkMode === 'block_external' ? 'block_external' : 'observe_only';
    this.allowHosts = Array.isArray(options.allowHosts) ? options.allowHosts : [];
    this.scenario = 'boot';
    this.events = [];
    this.extensionId = null;

    this._knownPages = new WeakSet();
    this._runnerPages = new WeakSet();
    this._attachedPages = new WeakSet();
    this._attachPagePromises = new WeakMap();
    this._attachedWorkers = new WeakSet();
    this._blockedRequests = new WeakSet();
    this._cdpSessions = [];
    this._creatingRunnerPageCount = 0;

    // 关联 Playwright Request -> evidence entry，用于补全响应体/状态与 CDP initiator
    this._requestMap = new WeakMap();
    this._recentInitiators = new Map(); // url -> [{ method, initiator, ts }]
    this._wsUrls = new Map(); // requestId -> ws url

    this._inflightCount = 0;
    this._lastActivityAt = Date.now();
    this._pendingAsyncTasks = new Set();
    this._netReqSeq = 0;
  }

  nextNetworkRequestId() {
    this._netReqSeq += 1;
    return `net_req_${String(this._netReqSeq).padStart(4, '0')}`;
  }

  setScenario(name) {
    this.scenario = name;
  }

  setExtensionId(id) {
    this.extensionId = id;
  }

  markRunnerPage(page) {
    if (page) {
      this._runnerPages.add(page);
      this._knownPages.add(page);
    }
  }

  isRunnerPage(page) {
    return Boolean(page && this._runnerPages.has(page));
  }

  async openRunnerPage(context) {
    this._creatingRunnerPageCount += 1;
    try {
      const page = await context.newPage();
      this.markRunnerPage(page);
      await this._attachPage(context, page, false);
      return page;
    } finally {
      this._creatingRunnerPageCount = Math.max(0, this._creatingRunnerPageCount - 1);
    }
  }

  _touch() {
    this._lastActivityAt = Date.now();
  }

  _trackAsync(promise) {
    const p = Promise.resolve(promise).catch(() => {});
    this._pendingAsyncTasks.add(p);
    p.finally(() => this._pendingAsyncTasks.delete(p));
    return p;
  }

  addEvent(entry) {
    this._touch();
    const record = {
      scenario: entry.scenario || this.scenario,
      event: entry.event,
      source: entry.source || 'observer',
      timestamp: entry.timestamp || new Date().toISOString(),
      url: entry.url ?? null,
      method: entry.method ?? null,
      status: entry.status ?? null,
      evidence: entry.evidence || '',
      data: entry.data || null
    };
    this.events.push(record);
    return record;
  }

  /**
   * 绑定到刚启动的 BrowserContext（应在加载扩展之前调用，确保不漏安装期首包）
   */
  async attachContext(context) {
    // 预标记浏览器初始空白页，避免误判为扩展主动打开的新标签页
    for (const p of context.pages()) {
      this._runnerPages.add(p);
      this._knownPages.add(p);
      await this._attachPage(context, p, true);
    }

    // 注入只读 DOM/样式变更与 T07 指纹采集观察脚本
    await context.addInitScript(PAGE_AUDIT_INIT_SCRIPT);

    // 若启用外网阻断模式，在挂载扩展前安装全局路由拦截（放行 loopback、allowHosts 与扩展内部协议）
    if (this.networkMode === 'block_external') {
      await context.route('**/*', async (route) => {
        const req = route.request();
        const url = req.url();
        if (isAllowedNetworkUrl(url, this.allowHosts)) {
          await route.continue().catch(() => {});
          return;
        }
        this._blockedRequests.add(req);
        if (!this.ignoreFavicon || !isFaviconUrl(url)) {
          let record = this._requestMap.get(req);
          if (!record) {
            record = this._createNetworkRecord(req, { blockedByPolicy: true });
          }
          if (record) {
            record.data.outcome = 'blocked';
            record.data.blockedByPolicy = true;
            record.data.failed = true;
            record.data.failureText = 'blocked_by_policy (block_external)';
            record.evidence = `[已阻断外联] ${record.source} 尝试 ${record.method} ${url}${
              record.data.postData ? ` (body=${record.data.postData.length}B)` : ''
            }`;
          }
        }
        await route.abort('blockedbyclient').catch(() => {});
      });
    }

    // 监听新页面（包括扩展主动 tabs.create 打开的落地页与测试脚本打开的页面）
    context.on('page', (page) => {
      this._trackAsync(this._handleNewPage(context, page));
    });

    // 监听 MV3 Service Worker 创建（无侵入观察冷启动与 console）
    for (const sw of context.serviceWorkers()) {
      this._attachServiceWorker(sw);
    }
    context.on('serviceworker', (sw) => {
      this._attachServiceWorker(sw);
    });

    // 监听上下文级全量网络请求（关键：覆盖 MV3 Service Worker + Page + Popup）
    context.on('request', (req) => this._handleRequest(req));
    context.on('response', (res) => {
      this._trackAsync(this._handleResponse(res));
    });
    context.on('requestfailed', (req) => this._handleRequestFailed(req));
  }

  _attachServiceWorker(sw) {
    if (this._attachedWorkers.has(sw)) return;
    this._attachedWorkers.add(sw);

    const swUrl = sw.url();
    if (!this.extensionId && swUrl.startsWith('chrome-extension://')) {
      try {
        this.extensionId = new URL(swUrl).host;
      } catch (_) {}
    }

    this.addEvent({
      event: 'service_worker_started',
      source: 'service-worker',
      url: swUrl,
      evidence: `检测到扩展 Service Worker 启动: ${swUrl}`,
      data: { serviceWorkerUrl: swUrl, extensionId: this.extensionId }
    });

    sw.on('console', (msg) => {
      this.addEvent({
        event: 'console',
        source: 'service-worker',
        url: swUrl,
        evidence: `${msg.type()}: ${msg.text()}`,
        data: { level: msg.type(), text: msg.text() }
      });
    });

    sw.on('close', () => {
      this.addEvent({
        event: 'service_worker_stopped',
        source: 'service-worker',
        url: swUrl,
        evidence: `Service Worker 停止或挂起: ${swUrl}`
      });
    });
  }

  async _handleNewPage(context, page) {
    if (this._creatingRunnerPageCount > 0) {
      this.markRunnerPage(page);
    }
    const isKnown = this._knownPages.has(page);
    this._knownPages.add(page);
    const scenarioAtOpen = this.scenario;

    await this._attachPage(context, page, false);

    // 稍作等待以便扩展 tabs.create 打开的页面完成初步导航，再判断是否为扩展主动新开页
    if (!isKnown && !this._runnerPages.has(page)) {
      try {
        await page.waitForLoadState('domcontentloaded', { timeout: 3000 });
      } catch (_) {}
      // 二次确认不是 runner 刚创建并标记的页面
      if (!this._runnerPages.has(page)) {
        const openedUrl = page.url();
        let title = '';
        try {
          title = await page.title();
        } catch (_) {}
        if (openedUrl && openedUrl !== 'about:blank') {
          this.addEvent({
            scenario: scenarioAtOpen,
            event: 'tab_opened',
            source: 'extension-runtime',
            url: openedUrl,
            evidence: `扩展主动打开新标签页: ${openedUrl}${title ? ` (title="${title}")` : ''}`,
            data: { url: openedUrl, domain: safeDomain(openedUrl), title, unsolicited: true }
          });
        }
      }
    }
  }

  async _attachPage(context, page, isInitialBlank) {
    if (this._attachPagePromises.has(page)) {
      return this._attachPagePromises.get(page);
    }
    const attachPromise = (async () => {
      if (this._attachedPages.has(page)) return;
      this._attachedPages.add(page);

      const getPageSource = () => {
        const u = page.url() || '';
        return u.startsWith('chrome-extension://') ? 'popup' : 'page';
      };

      page.on('console', (msg) => {
        this.addEvent({
          event: 'console',
          source: getPageSource(),
          url: page.url() || null,
          evidence: `${msg.type()}: ${msg.text()}`,
          data: { level: msg.type(), text: msg.text() }
        });
      });

      page.on('pageerror', (err) => {
        this.addEvent({
          event: 'page_error',
          source: getPageSource(),
          url: page.url() || null,
          evidence: String(err),
          data: { message: err && err.message ? err.message : String(err) }
        });
      });

      if (isInitialBlank) return;

      // 挂载页面/Popup 级 CDP 会话，补充 initiator 调用栈、WebSocket 帧与隔离上下文指纹 Hook
      try {
        const cdp = await context.newCDPSession(page);
        this._cdpSessions.push(cdp);
        await cdp.send('Network.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Runtime.addBinding', { name: '__extAuditFpBinding' }).catch(() => {});

        cdp.on('Runtime.executionContextCreated', (params) => {
          const ctx = params.context || {};
          const aux = ctx.auxData || {};
          const origin = ctx.origin || '';
          if (aux.isDefault === false && origin.startsWith('chrome-extension://')) {
            cdp.send('Runtime.evaluate', {
              contextId: ctx.id,
              expression: ISOLATED_FINGERPRINT_HOOK_EXPR
            }).catch(() => {});
          }
        });

        cdp.on('Runtime.bindingCalled', (params) => {
          if (params.name !== '__extAuditFpBinding') return;
          try {
            const fp = JSON.parse(params.payload);
            this.addEvent({
              event: 'fingerprint_api_call',
              source: 'extension-isolated-hook',
              timestamp: fp.timestamp,
              url: page.url(),
              evidence: `检测到扩展隔离上下文指纹 API 调用: ${fp.api} (${fp.category})${fp.detail ? ` [${fp.detail}]` : ''}`,
              data: fp
            });
          } catch (_) {}
        });

        cdp.on('Network.requestWillBeSent', (params) => {
          const reqUrl = params.request && params.request.url;
          if (!reqUrl) return;
          const entry = {
            method: params.request.method,
            initiator: simplifyInitiator(params.initiator),
            ts: Date.now()
          };
          const list = this._recentInitiators.get(reqUrl) || [];
          list.push(entry);
          if (list.length > 5) list.shift();
          this._recentInitiators.set(reqUrl, list);
        });

        cdp.on('Network.webSocketCreated', (params) => {
          this._wsUrls.set(params.requestId, params.url);
          this.addEvent({
            event: 'websocket_created',
            source: getPageSource(),
            url: params.url,
            evidence: `建立 WebSocket 连接: ${params.url}`,
            data: {
              url: params.url,
              domain: safeDomain(params.url),
              initiator: simplifyInitiator(params.initiator)
            }
          });
        });

        cdp.on('Network.webSocketFrameSent', (params) => {
          const wsUrl = this._wsUrls.get(params.requestId) || null;
          const wsMeta = truncateWithMeta(params.response && params.response.payloadData, MAX_WS_PAYLOAD_CHARS);
          this.addEvent({
            event: 'websocket_frame_sent',
            source: getPageSource(),
            url: wsUrl,
            evidence: `WebSocket 发送数据 (${wsUrl || 'unknown'})`,
            data: { url: wsUrl, domain: safeDomain(wsUrl), payload: wsMeta.value, payloadTruncated: wsMeta.truncated }
          });
        });

        cdp.on('Network.webSocketFrameReceived', (params) => {
          const wsUrl = this._wsUrls.get(params.requestId) || null;
          const wsMeta = truncateWithMeta(params.response && params.response.payloadData, MAX_WS_PAYLOAD_CHARS);
          this.addEvent({
            event: 'websocket_frame_received',
            source: getPageSource(),
            url: wsUrl,
            evidence: `WebSocket 收到数据 (${wsUrl || 'unknown'})`,
            data: { url: wsUrl, domain: safeDomain(wsUrl), payload: wsMeta.value, payloadTruncated: wsMeta.truncated }
          });
        });
      } catch (_) {
        // 页面可能在 attach 前已关闭，忽略
      }
    })();
    this._attachPagePromises.set(page, attachPromise);
    return attachPromise;
  }

  _classifyRequestSource(req) {
    const sw = typeof req.serviceWorker === 'function' ? req.serviceWorker() : null;
    if (sw) return { source: 'service-worker', serviceWorkerUrl: sw.url() };
    try {
      const frame = req.frame();
      const frameUrl = frame ? frame.url() : '';
      if (frameUrl.startsWith('chrome-extension://')) {
        return { source: 'popup', frameUrl };
      }
      return { source: 'page', frameUrl };
    } catch (_) {
      return { source: 'page', frameUrl: null };
    }
  }

  _popInitiator(url, method) {
    const list = this._recentInitiators.get(url);
    if (!list || list.length === 0) return null;
    const idx = list.findIndex((i) => i.method === method);
    if (idx === -1) return null;
    const [found] = list.splice(idx, 1);
    return found.initiator;
  }

  _createNetworkRecord(req, extra = {}) {
    if (this._requestMap.has(req)) return this._requestMap.get(req);
    const url = req.url();
    const method = req.method();
    const { source, serviceWorkerUrl, frameUrl } = this._classifyRequestSource(req);
    const headers = req.headers();
    const postMeta = truncateWithMeta(req.postData(), MAX_POST_DATA_CHARS);
    const postData = postMeta.value;
    const redirectedFrom = req.redirectedFrom() ? req.redirectedFrom().url() : null;
    const initiator = this._popInitiator(url, method);
    const blockedByPolicy = Boolean(extra.blockedByPolicy || this._blockedRequests.has(req));
    const requestId = this.nextNetworkRequestId();

    const record = this.addEvent({
      event: 'network_request',
      source,
      url,
      method,
      status: null,
      evidence: blockedByPolicy
        ? `[已阻断外联] ${source} 尝试 ${method} ${url}${postData ? ` (body=${postData.length}B)` : ''}`
        : `${source} 发起 ${method} ${url}${postData ? ` (body=${postData.length}B)` : ''}`,
      data: {
        requestId,
        domain: safeDomain(url),
        resourceType: req.resourceType(),
        headers,
        postData: postData || null,
        postDataTruncated: postMeta.truncated,
        redirectedFrom,
        serviceWorkerUrl: serviceWorkerUrl || null,
        frameUrl: frameUrl || null,
        initiator,
        responseHeaders: null,
        responseBody: null,
        responseBodyTruncated: false,
        outcome: blockedByPolicy ? 'blocked' : 'attempted',
        blockedByPolicy,
        failed: blockedByPolicy,
        failureText: blockedByPolicy ? 'blocked_by_policy (block_external)' : null
      }
    });

    this._requestMap.set(req, record);
    return record;
  }

  _handleRequest(req) {
    const url = req.url();
    if (this.ignoreFavicon && isFaviconUrl(url)) return;
    if (this._requestMap.has(req)) return;

    this._inflightCount += 1;
    this._touch();
    this._createNetworkRecord(req);
  }

  async _handleResponse(res) {
    const req = res.request();
    const record = this._requestMap.get(req);
    this._inflightCount = Math.max(0, this._inflightCount - 1);
    this._touch();

    if (!record) return;

    const status = res.status();
    record.status = status;
    record.data.responseHeaders = res.headers();
    if (!this._blockedRequests.has(req)) {
      record.data.outcome = 'response_received';
    }

    // 仅对文本/JSON/JS 响应抓取截断后的响应体，跳过二进制媒体流
    const ct = (record.data.responseHeaders['content-type'] || '').toLowerCase();
    const isTextLike =
      !ct || ct.includes('json') || ct.includes('text') || ct.includes('javascript') || ct.includes('xml');
    if (isTextLike) {
      try {
        const text = await res.text();
        const respMeta = truncateWithMeta(text, MAX_RESPONSE_BODY_CHARS);
        record.data.responseBody = respMeta.value;
        record.data.responseBodyTruncated = respMeta.truncated;
      } catch (_) {
        record.data.responseBody = null;
        record.data.responseBodyTruncated = false;
      }
    }

    record.evidence = `${record.source} 发起 ${record.method} ${record.url} -> HTTP ${status}${
      record.data.postData ? ` (body=${record.data.postData.length}B)` : ''
    }`;
  }

  _handleRequestFailed(req) {
    const record = this._requestMap.get(req);
    this._inflightCount = Math.max(0, this._inflightCount - 1);
    this._touch();

    if (this._blockedRequests.has(req)) {
      if (record) {
        record.data.outcome = 'blocked';
        record.data.blockedByPolicy = true;
        record.data.failed = true;
        record.data.failureText = 'blocked_by_policy (block_external)';
        record.evidence = `[已阻断外联] ${record.source} 尝试 ${record.method} ${record.url}${
          record.data.postData ? ` (body=${record.data.postData.length}B)` : ''
        }`;
      }
      return;
    }

    const errorText = req.failure() ? req.failure().errorText : 'unknown failure';
    if (record) {
      record.data.outcome = 'failed';
      record.data.failed = true;
      record.data.failureText = errorText;
      record.evidence = `${record.source} 发起 ${record.method} ${record.url} 失败: ${errorText}`;
    } else if (!this.ignoreFavicon || !isFaviconUrl(req.url())) {
      const { source } = this._classifyRequestSource(req);
      this.addEvent({
        event: 'network_request_failed',
        source,
        url: req.url(),
        method: req.method(),
        evidence: `${source} 请求失败: ${errorText}`,
        data: { domain: safeDomain(req.url()), outcome: 'failed', failureText: errorText }
      });
    }
  }

  /**
   * 采集页面上外部 MutationObserver 观测到的 DOM / 样式注入行为（按次 drain，避免多场景重复计数）
   */
  async collectDomMutations(page, scenarioName) {
    try {
      const mutations = await page.evaluate(() => {
        if (typeof window.__extAuditDrainMutations === 'function') return window.__extAuditDrainMutations();
        if (typeof window.__extAuditGetMutations === 'function') return window.__extAuditGetMutations();
        return [];
      });
      for (const m of mutations) {
        const clsPart = m.className ? `.${m.className.split(/\s+/).slice(0, 2).join('.')}` : '';
        this.addEvent({
          scenario: scenarioName || this.scenario,
          event: 'dom_injection',
          source: 'page-dom-observer',
          timestamp: m.timestamp,
          url: page.url(),
          evidence: `检测到页面 DOM/样式变更 <${m.tag}>${m.id ? `#${m.id}` : ''}${clsPart}${
            m.src ? ` src=${m.src}` : ''
          }${m.textPreview ? ` "${m.textPreview}"` : ''}`,
          data: m
        });
      }
      return mutations;
    } catch (_) {
      return [];
    }
  }

  /**
   * 采集 T07 指纹 API 调用记录（Canvas / WebGL / Audio）
   */
  async collectFingerprints(page, scenarioName) {
    try {
      const calls = await page.evaluate(() =>
        typeof window.__extAuditDrainFingerprints === 'function' ? window.__extAuditDrainFingerprints() : []
      );
      for (const fp of calls) {
        this.addEvent({
          scenario: scenarioName || this.scenario,
          event: 'fingerprint_api_call',
          source: 'page-fingerprint-hook',
          timestamp: fp.timestamp,
          url: page.url(),
          evidence: `检测到指纹相关 API 调用: ${fp.api} (${fp.category})${fp.detail ? ` [${fp.detail}]` : ''}`,
          data: fp
        });
      }
      return calls;
    } catch (_) {
      return [];
    }
  }

  /**
   * 采集页面静态结构与资源数量快照（domNodes / resourceEntries / localStorageKeys / styles）
   */
  async collectPageMetrics(page, scenarioName) {
    try {
      const metrics = await page.evaluate(() => {
        const lsKeys = [];
        try {
          for (let i = 0; i < Math.min(localStorage.length, 30); i += 1) {
            lsKeys.push(localStorage.key(i));
          }
        } catch (_) {}
        return {
          domNodes: document.getElementsByTagName('*').length,
          localStorageKeys: lsKeys.length,
          localStorageKeyNames: lsKeys,
          resourceEntries: performance.getEntriesByType ? performance.getEntriesByType('resource').length : 0,
          styleElements: document.querySelectorAll('style').length,
          adoptedStyleSheets: document.adoptedStyleSheets ? document.adoptedStyleSheets.length : 0,
          rootDataAttrs: document.documentElement && document.documentElement.getAttributeNames
            ? document.documentElement.getAttributeNames().filter((a) => a.startsWith('data-'))
            : []
        };
      });
      this.addEvent({
        scenario: scenarioName || this.scenario,
        event: 'page_metrics_snapshot',
        source: 'page-metrics',
        url: page.url(),
        evidence: `页面指标快照: DOM节点=${metrics.domNodes}, style标签=${metrics.styleElements}, 资源数=${metrics.resourceEntries}, localStorage键=${metrics.localStorageKeys}`,
        data: metrics
      });
      return metrics;
    } catch (_) {
      return null;
    }
  }

  /**
   * 对扩展后台状态进行只读快照（绝不修改或清空扩展的 storage）
   */
  async snapshotExtensionState(sw) {
    if (!sw) return { storageLocal: null, alarms: null };
    try {
      return await sw.evaluate(async () => {
        const result = { storageLocal: null, alarms: null };
        try {
          if (chrome && chrome.storage && chrome.storage.local) {
            const all = await chrome.storage.local.get(null);
            const sanitized = {};
            for (const [k, v] of Object.entries(all || {})) {
              const s = JSON.stringify(v);
              sanitized[k] = s && s.length > 512 ? `${s.slice(0, 512)}...` : v;
            }
            result.storageLocal = sanitized;
          }
        } catch (_) {}

        try {
          if (chrome && chrome.alarms && typeof chrome.alarms.getAll === 'function') {
            const alarms = await chrome.alarms.getAll();
            result.alarms = (alarms || []).map((a) => ({
              name: a.name,
              scheduledTime: a.scheduledTime,
              periodInMinutes: a.periodInMinutes ?? null
            }));
          }
        } catch (_) {}

        return result;
      });
    } catch (_) {
      return { storageLocal: null, alarms: null };
    }
  }

  /**
   * 条件等待：等待网络与事件流静默（替代固定 sleep，解决 B3）
   */
  async waitForIdle(options = {}) {
    const idleMs = options.idleMs ?? 500;
    const minWaitMs = options.minWaitMs ?? 300;
    const maxWaitMs = options.maxWaitMs ?? 4000;
    const shouldAbort = typeof options.shouldAbort === 'function' ? options.shouldAbort : null;
    const started = Date.now();

    while (Date.now() - started < maxWaitMs) {
      if (shouldAbort && shouldAbort()) break;
      const elapsed = Date.now() - started;
      const sinceLast = Date.now() - this._lastActivityAt;
      if (elapsed >= minWaitMs && this._inflightCount === 0 && sinceLast >= idleMs) {
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
      if (shouldAbort && shouldAbort()) break;
    }

    if (shouldAbort && shouldAbort()) return;

    if (this._pendingAsyncTasks.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this._pendingAsyncTasks)),
        new Promise((r) => setTimeout(r, 500))
      ]);
    }
  }
}

module.exports = {
  CdpObserver,
  isAllowedNetworkUrl,
  PAGE_AUDIT_INIT_SCRIPT,
  DOM_MUTATION_INIT_SCRIPT,
  MAX_POST_DATA_CHARS,
  MAX_RESPONSE_BODY_CHARS,
  MAX_WS_PAYLOAD_CHARS
};
