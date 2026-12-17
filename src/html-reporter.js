'use strict';

/**
 * 零依赖离线 HTML 可视化报告生成器（单扩展详情页 + 双扩展对照页）
 *
 * 原则：
 *  1. 全部数据严格源自真实 Schema v2.0 evidence.json 与实拍截图，绝不编造任何指标；
 *  2. 全部扩展可控字符串均经过严格 HTML/JS 转义，杜绝报告页面 XSS 风险；
 *  3. 零外部 CDN，截图以 Base64 内联，生成的单文件 HTML 可直接离线双击打开用于组会汇报。
 */

const fs = require('fs');
const path = require('path');

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || Number.isNaN(ms)) return '-';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s (${ms} ms)`;
}

function formatOffset(baseIso, curIso) {
  if (!baseIso || !curIso) return '+0.00s';
  const diff = new Date(curIso).getTime() - new Date(baseIso).getTime();
  if (Number.isNaN(diff)) return '+0.00s';
  const sign = diff >= 0 ? '+' : '-';
  return `${sign}${(Math.abs(diff) / 1000).toFixed(2)}s`;
}

/**
 * 读取真实截图文件并转为内联 data URI（文件不存在时忽略，不伪造图片）
 */
function loadInlineScreenshots(report, fallbackBaseDir = null) {
  const list = (report && report.artifacts && Array.isArray(report.artifacts.screenshots))
    ? report.artifacts.screenshots
    : [];
  const results = [];
  for (const item of list) {
    let imgPath = item.path;
    if ((!imgPath || !fs.existsSync(imgPath)) && fallbackBaseDir && item.filename) {
      const candidate = path.join(fallbackBaseDir, item.filename);
      if (fs.existsSync(candidate)) imgPath = candidate;
    }
    if (!imgPath || !fs.existsSync(imgPath)) continue;
    try {
      const buf = fs.readFileSync(imgPath);
      results.push({
        scenario: item.scenario || '',
        label: item.label || item.filename || 'screenshot',
        filename: item.filename || path.basename(imgPath),
        url: item.url || '',
        title: item.title || '',
        timestamp: item.timestamp || '',
        sizeBytes: buf.length,
        dataUri: `data:image/png;base64,${buf.toString('base64')}`
      });
    } catch (_) {
      // ignore unreadable screenshot
    }
  }
  return results;
}

/**
 * 尝试从真实抓到的网络请求 postData 中解码长 Base64 片段，便于在汇报时直观对照原文与解码内容
 */
function extractDecodedBase64Snippets(text) {
  if (!text || typeof text !== 'string') return [];
  const matches = text.match(/[A-Za-z0-9+/]{24,}={0,2}/g) || [];
  const out = [];
  const seen = new Set();
  for (const cand of matches.slice(0, 10)) {
    if (seen.has(cand)) continue;
    seen.add(cand);
    try {
      const decoded = Buffer.from(cand, 'base64').toString('utf8');
      // 仅保留可读文本片段（排除纯乱码二进制）
      if (decoded && /^[\x09\x0a\x0d\x20-\x7e\u4e00-\u9fff]+$/.test(decoded)) {
        out.push({ encoded: cand, decoded });
      }
    } catch (_) {}
  }
  return out;
}

function buildExfiltrationEvidencePairs(report) {
  const leaks = (report.findings && report.findings.sensitiveDataExfiltrations) || [];
  if (leaks.length === 0) return [];
  const netEvents = (report.evidence || []).filter(
    (e) => e.event === 'network_request' || e.event === 'websocket_frame_sent'
  );

  // 按 (timestamp + url + method + source) 归并同一请求携带的多个诱饵
  const grouped = new Map();
  for (const leak of leaks) {
    const key = `${leak.timestamp}|${leak.method}|${leak.url}|${leak.source}`;
    if (!grouped.has(key)) {
      const matchedNet = netEvents.find(
        (e) =>
          e.timestamp === leak.timestamp &&
          e.url === leak.url &&
          (e.method === leak.method || leak.method === 'WEBSOCKET')
      );
      const rawPayload = matchedNet && matchedNet.data
        ? (matchedNet.data.postData || matchedNet.data.payload || '')
        : '';
      grouped.set(key, {
        scenario: leak.scenario,
        timestamp: leak.timestamp,
        source: leak.source,
        method: leak.method,
        url: leak.url,
        location: leak.location,
        tokens: [],
        rawPayload,
        decodedSnippets: extractDecodedBase64Snippets(rawPayload)
      });
    }
    grouped.get(key).tokens.push({
      tokenType: leak.tokenType,
      encoding: leak.encoding
    });
  }
  return Array.from(grouped.values());
}

const SHARED_CSS = `
:root {
  --bg: #f1f5f9;
  --surface: #ffffff;
  --surface-alt: #f8fafc;
  --border: #e2e8f0;
  --text: #0f172a;
  --muted: #475569;
  --subtle: #64748b;
  --blue: #1d4ed8;
  --blue-bg: #eff6ff;
  --blue-bd: #bfdbfe;
  --green: #047857;
  --green-bg: #ecfdf5;
  --green-bd: #a7f3d0;
  --amber: #b45309;
  --amber-bg: #fffbeb;
  --amber-bd: #fde68a;
  --red: #b91c1c;
  --red-bg: #fef2f2;
  --red-bd: #fecaca;
  --purple: #6d28d9;
  --purple-bg: #f5f3ff;
  --purple-bd: #ddd6fe;
  --radius: 10px;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 24px 28px 48px;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  line-height: 1.55;
}
.container { max-width: 1280px; margin: 0 auto; }
.header {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 20px 24px;
  margin-bottom: 18px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
}
.header-top {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.title { margin: 0; font-size: 21px; font-weight: 700; color: var(--text); }
.subtitle { margin: 6px 0 0; color: var(--muted); font-size: 13px; }
.meta-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px 18px;
  margin-top: 14px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  font-size: 13px;
}
@media (max-width: 860px) {
  .meta-grid { grid-template-columns: 1fr; }
}
.meta-item span.k { color: var(--subtle); display: block; font-size: 12px; }
.meta-item span.v { font-weight: 600; word-break: break-all; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px; }

.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid transparent;
  vertical-align: middle;
}
.badge-blue { color: var(--blue); background: var(--blue-bg); border-color: var(--blue-bd); }
.badge-green { color: var(--green); background: var(--green-bg); border-color: var(--green-bd); }
.badge-amber { color: var(--amber); background: var(--amber-bg); border-color: var(--amber-bd); }
.badge-red { color: var(--red); background: var(--red-bg); border-color: var(--red-bd); }
.badge-purple { color: var(--purple); background: var(--purple-bg); border-color: var(--purple-bd); }
.badge-slate { color: var(--muted); background: var(--surface-alt); border-color: var(--border); }

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(155px, 1fr));
  gap: 12px;
  margin-bottom: 18px;
}
.kpi {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px 16px;
}
.kpi.kpi-danger { background: var(--red-bg); border-color: var(--red-bd); }
.kpi.kpi-warn { background: var(--amber-bg); border-color: var(--amber-bd); }
.kpi.kpi-ok { background: var(--green-bg); border-color: var(--green-bd); }
.kpi .label { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
.kpi .val { font-size: 24px; font-weight: 700; line-height: 1.2; }
.kpi.kpi-danger .val { color: var(--red); }
.kpi.kpi-warn .val { color: var(--amber); }
.kpi.kpi-ok .val { color: var(--green); }
.kpi .sub { font-size: 11.5px; color: var(--subtle); margin-top: 4px; }

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 18px 20px;
  margin-bottom: 18px;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.03);
}
.card h2 {
  margin: 0 0 12px;
  font-size: 16px;
  font-weight: 700;
  display: flex;
  align-items: center;
  gap: 8px;
}
.card h3 { margin: 14px 0 8px; font-size: 14px; color: var(--text); }

.callout {
  border-radius: 8px;
  padding: 11px 14px;
  font-size: 13px;
  margin-top: 10px;
  border: 1px solid var(--amber-bd);
  background: var(--amber-bg);
  color: #78350f;
}
.callout-danger {
  border-color: var(--red-bd);
  background: var(--red-bg);
  color: #7f1d1d;
}
.callout-info {
  border-color: var(--blue-bd);
  background: var(--blue-bg);
  color: #1e3a8a;
}

.two-col {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
  gap: 16px;
}

table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: top;
}
th { background: var(--surface-alt); color: var(--muted); font-weight: 600; font-size: 12px; }
tr:last-child td { border-bottom: none; }

pre.code-box {
  background: #0f172a;
  color: #e2e8f0;
  padding: 10px 12px;
  border-radius: 8px;
  overflow-x: auto;
  font-size: 12px;
  line-height: 1.5;
  margin: 6px 0;
  white-space: pre-wrap;
  word-break: break-all;
}
pre.decoded-box {
  background: #fef2f2;
  color: #7f1d1d;
  border: 1px solid var(--red-bd);
  padding: 10px 12px;
  border-radius: 8px;
  overflow-x: auto;
  font-size: 12px;
  line-height: 1.5;
  margin: 6px 0;
  white-space: pre-wrap;
  word-break: break-all;
}

.shot-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 14px;
}
.shot-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  background: var(--surface-alt);
  cursor: pointer;
  transition: transform 0.12s ease, box-shadow 0.12s ease;
}
.shot-card:hover { transform: translateY(-2px); box-shadow: 0 6px 14px rgba(15, 23, 42, 0.08); }
.shot-card img {
  display: block;
  width: 100%;
  height: 185px;
  object-fit: contain;
  object-position: center;
  background: #ffffff;
  border-bottom: 1px solid var(--border);
}
.shot-caption { padding: 8px 10px; font-size: 12px; }
.shot-caption .shot-title { font-weight: 600; color: var(--text); margin-bottom: 2px; }
.shot-caption .shot-url { color: var(--subtle); word-break: break-all; }

.filter-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  margin-bottom: 12px;
}
.pill {
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-alt);
  color: var(--muted);
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 600;
}
.pill.active { background: var(--blue); color: #fff; border-color: var(--blue); }
.filter-bar select, .filter-bar input[type="text"] {
  padding: 5px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 12.5px;
  background: var(--surface);
  color: var(--text);
}
.filter-bar label.chk { font-size: 12.5px; color: var(--muted); display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }

.timeline-item {
  border: 1px solid var(--border);
  border-left: 4px solid #94a3b8;
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 8px;
  background: var(--surface);
}
.timeline-item.ev-exfil { border-left-color: var(--red); background: #fff8f8; }
.timeline-item.ev-net { border-left-color: var(--blue); }
.timeline-item.ev-dom { border-left-color: var(--purple); }
.timeline-item.ev-tab { border-left-color: var(--amber); background: #fffdf5; }
.timeline-item.ev-snap { border-left-color: var(--green); }
.tl-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  margin-bottom: 4px;
}
.tl-offset { font-weight: 700; color: var(--muted); min-width: 58px; }
.tl-msg { color: var(--text); word-break: break-all; }
details.tl-details { margin-top: 6px; }
details.tl-details summary { cursor: pointer; color: var(--blue); font-size: 12px; user-select: none; }

.modal-backdrop {
  display: none;
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.78);
  z-index: 9999;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.modal-backdrop.open { display: flex; }
.modal-content {
  max-width: 92vw;
  max-height: 90vh;
  background: var(--surface);
  border-radius: 10px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.modal-bar {
  padding: 10px 14px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  border-bottom: 1px solid var(--border);
  font-size: 13px;
}
.modal-close {
  border: 1px solid var(--border);
  background: var(--surface-alt);
  border-radius: 6px;
  padding: 4px 10px;
  cursor: pointer;
  font-weight: 600;
}
.modal-content img {
  max-width: 90vw;
  max-height: 80vh;
  object-fit: contain;
  display: block;
}
.footer-note {
  text-align: center;
  font-size: 12px;
  color: var(--subtle);
  margin-top: 24px;
}
`;

function renderBadge(text, cls = 'badge-slate') {
  return `<span class="badge ${cls}">${escapeHtml(text)}</span>`;
}

function renderCoverageRows(coverage) {
  const cov = coverage || {};
  const yn = (v) => (v ? renderBadge('是', 'badge-green') : renderBadge('否', 'badge-slate'));
  const skipped = (cov.scenariosSkipped || []).length > 0
    ? cov.scenariosSkipped.map((s) => `${s.scenario} (${s.reason})`).join('；')
    : '无';
  return `
    <table>
      <tbody>
        <tr><th style="width:210px;">扩展加载方式</th><td class="mono">${escapeHtml(cov.loadMethod || '-')}</td></tr>
        <tr><th>网络策略模式</th><td class="mono">${escapeHtml(cov.networkMode || 'observe_only')}</td></tr>
        <tr><th>已执行场景</th><td>${(cov.scenariosExecuted || []).map((s) => renderBadge(s, 'badge-blue')).join(' ') || '-'}</td></tr>
        <tr><th>跳过场景</th><td>${escapeHtml(skipped)}</td></tr>
        <tr><th>Service Worker（声明 / 检测到）</th><td>${yn(cov.serviceWorkerDeclared)} / ${yn(cov.serviceWorkerDetected)}</td></tr>
        <tr><th>Popup（声明 / 打开 / 方式 / 点击数）</th><td>${yn(cov.popupDeclared)} / ${yn(cov.popupOpened)} / <code>${escapeHtml(cov.popupOpenMethod || '-')}</code> / <strong>${escapeHtml(cov.popupButtonsClicked ?? 0)}</strong></td></tr>
        <tr><th>测试页命中（Content Script / Host 权限）</th><td>${yn(cov.contentScriptMatchedTestUrl)} / ${yn(cov.hostPermissionMatchedTestUrl)}</td></tr>
        <tr><th>目标测试 URL</th><td class="mono">${escapeHtml((cov.testUrls || []).join(', '))}</td></tr>
      </tbody>
    </table>
  `;
}

function renderScreenshotsSection(screenshots, heading = '真实运行关键画面截图（Playwright 只读截屏）') {
  if (!screenshots || screenshots.length === 0) {
    return `
      <div class="card">
        <h2>${escapeHtml(heading)}</h2>
        <p style="color:var(--subtle);margin:0;">本次报告未附带截图（如需采集截图，运行 <code>cli.js</code> 时加上 <code>--screenshots</code> 参数）。</p>
      </div>
    `;
  }
  const cards = screenshots.map((s) => `
    <div class="shot-card" data-img-src="${escapeHtml(s.dataUri)}" data-img-title="${escapeHtml(`[${s.scenario}] ${s.label} — ${s.url}`)}">
      <img src="${escapeHtml(s.dataUri)}" alt="${escapeHtml(s.label)}" />
      <div class="shot-caption">
        <div class="shot-title">${renderBadge(s.scenario, 'badge-blue')} ${escapeHtml(s.label)}</div>
        <div class="shot-url mono">${escapeHtml(s.url)}</div>
        <div style="color:var(--subtle);font-size:11px;margin-top:2px;">${escapeHtml(s.timestamp)} · ${(s.sizeBytes / 1024).toFixed(1)} KB</div>
      </div>
    </div>
  `).join('');

  return `
    <div class="card">
      <h2>${escapeHtml(heading)} <span class="badge badge-slate">${screenshots.length} 张</span></h2>
      <div class="shot-grid">${cards}</div>
    </div>
  `;
}

function renderSingleReportHtml(report, options = {}) {
  const meta = report.meta || {};
  const ext = meta.extension || {};
  const cov = report.coverage || {};
  const findings = report.findings || {};
  const evidence = report.evidence || [];
  const screenshots = loadInlineScreenshots(report, options.screenshotsDir || null);
  const exfilGroups = buildExfiltrationEvidencePairs(report);

  const exfilCount = (findings.sensitiveDataExfiltrations || []).length;
  const tabCount = (findings.unsolicitedTabs || []).length;
  const domCount = (findings.domInjections || []).length;
  const alarmCount = (findings.alarmsRegistered || []).length;
  const blockedList = findings.blockedExternalRequests || [];
  const blockedCount = blockedList.length;
  const fpCalls = (findings.fingerprintCalls && findings.fingerprintCalls.calls) || [];
  const fpTotal = (findings.fingerprintCalls && findings.fingerprintCalls.total) || 0;
  const fpByCat = (findings.fingerprintCalls && findings.fingerprintCalls.byCategory) || {};
  const wsList = findings.webSockets || [];
  const wsCount = wsList.length;
  const metricsList = findings.pageMetrics || [];
  const netMode = meta.networkMode || cov.networkMode || 'observe_only';
  const netTotal = (findings.networkRequests && findings.networkRequests.total) || 0;
  const netBySrc = (findings.networkRequests && findings.networkRequests.bySource) || {};
  const domainCount = (findings.externalDomains || []).length;

  const statusBadge = meta.status === 'completed'
    ? renderBadge('status: completed', 'badge-green')
    : renderBadge(`status: ${meta.status || 'unknown'}`, 'badge-red');
  const netModeBadge = netMode === 'block_external'
    ? renderBadge('network: block_external', 'badge-amber')
    : renderBadge('network: observe_only', 'badge-slate');

  const exfilSectionHtml = exfilGroups.length === 0
    ? `<div class="callout callout-info" style="margin-top:0;">本次运行未在捕获到的外发网络流量中检测到 5 项本地敏感诱饵（Cookie / localStorage JWT / pageSecret / email / password）外传。</div>`
    : `
      <div class="callout callout-danger" style="margin-top:0;margin-bottom:12px;">
        <strong>检测到 ${exfilCount} 项敏感诱饵外传事实（涉及 ${exfilGroups.length} 个外发请求）</strong>。注：${netMode === 'block_external' ? '当前已开启 block_external，尝试发往非本地外部域名的外传请求会被策略拦截，同时保留完整外发企图证据。' : '当前仅作被动告警分析，不拦截外发流量。'}
      </div>
      ${exfilGroups.map((g, idx) => `
        <div style="border:1px solid var(--red-bd);border-radius:8px;padding:12px 14px;margin-bottom:10px;background:#fffafa;">
          <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:6px;">
            ${renderBadge(`外传请求 #${idx + 1}`, 'badge-red')}
            ${renderBadge(g.scenario, 'badge-blue')}
            ${renderBadge(g.source, 'badge-purple')}
            <span class="mono"><strong>${escapeHtml(g.method)}</strong> ${escapeHtml(g.url)}</span>
          </div>
          <div style="font-size:12.5px;color:var(--muted);margin-bottom:6px;">
            命中时间：<span class="mono">${escapeHtml(g.timestamp)}</span> · 位置：<code>${escapeHtml(g.location)}</code> ·
            命中诱饵：${g.tokens.map((t) => renderBadge(`${t.tokenType} (${t.encoding})`, 'badge-red')).join(' ')}
          </div>
          ${g.rawPayload ? `
            <div style="font-size:12px;font-weight:600;color:var(--muted);">真实捕获原始载荷（POST Body / Payload）：</div>
            <pre class="code-box">${escapeHtml(g.rawPayload)}</pre>
          ` : ''}
          ${g.decodedSnippets.length > 0 ? `
            <div style="font-size:12px;font-weight:600;color:var(--red);">Base64 片段自动解码还原（验证外传明文内容）：</div>
            ${g.decodedSnippets.map((s) => `<pre class="decoded-box">${escapeHtml(s.decoded)}</pre>`).join('')}
          ` : ''}
        </div>
      `).join('')}
    `;

  const domainsHtml = (findings.externalDomains || []).length === 0
    ? '<p style="color:var(--subtle);margin:0;">无非扩展内部外联域名。</p>'
    : `
      <table>
        <thead><tr><th>外联域名</th><th>请求数</th><th>发起源</th><th>样例 URL</th></tr></thead>
        <tbody>
          ${findings.externalDomains.map((d) => `
            <tr>
              <td class="mono"><strong>${escapeHtml(d.domain)}</strong></td>
              <td>${escapeHtml(d.count)}</td>
              <td>${(d.sources || []).map((s) => renderBadge(s, 'badge-blue')).join(' ')}</td>
              <td class="mono">${(d.sampleUrls || []).map((u) => `<div>${escapeHtml(u)}</div>`).join('')}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;

  const tabsAndAlarmsHtml = `
    <div class="two-col">
      <div>
        <h3>主动新开标签页（tabs.create）</h3>
        ${tabCount === 0
          ? '<p style="color:var(--subtle);margin:0;">未观察到扩展主动打开新标签页。</p>'
          : `<table><thead><tr><th>场景</th><th>落地 URL</th><th>标题</th></tr></thead><tbody>
              ${findings.unsolicitedTabs.map((t) => `
                <tr>
                  <td>${renderBadge(t.scenario, 'badge-amber')}</td>
                  <td class="mono">${escapeHtml(t.url)}</td>
                  <td>${escapeHtml(t.title || '-')}</td>
                </tr>
              `).join('')}
            </tbody></table>`}
      </div>
      <div>
        <h3>后台只读状态快照（Storage Keys &amp; Alarms）</h3>
        <div style="margin-bottom:8px;">
          <span style="font-size:12.5px;color:var(--muted);">chrome.storage.local 键：</span>
          ${(findings.storageLocalKeys || []).length > 0
            ? findings.storageLocalKeys.map((k) => renderBadge(k, 'badge-slate')).join(' ')
            : '<span style="color:var(--subtle);">无</span>'}
        </div>
        ${alarmCount === 0
          ? '<p style="color:var(--subtle);margin:0;">未观察到注册 chrome.alarms 定时任务。</p>'
          : `<table><thead><tr><th>Alarm 名称</th><th>周期（分钟）</th></tr></thead><tbody>
              ${findings.alarmsRegistered.map((a) => `
                <tr>
                  <td class="mono"><strong>${escapeHtml(a.name)}</strong></td>
                  <td>${escapeHtml(a.periodInMinutes ?? '一次性')}</td>
                </tr>
              `).join('')}
            </tbody></table>`}
      </div>
    </div>
  `;

  const domItemsToShow = domCount > 40 ? findings.domInjections.slice(0, 40) : findings.domInjections;
  const domHtml = domCount === 0
    ? '<p style="color:var(--subtle);margin:0;">未观察到页面 DOM 注入节点。</p>'
    : `
      ${domCount > 40 ? `<div class="callout callout-info" style="margin-top:0;margin-bottom:10px;">共捕获 <strong>${domCount}</strong> 条 DOM 注入记录，下表展示前 40 条（完整记录请看下方时间轴或原始 JSON）。</div>` : ''}
      <table>
        <thead><tr><th>场景</th><th>标签 / ID</th><th>特征标记</th><th>文本预览</th><th>页面 URL</th></tr></thead>
        <tbody>
          ${domItemsToShow.map((d) => `
            <tr>
              <td>${renderBadge(d.scenario, 'badge-purple')}</td>
              <td class="mono">&lt;${escapeHtml(d.tag)}&gt;${d.id ? `#${escapeHtml(d.id)}` : ''}</td>
              <td>
                ${d.isStyleInjection ? renderBadge('样式/主题注入', 'badge-purple') : ''}
                ${d.isOverlay ? renderBadge('overlay 悬浮/固定定位', 'badge-amber') : ''}
                ${d.isScriptOrFrame ? renderBadge('script/iframe', 'badge-red') : ''}
                ${d.isExtensionResource ? renderBadge('extension 资源', 'badge-blue') : ''}
              </td>
              <td>${escapeHtml(d.textPreview || '(无可见文本)')}</td>
              <td class="mono">${escapeHtml(d.pageUrl)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;

  const limitationsList = (cov.limitations || []).map((l) => `<li>${escapeHtml(l)}</li>`).join('');

  // 为前端时间轴交互安全注入精简 JSON 数据
  const timelinePayload = {
    startedAt: meta.startedAt || (evidence[0] && evidence[0].timestamp) || null,
    countsByScenario: report.countsByScenario || {},
    evidence
  };

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>动态分析可视化报告 — ${escapeHtml(ext.name || 'Unknown Extension')}</title>
  <style>${SHARED_CSS}</style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="header-top">
        <div>
          <h1 class="title">${escapeHtml(ext.name || 'Unknown Extension')} <span class="badge badge-blue">v${escapeHtml(ext.version || '?')}</span> <span class="badge badge-slate">MV${escapeHtml(ext.manifestVersion || '?')}</span>${ext.sourcePackage ? ` <span class="badge badge-amber">${escapeHtml(String(ext.sourcePackage.format || 'crx').toUpperCase())}</span>` : ''}</h1>
          <p class="subtitle">Chromium 扩展外部无侵入动态分析报告（Schema v${escapeHtml(meta.schemaVersion || '2.0')} · 仅呈现真实采集证据，无虚构数据）</p>
        </div>
        <div>
          ${statusBadge}
          ${netModeBadge}
          ${renderBadge(meta.observationMode || 'external-non-intrusive-cdp', 'badge-purple')}
        </div>
      </div>
      <div class="meta-grid">
        <div class="meta-item"><span class="k">Extension ID</span><span class="v mono">${escapeHtml(ext.id || '-')}</span></div>
        <div class="meta-item"><span class="k">运行时间与耗时</span><span class="v mono">${escapeHtml(meta.startedAt || '-')} · ${escapeHtml(formatDuration(meta.durationMs))}</span></div>
        <div class="meta-item"><span class="k">声明 API 权限</span><span class="v mono">${escapeHtml((ext.permissions || []).join(', ') || '无')}</span></div>
        <div class="meta-item"><span class="k">声明 Host 权限</span><span class="v mono">${escapeHtml((ext.hostPermissions || []).join(', ') || '无')}</span></div>
        <div class="meta-item"><span class="k">Manifest SHA-256</span><span class="v mono">${escapeHtml(ext.manifestSha256 || '-')}</span></div>
        <div class="meta-item"><span class="k">运行环境</span><span class="v mono">${escapeHtml(meta.browser || '-')} · Node ${escapeHtml(meta.node || '-')} · headless=${escapeHtml(meta.headless)}</span></div>
        ${ext.sourcePackage ? `<div class="meta-item"><span class="k">源安装包信息</span><span class="v mono">${escapeHtml(String(ext.sourcePackage.format || '').toUpperCase())} · ${(Number(ext.sourcePackage.sizeBytes || 0) / 1024).toFixed(1)} KB (${escapeHtml(ext.sourcePackage.filesExtracted)} 文件) · SHA-256 ${escapeHtml(String(ext.sourcePackage.sha256 || '').slice(0, 16))}...</span></div>` : ''}
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi ${exfilCount > 0 ? 'kpi-danger' : 'kpi-ok'}">
        <div class="label">敏感诱饵外传命中</div>
        <div class="val">${exfilCount}</div>
        <div class="sub">${exfilCount > 0 ? '命中本地诱饵特征（被动告警）' : '未命中本地诱饵外传'}</div>
      </div>
      <div class="kpi">
        <div class="label">总 Evidence 条数</div>
        <div class="val">${evidence.length}</div>
        <div class="sub">按 ISO 8601 时间升序排列</div>
      </div>
      <div class="kpi">
        <div class="label">捕获网络请求</div>
        <div class="val">${netTotal}</div>
        <div class="sub">SW: ${netBySrc['service-worker'] || 0} / Page: ${netBySrc.page || 0} / Popup: ${netBySrc.popup || 0}</div>
      </div>
      <div class="kpi">
        <div class="label">外联域名数</div>
        <div class="val">${domainCount}</div>
        <div class="sub">排除 chrome-extension://</div>
      </div>
      <div class="kpi ${tabCount > 0 ? 'kpi-warn' : ''}">
        <div class="label">主动新开标签页</div>
        <div class="val">${tabCount}</div>
        <div class="sub">非测试脚本触发 (tabs.create)</div>
      </div>
      <div class="kpi ${domCount > 0 ? 'kpi-warn' : ''}">
        <div class="label">DOM 注入节点</div>
        <div class="val">${domCount}</div>
        <div class="sub">只读 MutationObserver 捕获</div>
      </div>
      <div class="kpi ${alarmCount > 0 ? 'kpi-warn' : ''}">
        <div class="label">Alarms 定时任务</div>
        <div class="val">${alarmCount}</div>
        <div class="sub">MV3 SW 只读快照</div>
      </div>
      ${(netMode === 'block_external' || blockedCount > 0) ? `
      <div class="kpi ${blockedCount > 0 ? 'kpi-warn' : ''}">
        <div class="label">已阻断外联尝试</div>
        <div class="val">${blockedCount}</div>
        <div class="sub">block_external 策略</div>
      </div>` : ''}
      <div class="kpi ${fpTotal > 0 ? 'kpi-warn' : ''}">
        <div class="label">指纹 API (T07)</div>
        <div class="val">${fpTotal}</div>
        <div class="sub">Canvas / WebGL / Audio</div>
      </div>
      <div class="kpi ${wsCount > 0 ? 'kpi-warn' : ''}">
        <div class="label">WebSocket 连接</div>
        <div class="val">${wsCount}</div>
        <div class="sub">页面/弹窗 WS 观测</div>
      </div>
    </div>

    <div class="card">
      <h2>1. 敏感诱饵外传事实核查（Honeytoken Findings）</h2>
      ${exfilSectionHtml}
    </div>

    ${renderScreenshotsSection(screenshots, '2. 真实运行画面截图（Playwright 只读截屏）')}

    <div class="card">
      <h2>3. 外联域名、主动开页、DOM 注入与后台状态摘要</h2>
      <h3>外部网络请求域名聚合</h3>
      ${domainsHtml}
      <div style="margin-top:16px;">${tabsAndAlarmsHtml}</div>
      <div style="margin-top:16px;">
        <h3>外部只读 DOM / 样式注入记录</h3>
        ${domHtml}
      </div>
      ${blockedCount > 0 ? `
      <div style="margin-top:16px;">
        <h3>已阻断的外部网络尝试（block_external · 前 30 条）</h3>
        <table>
          <thead><tr><th>场景</th><th>发起源</th><th>方法 / URL</th><th>状态</th></tr></thead>
          <tbody>
            ${blockedList.slice(0, 30).map((b) => `
              <tr>
                <td>${renderBadge(b.scenario, 'badge-amber')}</td>
                <td>${renderBadge(b.source, 'badge-purple')}</td>
                <td class="mono"><strong>${escapeHtml(b.method || 'GET')}</strong> ${escapeHtml(b.url)}</td>
                <td>${renderBadge(b.reason || 'blocked', 'badge-red')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>` : ''}
      ${fpTotal > 0 ? `
      <div style="margin-top:16px;">
        <h3>T07 指纹采集 API 触发记录（共 ${fpTotal} 次 · ${escapeHtml(JSON.stringify(fpByCat))}）</h3>
        <table>
          <thead><tr><th>场景</th><th>分类</th><th>API 接口</th><th>参数 / 细节</th><th>页面 URL</th></tr></thead>
          <tbody>
            ${fpCalls.slice(0, 30).map((f) => `
              <tr>
                <td>${renderBadge(f.scenario, 'badge-amber')}</td>
                <td>${renderBadge(f.category, 'badge-purple')}</td>
                <td class="mono"><strong>${escapeHtml(f.api)}</strong></td>
                <td class="mono">${escapeHtml(f.detail || '-')}</td>
                <td class="mono">${escapeHtml(f.pageUrl || '-')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>` : ''}
      ${wsCount > 0 ? `
      <div style="margin-top:16px;">
        <h3>WebSocket 连接摘要</h3>
        <table>
          <thead><tr><th>WebSocket URL</th><th>创建次数</th><th>发送帧数</th><th>接收帧数</th></tr></thead>
          <tbody>
            ${wsList.map((w) => `
              <tr>
                <td class="mono">${escapeHtml(w.url)}</td>
                <td>${escapeHtml(w.createdCount)}</td>
                <td>${escapeHtml(w.framesSent)}</td>
                <td>${escapeHtml(w.framesReceived)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>` : ''}
      ${metricsList.length > 0 ? `
      <div style="margin-top:16px;">
        <h3>页面资源与样式指标快照</h3>
        <table>
          <thead><tr><th>场景</th><th>DOM 节点</th><th>style 标签</th><th>adoptedStyleSheets</th><th>资源条目数</th><th>root data-* 属性</th></tr></thead>
          <tbody>
            ${metricsList.map((m) => `
              <tr>
                <td>${renderBadge(m.scenario, 'badge-blue')}</td>
                <td>${escapeHtml(m.domNodes)}</td>
                <td>${escapeHtml(m.styleElements)}</td>
                <td>${escapeHtml(m.adoptedStyleSheets)}</td>
                <td>${escapeHtml(m.resourceEntries)}</td>
                <td class="mono">${escapeHtml((m.rootDataAttrs || []).join(', ') || '-')}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>` : ''}
    </div>

    <div class="card">
      <h2>4. 运行覆盖度与客观限制声明（Coverage &amp; Limitations）</h2>
      ${renderCoverageRows(cov)}
      <div class="callout">
        <strong>客观技术边界声明（如实披露，不掩盖）：</strong>
        <ul style="margin:6px 0 0 18px;padding:0;">
          ${limitationsList}
          <li>${netMode === 'block_external' ? '当前运行采用 <code>block_external</code> 模式：非本地回环及非扩展内部请求已被阻断，无法在网络层直接解密 AES/RSA 等强加密密文。' : '当前仅作被动文本扫描告警，<strong>不拦截或阻断外发请求</strong>，且无法直接解密 AES/RSA 等强加密密文。'}</li>
          <li>Service Worker 发起的请求目前通过 BrowserContext 捕获，未单独挂载 Worker CDP Session，因此其 <code>initiator</code> 调用栈为 <code>null</code>。</li>
        </ul>
      </div>
    </div>

    <div class="card">
      <h2>5. 完整事件时间轴（按时间戳严格升序） <span id="tl-count-badge" class="badge badge-slate">${evidence.length} 条</span></h2>
      <div class="filter-bar">
        <div id="scenario-pills" style="display:flex;flex-wrap:wrap;gap:6px;"></div>
        <select id="source-filter"><option value="">全部来源 (source)</option></select>
        <select id="event-filter"><option value="">全部事件类型 (event)</option></select>
        <input id="search-input" type="text" placeholder="搜索 URL / 载荷 / 描述..." style="min-width:210px;" />
        <label class="chk"><input id="hide-console" type="checkbox" /> 隐藏普通 console 日志</label>
      </div>
      <div id="timeline-root"></div>
    </div>

    <div class="footer-note">
      由 <code>src/html-reporter.js</code> 直接依据真实 Schema v2.0 JSON 生成 · 离线单文件 · 零外部依赖
    </div>
  </div>

  <div id="img-modal" class="modal-backdrop">
    <div class="modal-content">
      <div class="modal-bar">
        <strong id="modal-title"></strong>
        <button id="modal-close" class="modal-close" type="button">关闭 (ESC)</button>
      </div>
      <img id="modal-img" alt="screenshot zoom" />
    </div>
  </div>

  <script id="report-data" type="application/json">${safeJsonForScript(timelinePayload)}</script>
  <script>
  (function () {
    const payload = JSON.parse(document.getElementById('report-data').textContent);
    const events = payload.evidence || [];
    const baseTs = payload.startedAt ? new Date(payload.startedAt).getTime() : (events[0] ? new Date(events[0].timestamp).getTime() : 0);

    let activeScenario = '';
    const pillsRoot = document.getElementById('scenario-pills');
    const sourceSel = document.getElementById('source-filter');
    const eventSel = document.getElementById('event-filter');
    const searchInput = document.getElementById('search-input');
    const hideConsole = document.getElementById('hide-console');
    const tlRoot = document.getElementById('timeline-root');
    const countBadge = document.getElementById('tl-count-badge');

    const scenarios = Array.from(new Set(events.map((e) => e.scenario).filter(Boolean)));
    const sources = Array.from(new Set(events.map((e) => e.source).filter(Boolean))).sort();
    const eventTypes = Array.from(new Set(events.map((e) => e.event).filter(Boolean))).sort();

    function makePill(label, value, count) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill' + (value === activeScenario ? ' active' : '');
      btn.textContent = label + ' (' + count + ')';
      btn.addEventListener('click', () => {
        activeScenario = value;
        Array.from(pillsRoot.children).forEach((c) => c.classList.remove('active'));
        btn.classList.add('active');
        render();
      });
      return btn;
    }

    pillsRoot.appendChild(makePill('全部场景', '', events.length));
    scenarios.forEach((sc) => {
      const cnt = events.filter((e) => e.scenario === sc).length;
      pillsRoot.appendChild(makePill(sc, sc, cnt));
    });

    sources.forEach((s) => {
      const opt = document.createElement('option');
      opt.value = s;
      opt.textContent = s;
      sourceSel.appendChild(opt);
    });
    eventTypes.forEach((et) => {
      const opt = document.createElement('option');
      opt.value = et;
      opt.textContent = et;
      eventSel.appendChild(opt);
    });

    function fmtOffset(iso) {
      if (!baseTs || !iso) return '+0.00s';
      const d = new Date(iso).getTime() - baseTs;
      if (Number.isNaN(d)) return '+0.00s';
      return (d >= 0 ? '+' : '-') + (Math.abs(d) / 1000).toFixed(2) + 's';
    }

    function evClass(ev) {
      if (ev.event === 'sensitive_data_exfiltration') return 'ev-exfil';
      if (ev.event === 'network_request' || ev.event === 'network_request_failed' || ev.event.startsWith('websocket')) return 'ev-net';
      if (ev.event === 'dom_injection') return 'ev-dom';
      if (ev.event === 'tab_opened') return 'ev-tab';
      if (ev.event.endsWith('_snapshot')) return 'ev-snap';
      return '';
    }

    function badgeEl(text, cls) {
      const sp = document.createElement('span');
      sp.className = 'badge ' + cls;
      sp.textContent = text;
      return sp;
    }

    function render() {
      const srcVal = sourceSel.value;
      const evVal = eventSel.value;
      const q = (searchInput.value || '').trim().toLowerCase();
      const noConsole = hideConsole.checked;

      const filtered = events.filter((e) => {
        if (activeScenario && e.scenario !== activeScenario) return false;
        if (srcVal && e.source !== srcVal) return false;
        if (evVal && e.event !== evVal) return false;
        if (noConsole && e.event === 'console') return false;
        if (q) {
          const hay = JSON.stringify(e).toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      countBadge.textContent = filtered.length + ' / ' + events.length + ' 条';
      tlRoot.innerHTML = '';

      if (filtered.length === 0) {
        const p = document.createElement('p');
        p.style.color = '#64748b';
        p.textContent = '当前筛选条件下没有匹配的事件记录。';
        tlRoot.appendChild(p);
        return;
      }

      filtered.forEach((ev) => {
        const box = document.createElement('div');
        box.className = 'timeline-item ' + evClass(ev);

        const head = document.createElement('div');
        head.className = 'tl-head';

        const off = document.createElement('span');
        off.className = 'tl-offset mono';
        off.textContent = fmtOffset(ev.timestamp);
        head.appendChild(off);

        const ts = document.createElement('span');
        ts.className = 'mono';
        ts.style.color = '#64748b';
        ts.textContent = ev.timestamp || '';
        head.appendChild(ts);

        head.appendChild(badgeEl(ev.scenario || '-', 'badge-blue'));
        head.appendChild(badgeEl(ev.source || '-', 'badge-slate'));
        head.appendChild(
          badgeEl(
            ev.event || '-',
            ev.event === 'sensitive_data_exfiltration'
              ? 'badge-red'
              : ev.event === 'tab_opened'
                ? 'badge-amber'
                : ev.event === 'dom_injection'
                  ? 'badge-purple'
                  : 'badge-slate'
          )
        );
        if (ev.status !== null && ev.status !== undefined) {
          head.appendChild(badgeEl('HTTP ' + ev.status, ev.status >= 400 ? 'badge-red' : 'badge-green'));
        }
        box.appendChild(head);

        const msg = document.createElement('div');
        msg.className = 'tl-msg';
        msg.textContent = ev.evidence || '';
        box.appendChild(msg);

        if (ev.data) {
          const det = document.createElement('details');
          det.className = 'tl-details';
          const sum = document.createElement('summary');
          sum.textContent = '展开结构化详情 (data)';
          det.appendChild(sum);
          const pre = document.createElement('pre');
          pre.className = 'code-box';
          pre.textContent = JSON.stringify(ev.data, null, 2);
          det.appendChild(pre);
          box.appendChild(det);
        }

        tlRoot.appendChild(box);
      });
    }

    sourceSel.addEventListener('change', render);
    eventSel.addEventListener('change', render);
    searchInput.addEventListener('input', render);
    hideConsole.addEventListener('change', render);
    render();

    // 截图放大弹窗
    const modal = document.getElementById('img-modal');
    const modalImg = document.getElementById('modal-img');
    const modalTitle = document.getElementById('modal-title');
    document.querySelectorAll('.shot-card').forEach((card) => {
      card.addEventListener('click', () => {
        modalImg.src = card.getAttribute('data-img-src') || '';
        modalTitle.textContent = card.getAttribute('data-img-title') || '';
        modal.classList.add('open');
      });
    });
    function closeModal() { modal.classList.remove('open'); }
    document.getElementById('modal-close').addEventListener('click', closeModal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
  })();
  </script>
</body>
</html>`;
}

/**
 * 渲染双扩展并排对照报告（适用于组会展示：良性基准夹具 vs 模拟恶意夹具）
 */
function renderCompareReportHtml(leftReport, rightReport, options = {}) {
  const lMeta = leftReport.meta || {};
  const rMeta = rightReport.meta || {};
  const lExt = lMeta.extension || {};
  const rExt = rMeta.extension || {};
  const lFin = leftReport.findings || {};
  const rFin = rightReport.findings || {};
  const lCov = leftReport.coverage || {};
  const rCov = rightReport.coverage || {};

  const lShots = loadInlineScreenshots(leftReport, options.leftScreenshotsDir || null);
  const rShots = loadInlineScreenshots(rightReport, options.rightScreenshotsDir || null);
  const rExfilGroups = buildExfiltrationEvidencePairs(rightReport);
  const lExfilGroups = buildExfiltrationEvidencePairs(leftReport);

  const lLink = options.leftReportHref || null;
  const rLink = options.rightReportHref || null;

  const rows = [
    ['扩展名称与版本', `${lExt.name} v${lExt.version} (MV${lExt.manifestVersion})`, `${rExt.name} v${rExt.version} (MV${rExt.manifestVersion})`],
    ['声明权限 (permissions)', (lExt.permissions || []).join(', ') || '无', (rExt.permissions || []).join(', ') || '无'],
    ['加载方式', lCov.loadMethod || '-', rCov.loadMethod || '-'],
    ['执行场景', (lCov.scenariosExecuted || []).join(', '), (rCov.scenariosExecuted || []).join(', ')],
    ['运行状态与耗时', `${lMeta.status} (${formatDuration(lMeta.durationMs)})`, `${rMeta.status} (${formatDuration(rMeta.durationMs)})`],
    ['总 Evidence 条数', String((leftReport.evidence || []).length), String((rightReport.evidence || []).length)],
    [
      '捕获网络请求 (SW / Page / Popup)',
      `共 ${(lFin.networkRequests && lFin.networkRequests.total) || 0}（SW:${(lFin.networkRequests && lFin.networkRequests.bySource && lFin.networkRequests.bySource['service-worker']) || 0} / Page:${(lFin.networkRequests && lFin.networkRequests.bySource && lFin.networkRequests.bySource.page) || 0} / Popup:${(lFin.networkRequests && lFin.networkRequests.bySource && lFin.networkRequests.bySource.popup) || 0}）`,
      `共 ${(rFin.networkRequests && rFin.networkRequests.total) || 0}（SW:${(rFin.networkRequests && rFin.networkRequests.bySource && rFin.networkRequests.bySource['service-worker']) || 0} / Page:${(rFin.networkRequests && rFin.networkRequests.bySource && rFin.networkRequests.bySource.page) || 0} / Popup:${(rFin.networkRequests && rFin.networkRequests.bySource && rFin.networkRequests.bySource.popup) || 0}）`
    ],
    [
      '安装期主动新开标签页 (tabs.create)',
      `${(lFin.unsolicitedTabs || []).length} 个`,
      `${(rFin.unsolicitedTabs || []).length} 个${(rFin.unsolicitedTabs || []).length > 0 ? '：' + rFin.unsolicitedTabs.map((t) => t.url).join(', ') : ''}`
    ],
    [
      '后台持久化定时任务 (chrome.alarms)',
      `${(lFin.alarmsRegistered || []).length} 个`,
      `${(rFin.alarmsRegistered || []).length} 个${(rFin.alarmsRegistered || []).length > 0 ? '：' + rFin.alarmsRegistered.map((a) => `${a.name} (${a.periodInMinutes}m)`).join(', ') : ''}`
    ],
    [
      '页面 DOM 注入节点',
      `${(lFin.domInjections || []).length} 个${(lFin.domInjections || []).length > 0 ? '（' + lFin.domInjections.map((d) => `#${d.id || d.tag}`).join(', ') + '）' : ''}`,
      `${(rFin.domInjections || []).length} 个${(rFin.domInjections || []).length > 0 ? '（' + rFin.domInjections.map((d) => `#${d.id || d.tag}`).join(', ') + '）' : ''}`
    ],
    [
      '敏感诱饵外传命中（被动告警）',
      renderBadge(`${(lFin.sensitiveDataExfiltrations || []).length} 项命中`, (lFin.sensitiveDataExfiltrations || []).length > 0 ? 'badge-red' : 'badge-green'),
      renderBadge(
        `${(rFin.sensitiveDataExfiltrations || []).length} 项命中` +
          ((rFin.sensitiveDataExfiltrations || []).length > 0
            ? `（${Array.from(new Set(rFin.sensitiveDataExfiltrations.map((x) => x.tokenType))).join(', ')}）`
            : ''),
        (rFin.sensitiveDataExfiltrations || []).length > 0 ? 'badge-red' : 'badge-green'
      )
    ]
  ];

  function renderExfilBrief(groups) {
    if (!groups || groups.length === 0) {
      return '<div class="callout callout-info" style="margin-top:0;">未命中 5 项本地敏感诱饵外传（0 误报）。</div>';
    }
    return groups.map((g, i) => `
      <div style="border:1px solid var(--red-bd);border-radius:8px;padding:10px 12px;margin-bottom:10px;background:#fffafa;">
        <div style="margin-bottom:4px;">
          ${renderBadge(`#${i + 1}`, 'badge-red')}
          ${renderBadge(g.scenario, 'badge-blue')}
          <span class="mono"><strong>${escapeHtml(g.method)}</strong> ${escapeHtml(g.url)}</span>
        </div>
        <div style="margin-bottom:6px;">
          ${g.tokens.map((t) => renderBadge(`${t.tokenType} (${t.encoding})`, 'badge-red')).join(' ')}
        </div>
        ${g.rawPayload ? `<div style="font-size:12px;color:var(--muted);">原始捕获载荷：</div><pre class="code-box">${escapeHtml(g.rawPayload)}</pre>` : ''}
        ${g.decodedSnippets.length > 0 ? `<div style="font-size:12px;color:var(--red);font-weight:600;">Base64 解码还原明文：</div>${g.decodedSnippets.map((s) => `<pre class="decoded-box">${escapeHtml(s.decoded)}</pre>`).join('')}` : ''}
      </div>
    `).join('');
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>动态分析对照可视化报告 — 良性基准 vs 模拟恶意夹具</title>
  <style>${SHARED_CSS}</style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="header-top">
        <div>
          <h1 class="title">Chromium 扩展无侵入动态观测 · 双样本对照报告</h1>
          <p class="subtitle">基于真实运行产出的 Schema v2.0 证据与只读截屏，用于直观对比良性与模拟窃密行为的外部捕获差异</p>
        </div>
        <div>
          ${renderBadge('外部无侵入 CDP', 'badge-purple')}
          ${renderBadge('5 项诱饵被动检测', 'badge-blue')}
        </div>
      </div>
      <div style="margin-top:12px;display:flex;flex-wrap:wrap;gap:10px;">
        ${lLink ? `<a href="${escapeHtml(lLink)}" style="color:var(--blue);font-weight:600;text-decoration:none;">查看左样本完整时间轴报告 &rarr;</a>` : ''}
        ${rLink ? `<a href="${escapeHtml(rLink)}" style="color:var(--red);font-weight:600;text-decoration:none;">查看右样本完整时间轴报告 &rarr;</a>` : ''}
      </div>
    </div>

    <div class="card">
      <h2>1. 核心观测指标并排对照</h2>
      <table>
        <thead>
          <tr>
            <th style="width:240px;">对比维度</th>
            <th>样本 A（基准良性夹具）</th>
            <th>样本 B（模拟恶意夹具）</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(([k, v1, v2]) => `
            <tr>
              <th>${escapeHtml(k)}</th>
              <td>${k.includes('诱饵外传') ? v1 : escapeHtml(v1)}</td>
              <td>${k.includes('诱饵外传') ? v2 : escapeHtml(v2)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </div>

    <div class="card">
      <h2>2. 动态诱饵外传实锤对照（回答“动态比纯静态好在哪”）</h2>
      <div class="two-col">
        <div>
          <h3>样本 A：${escapeHtml(lExt.name || 'Left')}</h3>
          ${renderExfilBrief(lExfilGroups)}
        </div>
        <div>
          <h3>样本 B：${escapeHtml(rExt.name || 'Right')}</h3>
          ${renderExfilBrief(rExfilGroups)}
        </div>
      </div>
    </div>

    <div class="card">
      <h2>3. 真实运行画面截图并排对照</h2>
      <div class="two-col">
        <div>
          <h3>样本 A 实拍画面（${lShots.length} 张）</h3>
          <div class="shot-grid">
            ${lShots.map((s) => `
              <div class="shot-card" data-img-src="${escapeHtml(s.dataUri)}" data-img-title="${escapeHtml(`[样本A · ${s.scenario}] ${s.label} — ${s.url}`)}">
                <img src="${escapeHtml(s.dataUri)}" alt="${escapeHtml(s.label)}" />
                <div class="shot-caption">
                  <div class="shot-title">${renderBadge(s.scenario, 'badge-blue')} ${escapeHtml(s.label)}</div>
                  <div class="shot-url mono">${escapeHtml(s.url)}</div>
                </div>
              </div>
            `).join('') || '<p style="color:var(--subtle);">无截图</p>'}
          </div>
        </div>
        <div>
          <h3>样本 B 实拍画面（${rShots.length} 张）</h3>
          <div class="shot-grid">
            ${rShots.map((s) => `
              <div class="shot-card" data-img-src="${escapeHtml(s.dataUri)}" data-img-title="${escapeHtml(`[样本B · ${s.scenario}] ${s.label} — ${s.url}`)}">
                <img src="${escapeHtml(s.dataUri)}" alt="${escapeHtml(s.label)}" />
                <div class="shot-caption">
                  <div class="shot-title">${renderBadge(s.scenario, 'badge-amber')} ${escapeHtml(s.label)}</div>
                  <div class="shot-url mono">${escapeHtml(s.url)}</div>
                </div>
              </div>
            `).join('') || '<p style="color:var(--subtle);">无截图</p>'}
          </div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>4. 客观实验范围与边界声明</h2>
      <div class="callout" style="margin-top:0;">
        <ul style="margin:0 0 0 18px;padding:0;">
          <li>本页所展示的两组样本均为<strong>仓库内自建 MV3 本地测试夹具</strong>，仅用于验证外部无侵入观测链路与诱饵检测能力，不代表真实商店扩展评测集的误报率或漏报率。</li>
          <li>诱饵外传检测属于事后文本匹配告警，<strong>不阻断网络请求</strong>，也无法在网络层直接解开 AES/RSA 强加密载荷。</li>
          <li>当前流程覆盖安装期（<code>install</code>）、页面加载、交互与弹窗；<code>onStartup</code> 与同会话更新（<code>update</code>）触发机理已在独立探针中实证，尚未并入主执行器。</li>
        </ul>
      </div>
    </div>

    <div class="footer-note">
      由 <code>src/html-reporter.js</code> 直接依据两份真实 Schema v2.0 证据文件生成 · 点击任意截图可放大查看
    </div>
  </div>

  <div id="img-modal" class="modal-backdrop">
    <div class="modal-content">
      <div class="modal-bar">
        <strong id="modal-title"></strong>
        <button id="modal-close" class="modal-close" type="button">关闭 (ESC)</button>
      </div>
      <img id="modal-img" alt="screenshot zoom" />
    </div>
  </div>

  <script>
  (function () {
    const modal = document.getElementById('img-modal');
    const modalImg = document.getElementById('modal-img');
    const modalTitle = document.getElementById('modal-title');
    document.querySelectorAll('.shot-card').forEach((card) => {
      card.addEventListener('click', () => {
        modalImg.src = card.getAttribute('data-img-src') || '';
        modalTitle.textContent = card.getAttribute('data-img-title') || '';
        modal.classList.add('open');
      });
    });
    function closeModal() { modal.classList.remove('open'); }
    document.getElementById('modal-close').addEventListener('click', closeModal);
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
  })();
  </script>
</body>
</html>`;
}

function writeSingleReportHtml(report, outHtmlPath, options = {}) {
  const absOut = path.resolve(outHtmlPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const html = renderSingleReportHtml(report, options);
  fs.writeFileSync(absOut, html, 'utf8');
  return absOut;
}

function writeCompareReportHtml(leftReport, rightReport, outHtmlPath, options = {}) {
  const absOut = path.resolve(outHtmlPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const html = renderCompareReportHtml(leftReport, rightReport, options);
  fs.writeFileSync(absOut, html, 'utf8');
  return absOut;
}

// 支持独立命令行调用：
//   node src/html-reporter.js <evidence.json> [out.html]
//   node src/html-reporter.js --compare <left.json> <right.json> <out.html>
if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv[0] === '--compare' && argv.length >= 4) {
    const left = JSON.parse(fs.readFileSync(path.resolve(argv[1]), 'utf8'));
    const right = JSON.parse(fs.readFileSync(path.resolve(argv[2]), 'utf8'));
    const out = writeCompareReportHtml(left, right, argv[3], {
      leftReportHref: argv[4] || null,
      rightReportHref: argv[5] || null
    });
    console.log(`对照 HTML 报告已生成: ${out}`);
  } else if (argv.length >= 1 && !argv[0].startsWith('-')) {
    const inJson = path.resolve(argv[0]);
    const outHtml = argv[1]
      ? path.resolve(argv[1])
      : inJson.replace(/\.json$/i, '.html');
    const report = JSON.parse(fs.readFileSync(inJson, 'utf8'));
    const out = writeSingleReportHtml(report, outHtml);
    console.log(`单扩展 HTML 报告已生成: ${out}`);
  } else {
    console.log('用法:');
    console.log('  node src/html-reporter.js <evidence.json> [out.html]');
    console.log('  node src/html-reporter.js --compare <left.json> <right.json> <out.html> [leftHref] [rightHref]');
    process.exit(1);
  }
}

module.exports = {
  renderSingleReportHtml,
  renderCompareReportHtml,
  writeSingleReportHtml,
  writeCompareReportHtml
};
