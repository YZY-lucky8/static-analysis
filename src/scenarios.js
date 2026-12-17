'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');

const {
  parseExtensionManifest,
  matchesAnyPattern,
  checkContentScriptMatch
} = require('./manifest-parser');
const { unpackCrx, isPackedExtensionFile } = require('./crx-unpacker');
const { startHoneytokenServer } = require('./honeytoken-server');
const { CdpObserver, MAX_POST_DATA_CHARS } = require('./cdp-observer');
const { buildReport } = require('./report-builder');

const DEFAULT_SCENARIOS = ['install', 'page_load', 'interaction', 'popup'];

const POPUP_CLICKABLE_SELECTOR =
  'button, [role="button"], [role="switch"], [role="tab"], input[type="button"], input[type="submit"], .button, .toggle__btn, .toggle-switch';

class RunAbortError extends Error {
  constructor(reason, message) {
    super(message || (reason === 'timeout' ? '动态分析达到超时时间上限并已停止' : '动态分析收到取消信号并已停止'));
    this.name = 'RunAbortError';
    this.abortReason = reason;
  }
}

/**
 * 格式化含本地时区偏移的 ISO 8601 时间戳（例如 2026-12-07T11:30:05.123+08:00）
 */
function formatIsoWithOffset(dateInput = new Date()) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(date.getTime())) {
    return formatIsoWithOffset(new Date());
  }
  const offsetMinutes = -date.getTimezoneOffset();
  const pad2 = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  const pad3 = (n) => String(Math.floor(Math.abs(n))).padStart(3, '0');
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hour = pad2(date.getHours());
  const minute = pad2(date.getMinutes());
  const second = pad2(date.getSeconds());
  const ms = pad3(date.getMilliseconds());

  let tz = 'Z';
  if (offsetMinutes !== 0) {
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const absMin = Math.abs(offsetMinutes);
    tz = `${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`;
  }
  return `${year}-${month}-${day}T${hour}:${minute}:${second}.${ms}${tz}`;
}

/**
 * 构造符合 agent-tools/1.0 第 7 节规范的错误对象
 */
function makeErrorObj({
  code,
  message,
  operation,
  resource = null,
  scope = 'operation',
  retryable = false,
  details = {}
}) {
  return {
    code,
    message,
    operation,
    resource,
    scope,
    retryable: Boolean(retryable),
    details: details && typeof details === 'object' ? details : {}
  };
}

/**
 * Windows 下 Chromium 退出瞬间目录句柄可能延迟释放，重试删除确保零残留
 */
async function removeDirWithRetry(dirPath, maxRetries = 10, delayMs = 200) {
  if (!dirPath) return true;
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    try {
      if (!fs.existsSync(dirPath)) return true;
      fs.rmSync(dirPath, { recursive: true, force: true });
      if (!fs.existsSync(dirPath)) return true;
    } catch (_) {
      // 重试
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return !fs.existsSync(dirPath);
}

function buildPopupFindClickablesExpr() {
  return `(() => {
    const sel = ${JSON.stringify(POPUP_CLICKABLE_SELECTOR)};
    const all = Array.from(document.querySelectorAll(sel));
    const filtered = all.filter((el) => {
      if (el.disabled) return false;
      const st = window.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden' || st.pointerEvents === 'none') return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1) return false;
      if (el.tagName === 'A' && /^https?:/i.test(el.getAttribute('href') || '')) return false;
      if (all.some((other) => other !== el && el.contains(other) && other.getBoundingClientRect().width > 1)) return false;
      return true;
    });
    filtered.forEach((el, idx) => el.setAttribute('data-ext-audit-idx', String(idx)));
    return filtered.length;
  })()`;
}

function sendCdpToSession(bcdp, sessionId, seqRef, method, params = {}, timeoutMs = 4500) {
  seqRef.id += 1;
  const reqId = seqRef.id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      bcdp.off('Target.receivedMessageFromTarget', onMessage);
      reject(new Error(`CDP session timeout (${method})`));
    }, Math.max(300, timeoutMs));
    function onMessage(ev) {
      if (ev.sessionId !== sessionId) return;
      try {
        const msg = JSON.parse(ev.message);
        if (msg.id === reqId) {
          clearTimeout(timer);
          bcdp.off('Target.receivedMessageFromTarget', onMessage);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      } catch (_) {}
    }
    bcdp.on('Target.receivedMessageFromTarget', onMessage);
    bcdp
      .send('Target.sendMessageToTarget', {
        sessionId,
        message: JSON.stringify({ id: reqId, method, params })
      })
      .catch((err) => {
        clearTimeout(timer);
        bcdp.off('Target.receivedMessageFromTarget', onMessage);
        reject(err);
      });
  });
}

function truncateString(str, limit) {
  if (typeof str !== 'string') return { value: null, truncated: false };
  if (str.length <= limit) return { value: str, truncated: false };
  return {
    value: `${str.slice(0, limit)}... [truncated ${str.length - limit} chars]`,
    truncated: true
  };
}

async function runRealToolbarPopup({
  bcdp,
  sw,
  extensionId,
  popupRel,
  observer,
  saveShotBuf,
  scenarioConfig = {},
  recordAction = () => {},
  shouldAbort = () => false,
  remainingMs = () => 60000
}) {
  if (!bcdp || !sw || !extensionId) return null;

  await sw.evaluate(async () => {
    if (!chrome.action || typeof chrome.action.openPopup !== 'function') {
      throw new Error('chrome.action.openPopup unavailable');
    }
    await chrome.action.openPopup();
  });

  const expectedPrefix = `chrome-extension://${extensionId}/`;
  const expectedPath = popupRel.split('?')[0].split('#')[0];
  let popupTarget = null;
  const pollStarted = Date.now();
  const pollLimit = Math.min(2500, Math.max(300, remainingMs()));
  while (Date.now() - pollStarted < pollLimit) {
    if (shouldAbort()) return { clickedCount: 0, targetUrl: null, popupOpened: false };
    const res = await bcdp.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
    popupTarget = (res.targetInfos || []).find(
      (t) =>
        t.type === 'page' &&
        typeof t.url === 'string' &&
        t.url.startsWith(expectedPrefix) &&
        (!expectedPath || t.url.includes(expectedPath))
    );
    if (popupTarget) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!popupTarget) {
    throw new Error('popup target did not appear after chrome.action.openPopup');
  }

  recordAction({
    type: 'open_popup',
    parameters: { method: 'chrome.action.openPopup', page: popupRel, url: popupTarget.url },
    status: 'success'
  });

  const { sessionId } = await bcdp.send('Target.attachToTarget', {
    targetId: popupTarget.targetId,
    flatten: false
  });
  const seqRef = { id: 100 };
  const pendingReqIds = new Map();
  let popupTitle = popupTarget.title || '';

  const onSessionEvent = (ev) => {
    if (ev.sessionId !== sessionId) return;
    try {
      const msg = JSON.parse(ev.message);
      if (msg.id || !msg.method) return;
      const params = msg.params || {};
      if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (params.args || []).map((a) => (a.value !== undefined ? String(a.value) : a.description || '')).join(' ');
        observer.addEvent({
          scenario: 'popup',
          event: 'console',
          source: 'popup',
          url: popupTarget.url,
          evidence: `${params.type || 'log'}: ${text}`,
          data: { level: params.type || 'log', text }
        });
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const ex = params.exceptionDetails || {};
        const message = (ex.exception && ex.exception.description) || ex.text || 'popup runtime exception';
        observer.addEvent({
          scenario: 'popup',
          event: 'page_error',
          source: 'popup',
          url: popupTarget.url,
          evidence: String(message),
          data: { message: String(message) }
        });
      } else if (msg.method === 'Network.requestWillBeSent') {
        const reqUrl = params.request && params.request.url;
        if (!reqUrl) return;
        const postMeta = truncateString(params.request.postData, MAX_POST_DATA_CHARS);
        const rec = observer.addEvent({
          scenario: 'popup',
          event: 'network_request',
          source: 'popup',
          url: reqUrl,
          method: params.request.method || 'GET',
          status: null,
          evidence: `popup 发起 ${params.request.method || 'GET'} ${reqUrl}`,
          data: {
            requestId: observer.nextNetworkRequestId(),
            domain: (() => { try { return new URL(reqUrl).host; } catch (_) { return null; } })(),
            resourceType: String(params.type || 'other').toLowerCase(),
            headers: params.request.headers || {},
            postData: postMeta.value,
            postDataTruncated: postMeta.truncated,
            redirectedFrom: null,
            serviceWorkerUrl: null,
            frameUrl: popupTarget.url,
            initiator: null,
            responseHeaders: null,
            responseBody: null,
            responseBodyTruncated: false,
            outcome: 'attempted',
            blockedByPolicy: false,
            failed: false,
            failureText: null
          }
        });
        pendingReqIds.set(params.requestId, rec);
      } else if (msg.method === 'Network.responseReceived') {
        const rec = pendingReqIds.get(params.requestId);
        if (rec && params.response) {
          rec.status = params.response.status;
          rec.data.outcome = 'response_received';
          rec.data.responseHeaders = params.response.headers || {};
          rec.evidence = `popup 发起 ${rec.method} ${rec.url} -> HTTP ${rec.status}`;
        }
      } else if (msg.method === 'Network.loadingFailed') {
        const rec = pendingReqIds.get(params.requestId);
        if (rec) {
          rec.data.failed = true;
          rec.data.outcome = 'failed';
          rec.data.failureText = params.errorText || 'loading failed';
          rec.evidence = `popup 发起 ${rec.method} ${rec.url} 失败: ${rec.data.failureText}`;
        }
      }
    } catch (_) {}
  };

  bcdp.on('Target.receivedMessageFromTarget', onSessionEvent);
  let clickedCount = 0;
  let shotBuf = null;

  try {
    const cdpStepTimeout = Math.min(4500, Math.max(500, remainingMs()));
    await sendCdpToSession(bcdp, sessionId, seqRef, 'Runtime.enable', {}, cdpStepTimeout);
    await sendCdpToSession(bcdp, sessionId, seqRef, 'Network.enable', {}, cdpStepTimeout);
    await sendCdpToSession(bcdp, sessionId, seqRef, 'Page.enable', {}, cdpStepTimeout);
    await observer.waitForIdle({
      idleMs: 500,
      minWaitMs: Math.min(500, remainingMs()),
      maxWaitMs: Math.min(3000, remainingMs()),
      shouldAbort
    });

    if (shouldAbort()) {
      return { clickedCount, targetUrl: popupTarget.url, popupOpened: true };
    }

    const titleRes = await sendCdpToSession(bcdp, sessionId, seqRef, 'Runtime.evaluate', {
      expression: 'document.title',
      returnByValue: true
    }, cdpStepTimeout).catch(() => null);
    if (titleRes && titleRes.result && titleRes.result.value) {
      popupTitle = titleRes.result.value;
    }

    const preShot = await sendCdpToSession(bcdp, sessionId, seqRef, 'Page.captureScreenshot', {
      format: 'png'
    }, cdpStepTimeout).catch(() => null);
    if (preShot && preShot.data) {
      shotBuf = Buffer.from(preShot.data, 'base64');
    }

    const hasTargetedInput = Boolean(scenarioConfig.popupInputSelector);
    const hasTargetedSubmit = Boolean(scenarioConfig.popupSubmitSelector);

    if (hasTargetedInput) {
      const valStr = scenarioConfig.popupTestValue !== null && scenarioConfig.popupTestValue !== undefined
        ? String(scenarioConfig.popupTestValue)
        : 'TEST_MARKER_001';
      const fillRes = await sendCdpToSession(bcdp, sessionId, seqRef, 'Runtime.evaluate', {
        expression: `(() => {
          const el = document.querySelector(${JSON.stringify(scenarioConfig.popupInputSelector)});
          if (!el) return { found: false };
          el.focus();
          el.value = ${JSON.stringify(valStr)};
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { found: true };
        })()`,
        returnByValue: true
      }, cdpStepTimeout).catch((err) => ({ __err: err.message }));

      if (fillRes && fillRes.result && fillRes.result.value && fillRes.result.value.found) {
        recordAction({
          type: 'fill_input',
          parameters: { page: popupRel, selector: scenarioConfig.popupInputSelector, value: valStr },
          status: 'success'
        });
      } else {
        recordAction({
          type: 'fill_input',
          parameters: { page: popupRel, selector: scenarioConfig.popupInputSelector, value: valStr },
          status: 'failed',
          error: makeErrorObj({
            code: 'ACTION_FAILED',
            message: `在弹窗页面未找到输入框选择器: ${scenarioConfig.popupInputSelector}`,
            operation: 'fill_input',
            resource: `${popupRel}#${scenarioConfig.popupInputSelector}`
          })
        });
      }
    }

    if (hasTargetedSubmit) {
      const clickRes = await sendCdpToSession(bcdp, sessionId, seqRef, 'Runtime.evaluate', {
        expression: `(() => {
          const el = document.querySelector(${JSON.stringify(scenarioConfig.popupSubmitSelector)});
          if (!el) return { found: false };
          el.click();
          return { found: true };
        })()`,
        returnByValue: true
      }, cdpStepTimeout).catch((err) => ({ __err: err.message }));

      if (clickRes && clickRes.result && clickRes.result.value && clickRes.result.value.found) {
        clickedCount += 1;
        recordAction({
          type: 'click_element',
          parameters: { page: popupRel, selector: scenarioConfig.popupSubmitSelector },
          status: 'success'
        });
        await observer.waitForIdle({
          idleMs: 500,
          minWaitMs: Math.min(350, remainingMs()),
          maxWaitMs: Math.min(3000, remainingMs()),
          shouldAbort
        });
      } else {
        recordAction({
          type: 'click_element',
          parameters: { page: popupRel, selector: scenarioConfig.popupSubmitSelector },
          status: 'failed',
          error: makeErrorObj({
            code: 'ACTION_FAILED',
            message: `在弹窗页面未找到提交/点击选择器: ${scenarioConfig.popupSubmitSelector}`,
            operation: 'click_element',
            resource: `${popupRel}#${scenarioConfig.popupSubmitSelector}`
          })
        });
      }
    } else if (!hasTargetedInput) {
      const foundRes = await sendCdpToSession(bcdp, sessionId, seqRef, 'Runtime.evaluate', {
        expression: buildPopupFindClickablesExpr(),
        returnByValue: true
      }, cdpStepTimeout).catch(() => null);
      const totalFound = Number((foundRes && foundRes.result && foundRes.result.value) || 0);
      const maxClicks = Math.min(totalFound, 5);

      for (let i = 0; i < maxClicks; i += 1) {
        if (shouldAbort()) break;
        try {
          const clickRes = await sendCdpToSession(bcdp, sessionId, seqRef, 'Runtime.evaluate', {
            expression: `(() => {
              const el = document.querySelector('[data-ext-audit-idx="${i}"]');
              if (!el) return false;
              el.click();
              return { clicked: true, label: (el.innerText || el.value || el.getAttribute('aria-label') || el.tagName).trim().slice(0, 40) };
            })()`,
            returnByValue: true
          }, cdpStepTimeout);
          if (clickRes && clickRes.result && clickRes.result.value && clickRes.result.value.clicked) {
            clickedCount += 1;
            recordAction({
              type: 'popup_click',
              parameters: { page: popupRel, index: i, label: clickRes.result.value.label || null },
              status: 'success'
            });
            await observer.waitForIdle({
              idleMs: 450,
              minWaitMs: Math.min(300, remainingMs()),
              maxWaitMs: Math.min(2500, remainingMs()),
              shouldAbort
            });
          }
        } catch (_) {
          break;
        }
      }
    }

    if (!shouldAbort()) {
      const postShot = await sendCdpToSession(bcdp, sessionId, seqRef, 'Page.captureScreenshot', {
        format: 'png'
      }, cdpStepTimeout).catch(() => null);
      if (postShot && postShot.data) {
        shotBuf = Buffer.from(postShot.data, 'base64');
      }
    }

    if (shotBuf) {
      const saved = saveShotBuf({
        buf: shotBuf,
        scenario: 'popup',
        label: 'popup-after-click',
        url: popupTarget.url,
        title: popupTitle
      });
      if (saved) {
        recordAction({
          type: 'capture_screenshot',
          parameters: { scenario: 'popup', label: 'popup-after-click', filename: saved.filename },
          status: 'success'
        });
      }
    }
  } finally {
    bcdp.off('Target.receivedMessageFromTarget', onSessionEvent);
    await bcdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
  }

  return { clickedCount, targetUrl: popupTarget.url, popupOpened: true };
}

async function waitForServiceWorkerIfExpected(context, manifestInfo, timeoutMs = 8000, shouldAbort = () => false) {
  if (shouldAbort()) return null;
  const existing = context.serviceWorkers();
  if (existing.length > 0) return existing[0];
  if (manifestInfo.background.type !== 'service_worker') return null;

  try {
    return await context.waitForEvent('serviceworker', { timeout: Math.max(200, timeoutMs) });
  } catch (_) {
    return context.serviceWorkers()[0] || null;
  }
}

function recordStateSnapshot(observer, scenario, label, snapshot) {
  if (!snapshot) return;
  if (snapshot.storageLocal && Object.keys(snapshot.storageLocal).length > 0) {
    observer.addEvent({
      scenario,
      event: 'storage_snapshot',
      source: 'extension-runtime',
      evidence: `只读快照 (${label}): chrome.storage.local 存在 ${Object.keys(snapshot.storageLocal).length} 个键 [${Object.keys(snapshot.storageLocal).join(', ')}]`,
      data: { label, keys: Object.keys(snapshot.storageLocal), preview: snapshot.storageLocal }
    });
  }
  if (Array.isArray(snapshot.alarms) && snapshot.alarms.length > 0) {
    observer.addEvent({
      scenario,
      event: 'alarms_snapshot',
      source: 'extension-runtime',
      evidence: `只读快照 (${label}): 检测到 ${snapshot.alarms.length} 个 chrome.alarms 定时任务 [${snapshot.alarms.map((a) => a.name).join(', ')}]`,
      data: { label, alarms: snapshot.alarms }
    });
  }
}

/**
 * 动态分析主执行器（通用、无侵入、独立 profile、失败/超时/取消保底落盘与清理）
 */
async function runAnalysis(options = {}) {
  const startedAt = formatIsoWithOffset();
  const logger = options.logger || console;
  const rawExtInput = path.resolve(options.extensionDir || path.join(process.cwd(), 'extension'));
  const keepProfile = Boolean(options.keepProfile);
  const timeoutSeconds =
    typeof options.timeoutSeconds === 'number' && Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds > 0
      ? options.timeoutSeconds
      : null;
  const extraWaitSeconds =
    typeof options.extraWaitSeconds === 'number' && Number.isFinite(options.extraWaitSeconds) && options.extraWaitSeconds > 0
      ? Math.min(30, options.extraWaitSeconds)
      : 0;
  const deadlineAt = timeoutSeconds ? Date.now() + Math.round(timeoutSeconds * 1000) : null;
  const scenarioConfig = options.scenarioConfig && typeof options.scenarioConfig === 'object' ? options.scenarioConfig : {};

  function emitProgress(stage, message) {
    if (typeof options.onProgress === 'function') {
      try {
        options.onProgress(stage, message);
      } catch (_) {}
    }
  }

  let actionSeq = 0;
  const actions = [];
  function recordAction({ type, parameters = {}, status, error = null }) {
    actionSeq += 1;
    actions.push({
      action_id: `act_${String(actionSeq).padStart(3, '0')}`,
      type,
      parameters,
      status,
      timestamp: formatIsoWithOffset(),
      error: error || null
    });
  }

  const collectorStatus = {
    network: { attempted: false, failed: false, reason: null },
    websocket: { attempted: false, failed: false, reason: null },
    dom_injection: { attempted: false, failed: false, reason: null },
    unsolicited_tab: { attempted: false, failed: false, reason: null },
    honeytoken_exfil: { attempted: false, failed: false, reason: null },
    storage_snapshot: { attempted: false, failed: false, reason: null },
    alarms: { attempted: false, failed: false, reason: null },
    fingerprint_api: { attempted: false, failed: false, reason: null },
    page_metrics: { attempted: false, failed: false, reason: null },
    console: { attempted: false, failed: false, reason: null },
    runtime_error: { attempted: false, failed: false, reason: null }
  };

  let extensionDir = rawExtInput;
  let unpackedTmpDir = null;
  let sourcePackage = null;
  let manifestInfo = null;

  try {
    if (isPackedExtensionFile(rawExtInput)) {
      emitProgress('unpacking', `正在解包扩展文件: ${path.basename(rawExtInput)}`);
      unpackedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-dyn-unpacked-'));
      const unpacked = unpackCrx(rawExtInput, unpackedTmpDir);
      extensionDir = unpacked.extensionDir;
      sourcePackage = {
        format: unpacked.format,
        crxVersion: unpacked.crxVersion,
        sourceFile: unpacked.sourceFile,
        sizeBytes: unpacked.sizeBytes,
        sha256: unpacked.sha256,
        filesExtracted: unpacked.filesExtracted,
        totalBytes: unpacked.totalBytes
      };
      recordAction({
        type: 'unpack_package',
        parameters: { file: path.basename(rawExtInput), format: unpacked.format, files: unpacked.filesExtracted },
        status: 'success'
      });
      logger.log(
        `[analyzer] 已解包 ${unpacked.format.toUpperCase()}: ${path.basename(rawExtInput)} (${unpacked.filesExtracted} 文件, ${(unpacked.sizeBytes / 1024).toFixed(1)} KB) -> ${extensionDir}`
      );
    }

    emitProgress('reading_manifest', '正在解析扩展 manifest.json');
    manifestInfo = parseExtensionManifest(extensionDir);
    recordAction({
      type: 'parse_manifest',
      parameters: { manifest_version: manifestInfo.manifestVersion, name: manifestInfo.name, version: manifestInfo.version },
      status: 'success'
    });
  } catch (prepErr) {
    if (unpackedTmpDir && !keepProfile) {
      fs.rmSync(unpackedTmpDir, { recursive: true, force: true });
    }
    prepErr.actions = actions;
    prepErr.sourcePackage = sourcePackage;
    throw prepErr;
  }

  const scenariosRequested = Array.isArray(options.scenarios) && options.scenarios.length > 0
    ? options.scenarios.slice()
    : DEFAULT_SCENARIOS.slice();
  if (options.withJsonPage && !scenariosRequested.includes('json_page')) {
    const idx = scenariosRequested.indexOf('page_load');
    if (idx !== -1) scenariosRequested.splice(idx + 1, 0, 'json_page');
    else scenariosRequested.unshift('json_page');
  }
  const networkMode = options.networkMode === 'block_external' ? 'block_external' : 'observe_only';
  const allowHosts = Array.isArray(options.allowHosts) ? options.allowHosts.slice() : [];
  if (options.url) {
    try {
      const h = new URL(options.url).hostname;
      if (h && !allowHosts.includes(h)) allowHosts.push(h);
    } catch (_) {}
  }

  const headless = Boolean(options.headless);
  const outFile = options.outFile ? path.resolve(options.outFile) : null;
  const screenshotsDir = options.screenshotsDir ? path.resolve(options.screenshotsDir) : null;

  const screenshots = [];
  let screenshotSeq = 0;

  function saveScreenshotBuffer({ buf, scenario, label, url, title }) {
    if (!screenshotsDir || !buf) return null;
    try {
      fs.mkdirSync(screenshotsDir, { recursive: true });
      screenshotSeq += 1;
      const safeLabel = String(label || scenario).replace(/[^a-zA-Z0-9_-]+/g, '-');
      const filename = `${String(screenshotSeq).padStart(2, '0')}-${safeLabel}.png`;
      const filePath = path.join(screenshotsDir, filename);
      fs.writeFileSync(filePath, buf);
      const entry = {
        scenario,
        label,
        filename,
        path: filePath,
        url: url || '',
        title: title || '',
        timestamp: formatIsoWithOffset(),
        sizeBytes: buf.length
      };
      screenshots.push(entry);
      return entry;
    } catch (_) {
      return null;
    }
  }

  async function takeScreenshot(page, scenario, label) {
    if (!screenshotsDir || !page || page.isClosed()) return null;
    try {
      const buf = await page.screenshot({ fullPage: false, timeout: 5000 });
      let title = '';
      try {
        title = await page.title();
      } catch (_) {}
      const entry = saveScreenshotBuffer({ buf, scenario, label, url: page.url(), title });
      if (entry) {
        recordAction({
          type: 'capture_screenshot',
          parameters: { scenario, label, filename: entry.filename },
          status: 'success'
        });
      }
      return entry;
    } catch (shotErr) {
      recordAction({
        type: 'capture_screenshot',
        parameters: { scenario, label },
        status: 'failed',
        error: makeErrorObj({
          code: 'CAPTURE_FAILED',
          message: `页面截图失败 (${label}): ${shotErr && shotErr.message ? shotErr.message : String(shotErr)}`,
          operation: 'capture_screenshot',
          resource: page.url() || label
        })
      });
      return null;
    }
  }

  // 每个扩展/每次分析使用独立临时 profile，避免不同扩展互相污染（S12）
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-dyn-profile-'));

  const coverage = {
    loadMethod: null,
    networkMode,
    scenariosRequested,
    scenariosExecuted: [],
    scenariosSkipped: [],
    serviceWorkerDeclared: manifestInfo.background.type === 'service_worker',
    serviceWorkerDetected: false,
    popupDeclared: Boolean(manifestInfo.popup),
    popupOpened: false,
    popupOpenMethod: null,
    popupButtonsClicked: 0,
    testUrls: [],
    contentScriptMatchedTestUrl: false,
    hostPermissionMatchedTestUrl: false,
    limitations: [
      'onStartup 与原生 CRX 更新(reason=update) 在未打包加载方式下不会触发；当前重点覆盖安装期(install)、页面加载、交互与弹窗运行时行为'
    ]
  };
  if (networkMode === 'block_external') {
    coverage.limitations.push('已开启 block_external 外网阻断模式：所有非本地回环及非扩展内部网络外联均被拦截记为 blocked');
  }

  const observer = new CdpObserver({ ignoreFavicon: true, networkMode, allowHosts });
  const storageSnapshots = [];
  let server = null;
  let context = null;
  let pendingLaunchPromise = null;
  let bcdp = null;
  let sw = null;
  let extensionId = null;
  let browserVersion = null;
  let runStatus = 'completed';
  let stopReason = 'completed';
  let cleanupStatus = 'completed';
  let runError = null;
  let activePage = null;

  // 超时与取消机制
  const abortState = { aborted: false, reason: null };
  let rejectAbort = null;
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  abortPromise.catch(() => {});

  function remainingMs() {
    if (!deadlineAt) return 60000;
    return Math.max(50, deadlineAt - Date.now());
  }

  function triggerAbort(reason) {
    if (abortState.aborted) return;
    abortState.aborted = true;
    abortState.reason = reason;
    // 立即异步释放 CDP / Browser 句柄以解除正在阻塞的 Playwright 调用
    Promise.resolve()
      .then(async () => {
        if (bcdp) await bcdp.detach().catch(() => {});
        if (context) await context.close().catch(() => {});
      })
      .catch(() => {});
    if (rejectAbort) {
      rejectAbort(new RunAbortError(reason));
    }
  }

  function checkExternalCancelled() {
    if (abortState.aborted) return true;
    if (typeof options.isCancelled === 'function') {
      try {
        if (options.isCancelled()) {
          triggerAbort('cancelled');
          return true;
        }
      } catch (_) {}
    }
    if (options.cancelFile) {
      try {
        if (fs.existsSync(options.cancelFile)) {
          triggerAbort('cancelled');
          return true;
        }
      } catch (_) {}
    }
    if (deadlineAt && Date.now() >= deadlineAt) {
      triggerAbort('timeout');
      return true;
    }
    return false;
  }

  let timeoutTimer = null;
  let cancelPollTimer = null;
  if (deadlineAt) {
    timeoutTimer = setTimeout(() => {
      triggerAbort('timeout');
    }, Math.max(50, deadlineAt - Date.now()));
  }
  if (typeof options.isCancelled === 'function' || options.cancelFile) {
    cancelPollTimer = setInterval(() => {
      checkExternalCancelled();
    }, 100);
  }

  async function runWithAbort(promise) {
    if (checkExternalCancelled()) {
      throw new RunAbortError(abortState.reason || 'cancelled');
    }
    const res = await Promise.race([promise, abortPromise]);
    if (checkExternalCancelled()) {
      throw new RunAbortError(abortState.reason || 'cancelled');
    }
    return res;
  }

  async function launchContextGuarded(launchArgs) {
    if (checkExternalCancelled()) {
      throw new RunAbortError(abortState.reason || 'cancelled');
    }
    const launchPromise = chromium.launchPersistentContext(profileDir, launchArgs);
    pendingLaunchPromise = launchPromise;
    launchPromise.then(
      (ctx) => {
        if (abortState.aborted && ctx) {
          ctx.close().catch(() => {});
        }
      },
      () => {}
    );
    const ctx = await runWithAbort(launchPromise);
    pendingLaunchPromise = null;
    if (abortState.aborted) {
      await ctx.close().catch(() => {});
      throw new RunAbortError(abortState.reason || 'cancelled');
    }
    context = ctx;
    try {
      browserVersion = ctx.browser() ? ctx.browser().version() : null;
    } catch (_) {}
    return ctx;
  }

  async function idleWait(opts = {}) {
    return runWithAbort(
      observer.waitForIdle({
        idleMs: opts.idleMs ?? 500,
        minWaitMs: Math.min(opts.minWaitMs ?? 300, remainingMs()),
        maxWaitMs: Math.min(opts.maxWaitMs ?? 4000, remainingMs()),
        shouldAbort: checkExternalCancelled
      })
    );
  }

  async function runDomAndPageCollectors(page, scenarioName) {
    await runWithAbort(observer.collectDomMutations(page, scenarioName));
    collectorStatus.dom_injection.attempted = true;
    await runWithAbort(observer.collectFingerprints(page, scenarioName));
    collectorStatus.fingerprint_api.attempted = true;
    await runWithAbort(observer.collectPageMetrics(page, scenarioName));
    collectorStatus.page_metrics.attempted = true;
  }

  try {
    checkExternalCancelled();
    emitProgress('preparing_environment', '正在启动本地诱饵站点并准备浏览器沙箱');

    // 1. 启动本地诱饵测试站点
    server = await runWithAbort(startHoneytokenServer({ port: options.port ?? 0 }));
    if (abortState.aborted) throw new RunAbortError(abortState.reason || 'cancelled');
    const targetUrl = options.url || server.testPageUrl;
    coverage.testUrls.push(targetUrl);
    coverage.contentScriptMatchedTestUrl = checkContentScriptMatch(manifestInfo, targetUrl);
    coverage.hostPermissionMatchedTestUrl = matchesAnyPattern(manifestInfo.hostPermissions, targetUrl);

    logger.log(`[analyzer] 目标扩展: ${manifestInfo.name} v${manifestInfo.version} (MV${manifestInfo.manifestVersion})`);
    logger.log(`[analyzer] 本地诱饵站点: ${server.baseUrl} | 目标页: ${targetUrl} | 网络模式: ${networkMode}`);
    logger.log(`[analyzer] 独立 Profile: ${profileDir} | headless=${headless}`);

    // 2. 启动干净 Chromium -> 先挂外部无侵入观测器 -> 再通过 CDP Extensions.loadUnpacked 加载扩展
    emitProgress('loading_extension', '正在启动浏览器并加载待测扩展');
    observer.setScenario('install');
    let loadedViaCdp = false;
    try {
      await launchContextGuarded({
        headless,
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
          '--enable-unsafe-extension-debugging',
          '--no-first-run',
          '--no-default-browser-check'
        ]
      });
      await runWithAbort(observer.attachContext(context));
      collectorStatus.network.attempted = true;
      collectorStatus.unsolicited_tab.attempted = true;
      collectorStatus.honeytoken_exfil.attempted = true;
      collectorStatus.console.attempted = true;
      collectorStatus.runtime_error.attempted = true;

      bcdp = await runWithAbort(context.browser().newBrowserCDPSession());
      const loaded = await runWithAbort(bcdp.send('Extensions.loadUnpacked', { path: manifestInfo.dir }));
      extensionId = loaded && loaded.id ? loaded.id : null;
      if (extensionId) observer.setExtensionId(extensionId);
      coverage.loadMethod = 'cdp:Extensions.loadUnpacked';
      loadedViaCdp = true;
      recordAction({
        type: 'load_extension',
        parameters: { method: coverage.loadMethod, extension_id: extensionId, network_mode: networkMode },
        status: 'success'
      });
      logger.log(`[analyzer] 已通过 CDP Extensions.loadUnpacked 加载扩展, ID=${extensionId}`);
    } catch (cdpLoadErr) {
      if (cdpLoadErr instanceof RunAbortError || abortState.aborted) {
        throw cdpLoadErr instanceof RunAbortError ? cdpLoadErr : new RunAbortError(abortState.reason || 'cancelled');
      }
      // 兜底：若旧版 Chromium 不支持 Extensions.loadUnpacked，则回退到 --load-extension
      logger.warn(`[analyzer] Extensions.loadUnpacked 不可用，回退到 --load-extension: ${cdpLoadErr.message}`);
      if (bcdp) {
        await bcdp.detach().catch(() => {});
        bcdp = null;
      }
      if (context) {
        await context.close().catch(() => {});
        context = null;
      }
      try {
        await launchContextGuarded({
          headless,
          args: [
            `--disable-extensions-except=${manifestInfo.dir}`,
            `--load-extension=${manifestInfo.dir}`,
            '--no-first-run',
            '--no-default-browser-check'
          ]
        });
        await runWithAbort(observer.attachContext(context));
        collectorStatus.network.attempted = true;
        collectorStatus.unsolicited_tab.attempted = true;
        collectorStatus.honeytoken_exfil.attempted = true;
        collectorStatus.console.attempted = true;
        collectorStatus.runtime_error.attempted = true;
        coverage.loadMethod = 'flag:--load-extension';
        coverage.limitations.push('回退到 --load-extension 加载：安装瞬间极早发出的网络包可能在观测器附着前已完成');
        recordAction({
          type: 'load_extension',
          parameters: { method: coverage.loadMethod, extension_id: extensionId, network_mode: networkMode },
          status: 'success'
        });
      } catch (flagLoadErr) {
        if (flagLoadErr instanceof RunAbortError || abortState.aborted) {
          throw flagLoadErr instanceof RunAbortError ? flagLoadErr : new RunAbortError(abortState.reason || 'cancelled');
        }
        recordAction({
          type: 'load_extension',
          parameters: { method: 'cdp+flag', dir: manifestInfo.dir },
          status: 'failed',
          error: makeErrorObj({
            code: 'EXTENSION_LOAD_FAILED',
            message: `加载扩展失败: ${flagLoadErr.message}`,
            operation: 'load_extension',
            resource: manifestInfo.dir
          })
        });
        stopReason = 'extension_load_failed';
        throw flagLoadErr;
      }
    }

    // ============================================================
    // Scenario: install（安装期恶意行为高发窗口）
    // ============================================================
    if (scenariosRequested.includes('install')) {
      emitProgress('executing_scenario', '正在观测安装期 (install) 运行行为');
      logger.log('\n=== Scenario: install ===');
      observer.setScenario('install');
      sw = await runWithAbort(
        waitForServiceWorkerIfExpected(context, manifestInfo, Math.min(8000, remainingMs()), checkExternalCancelled)
      );
      if (sw) {
        coverage.serviceWorkerDetected = true;
        if (!extensionId && sw.url().startsWith('chrome-extension://')) {
          extensionId = new URL(sw.url()).host;
          observer.setExtensionId(extensionId);
        }
        recordAction({
          type: 'wait_service_worker',
          parameters: { detected: true, service_worker_url: sw.url() },
          status: 'success'
        });
      } else if (coverage.serviceWorkerDeclared) {
        recordAction({
          type: 'wait_service_worker',
          parameters: { detected: false, expected: manifestInfo.background.target },
          status: 'failed',
          error: makeErrorObj({
            code: 'EXTENSION_LOAD_FAILED',
            message: `Manifest 声明了 Service Worker (${manifestInfo.background.target})，但在观测窗口内未检测到激活`,
            operation: 'wait_service_worker',
            resource: manifestInfo.background.target
          })
        });
      }
      await idleWait({ idleMs: 700, minWaitMs: loadedViaCdp ? 800 : 1200, maxWaitMs: 5000 });
      const snap = await runWithAbort(observer.snapshotExtensionState(sw));
      if (sw) {
        collectorStatus.storage_snapshot.attempted = true;
        collectorStatus.alarms.attempted = true;
      } else {
        collectorStatus.storage_snapshot.reason = '未检测到活动 Service Worker，无法采集中途或后台存储快照';
        collectorStatus.alarms.reason = '未检测到活动 Service Worker，无法采集 alarms 快照';
      }
      storageSnapshots.push(snap);
      recordStateSnapshot(observer, 'install', 'post-install', snap);

      if (screenshotsDir) {
        const unsolicitedPages = context
          .pages()
          .filter((p) => !observer.isRunnerPage(p) && p.url() && p.url() !== 'about:blank');
        for (let i = 0; i < Math.min(unsolicitedPages.length, 2); i += 1) {
          await takeScreenshot(unsolicitedPages[i], 'install', `install-unsolicited-tab-${i + 1}`);
        }
      }
      coverage.scenariosExecuted.push('install');
    } else {
      sw = await runWithAbort(
        waitForServiceWorkerIfExpected(context, manifestInfo, Math.min(4000, remainingMs()), checkExternalCancelled)
      );
      if (sw) {
        coverage.serviceWorkerDetected = true;
        if (!extensionId && sw.url().startsWith('chrome-extension://')) {
          extensionId = new URL(sw.url()).host;
          observer.setExtensionId(extensionId);
        }
      }
    }

    // ============================================================
    // Scenario: page_load（页面加载 + 外部 DOM/样式注入 & 指纹 & 指标检测）
    // ============================================================
    if (scenariosRequested.includes('page_load')) {
      emitProgress('executing_scenario', `正在访问诱饵测试页: ${targetUrl}`);
      logger.log('\n=== Scenario: page_load ===');
      observer.setScenario('page_load');
      activePage = await runWithAbort(observer.openRunnerPage(context));
      collectorStatus.websocket.attempted = true;
      collectorStatus.fingerprint_api.attempted = true;
      await runWithAbort(activePage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(15000, remainingMs()) }));
      recordAction({ type: 'navigate', parameters: { scenario: 'page_load', url: targetUrl }, status: 'success' });
      await idleWait({ idleMs: 600, minWaitMs: 600, maxWaitMs: 5000 });
      await runDomAndPageCollectors(activePage, 'page_load');
      await takeScreenshot(activePage, 'page_load', 'page-load');
      coverage.scenariosExecuted.push('page_load');
    }

    // ============================================================
    // Scenario: page_visit（Agent 可配置的指定页面访问与自定义交互）
    // ============================================================
    if (scenariosRequested.includes('page_visit')) {
      emitProgress('executing_scenario', `正在执行定制页面访问 (page_visit): ${targetUrl}`);
      logger.log('\n=== Scenario: page_visit ===');
      observer.setScenario('page_visit');
      activePage = await runWithAbort(observer.openRunnerPage(context));
      collectorStatus.websocket.attempted = true;
      collectorStatus.fingerprint_api.attempted = true;
      await runWithAbort(activePage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(15000, remainingMs()) }));
      recordAction({ type: 'navigate', parameters: { scenario: 'page_visit', url: targetUrl }, status: 'success' });
      await idleWait({ idleMs: 600, minWaitMs: 500, maxWaitMs: 4500 });

      if (scenarioConfig.fillInputs && typeof scenarioConfig.fillInputs === 'object') {
        for (const [selector, val] of Object.entries(scenarioConfig.fillInputs)) {
          try {
            const loc = activePage.locator(selector).first();
            if ((await loc.count()) === 0) {
              recordAction({
                type: 'fill_input',
                parameters: { selector, value: String(val) },
                status: 'failed',
                error: makeErrorObj({
                  code: 'ACTION_FAILED',
                  message: `页面中未找到输入选择器: ${selector}`,
                  operation: 'fill_input',
                  resource: `${targetUrl}#${selector}`
                })
              });
            } else {
              await runWithAbort(loc.fill(String(val), { timeout: Math.min(3000, remainingMs()) }));
              recordAction({ type: 'fill_input', parameters: { selector, value: String(val) }, status: 'success' });
              await idleWait({ idleMs: 400, minWaitMs: 250, maxWaitMs: 2000 });
            }
          } catch (fillErr) {
            if (fillErr instanceof RunAbortError || abortState.aborted) throw fillErr;
            recordAction({
              type: 'fill_input',
              parameters: { selector, value: String(val) },
              status: 'failed',
              error: makeErrorObj({
                code: 'ACTION_FAILED',
                message: `填充输入框失败 (${selector}): ${fillErr.message}`,
                operation: 'fill_input',
                resource: `${targetUrl}#${selector}`
              })
            });
          }
        }
      }

      if (Array.isArray(scenarioConfig.clickSelectors)) {
        for (const selector of scenarioConfig.clickSelectors) {
          try {
            const loc = activePage.locator(selector).first();
            if ((await loc.count()) === 0) {
              recordAction({
                type: 'click_element',
                parameters: { selector },
                status: 'failed',
                error: makeErrorObj({
                  code: 'ACTION_FAILED',
                  message: `页面中未找到点击选择器: ${selector}`,
                  operation: 'click_element',
                  resource: `${targetUrl}#${selector}`
                })
              });
            } else {
              await runWithAbort(loc.click({ timeout: Math.min(3000, remainingMs()) }));
              recordAction({ type: 'click_element', parameters: { selector }, status: 'success' });
              await idleWait({ idleMs: 500, minWaitMs: 300, maxWaitMs: 2500 });
            }
          } catch (clickErr) {
            if (clickErr instanceof RunAbortError || abortState.aborted) throw clickErr;
            recordAction({
              type: 'click_element',
              parameters: { selector },
              status: 'failed',
              error: makeErrorObj({
                code: 'ACTION_FAILED',
                message: `点击页面元素失败 (${selector}): ${clickErr.message}`,
                operation: 'click_element',
                resource: `${targetUrl}#${selector}`
              })
            });
          }
        }
      }

      if (scenarioConfig.scroll !== false) {
        await activePage.mouse.wheel(0, 600).catch(() => {});
        await activePage.evaluate(() => window.scrollBy(0, 300)).catch(() => {});
        recordAction({ type: 'scroll', parameters: { deltaY: 900 }, status: 'success' });
        await idleWait({ idleMs: 400, minWaitMs: 250, maxWaitMs: 2000 });
      }

      await runDomAndPageCollectors(activePage, 'page_visit');
      await takeScreenshot(activePage, 'page_visit', 'page-visit');
      coverage.scenariosExecuted.push('page_visit');
    }

    // ============================================================
    // Scenario: json_page（JSON 响应诱饵页，用于触发 JSON Formatter 类扩展）
    // ============================================================
    if (scenariosRequested.includes('json_page')) {
      emitProgress('executing_scenario', '正在访问 JSON 响应诱饵页 (json_page)');
      logger.log('\n=== Scenario: json_page ===');
      observer.setScenario('json_page');
      const jsonPage = await runWithAbort(observer.openRunnerPage(context));
      collectorStatus.websocket.attempted = true;
      collectorStatus.fingerprint_api.attempted = true;
      if (!coverage.testUrls.includes(server.jsonPageUrl)) {
        coverage.testUrls.push(server.jsonPageUrl);
      }
      await runWithAbort(jsonPage.goto(server.jsonPageUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(15000, remainingMs()) }));
      recordAction({ type: 'navigate', parameters: { scenario: 'json_page', url: server.jsonPageUrl }, status: 'success' });
      await idleWait({ idleMs: 600, minWaitMs: 600, maxWaitMs: 5000 });
      await runDomAndPageCollectors(jsonPage, 'json_page');
      await takeScreenshot(jsonPage, 'json_page', 'json-page');
      coverage.scenariosExecuted.push('json_page');
    }

    // ============================================================
    // Scenario: interaction（诱饵表单提交 + 通用页面交互 + 滚轮触发）
    // ============================================================
    if (scenariosRequested.includes('interaction')) {
      emitProgress('executing_scenario', '正在执行表单交互与页面事件触发 (interaction)');
      logger.log('\n=== Scenario: interaction ===');
      observer.setScenario('interaction');
      if (!activePage || activePage.isClosed()) {
        activePage = await runWithAbort(observer.openRunnerPage(context));
        collectorStatus.websocket.attempted = true;
        collectorStatus.fingerprint_api.attempted = true;
        await runWithAbort(activePage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(15000, remainingMs()) }));
        recordAction({ type: 'navigate', parameters: { scenario: 'interaction', url: targetUrl }, status: 'success' });
        await idleWait({ idleMs: 500, minWaitMs: 400, maxWaitMs: 3000 });
      }

      const hasLoginForm = (await activePage.locator('#login-email').count()) > 0 &&
        (await activePage.locator('#login-password').count()) > 0;
      if (hasLoginForm) {
        await runWithAbort(activePage.fill('#login-email', server.tokens.email));
        await runWithAbort(activePage.fill('#login-password', server.tokens.password));
        recordAction({
          type: 'fill_input',
          parameters: { selectors: ['#login-email', '#login-password'], source: 'honeytoken' },
          status: 'success'
        });
        if ((await activePage.locator('#login-submit').count()) > 0) {
          await runWithAbort(activePage.click('#login-submit'));
          recordAction({ type: 'click_element', parameters: { selector: '#login-submit' }, status: 'success' });
        }
        await idleWait({ idleMs: 600, minWaitMs: 400, maxWaitMs: 3500 });
      }

      if ((await activePage.locator('#poc-trigger-btn').count()) > 0) {
        await runWithAbort(activePage.click('#poc-trigger-btn'));
        recordAction({ type: 'click_element', parameters: { selector: '#poc-trigger-btn' }, status: 'success' });
        await idleWait({ idleMs: 600, minWaitMs: 400, maxWaitMs: 3500 });
      }

      await activePage.mouse.wheel(0, 600).catch(() => {});
      await activePage.evaluate(() => window.scrollBy(0, 300)).catch(() => {});
      recordAction({ type: 'scroll', parameters: { deltaY: 900 }, status: 'success' });
      await idleWait({ idleMs: 400, minWaitMs: 300, maxWaitMs: 2500 });
      await runDomAndPageCollectors(activePage, 'interaction');
      await takeScreenshot(activePage, 'interaction', 'interaction-after-submit');
      coverage.scenariosExecuted.push('interaction');
    }

    // ============================================================
    // Scenario: popup（优先保持活动标签上下文用 action.openPopup 打开真实弹窗，失败时回退 URL）
    // ============================================================
    if (scenariosRequested.includes('popup')) {
      emitProgress('executing_scenario', '正在打开并交互扩展弹窗 (popup)');
      logger.log('\n=== Scenario: popup ===');
      const requestedCustomPopupPage =
        typeof scenarioConfig.popupPage === 'string' && scenarioConfig.popupPage.trim()
          ? scenarioConfig.popupPage.trim().replace(/^\/+/, '').replace(/\\/g, '/')
          : null;
      const targetPopupRel = requestedCustomPopupPage || (manifestInfo.popup ? manifestInfo.popup.replace(/^\/+/, '') : null);

      if (!targetPopupRel) {
        const reason = 'manifest 未声明 default_popup 且未指定 page 参数';
        coverage.scenariosSkipped.push({ scenario: 'popup', reason });
        const hasExplicitPopupArgs = Boolean(scenarioConfig.popupInputSelector || scenarioConfig.popupSubmitSelector || options.requirePopup);
        recordAction({
          type: 'open_popup',
          parameters: { page: null },
          status: hasExplicitPopupArgs ? 'failed' : 'skipped',
          error: hasExplicitPopupArgs
            ? makeErrorObj({
                code: 'ACTION_FAILED',
                message: reason,
                operation: 'open_popup',
                resource: manifestInfo.manifestPath
              })
            : null
        });
      } else if (!extensionId) {
        const reason = '未获取到 extensionId，无法构造 popup URL';
        coverage.scenariosSkipped.push({ scenario: 'popup', reason });
        recordAction({
          type: 'open_popup',
          parameters: { page: targetPopupRel },
          status: 'failed',
          error: makeErrorObj({
            code: 'ACTION_FAILED',
            message: reason,
            operation: 'open_popup',
            resource: targetPopupRel
          })
        });
      } else {
        const expectedDiskFile = path.resolve(manifestInfo.dir, targetPopupRel.split('?')[0].split('#')[0]);
        if (requestedCustomPopupPage && !fs.existsSync(expectedDiskFile)) {
          const reason = `扩展包内不存在指定的弹窗/页面文件: ${targetPopupRel}`;
          coverage.scenariosSkipped.push({ scenario: 'popup', reason });
          recordAction({
            type: 'open_popup',
            parameters: { page: targetPopupRel },
            status: 'failed',
            error: makeErrorObj({
              code: 'ACTION_FAILED',
              message: reason,
              operation: 'open_popup',
              resource: targetPopupRel
            })
          });
        } else {
          observer.setScenario('popup');
          collectorStatus.websocket.attempted = true;
          collectorStatus.fingerprint_api.attempted = true;
          if (activePage && !activePage.isClosed()) {
            await activePage.bringToFront().catch(() => {});
          }

          const matchesManifestPopup = Boolean(manifestInfo.popup && manifestInfo.popup.replace(/^\/+/, '') === targetPopupRel);
          let handledRealPopup = false;
          if (bcdp && sw && !headless && matchesManifestPopup) {
            try {
              const res = await runWithAbort(
                runRealToolbarPopup({
                  bcdp,
                  sw,
                  extensionId,
                  popupRel: targetPopupRel,
                  observer,
                  saveShotBuf: saveScreenshotBuffer,
                  scenarioConfig,
                  recordAction,
                  shouldAbort: checkExternalCancelled,
                  remainingMs
                })
              );
              if (res && res.popupOpened) {
                coverage.popupOpened = true;
                coverage.popupOpenMethod = 'chrome.action.openPopup';
                coverage.popupButtonsClicked += res.clickedCount;
                handledRealPopup = true;
              }
            } catch (realPopupErr) {
              if (realPopupErr instanceof RunAbortError || abortState.aborted) {
                throw realPopupErr instanceof RunAbortError ? realPopupErr : new RunAbortError(abortState.reason || 'cancelled');
              }
              handledRealPopup = false;
            }
          }

          if (!handledRealPopup) {
            const popupUrl = `chrome-extension://${extensionId}/${targetPopupRel}`;
            const popupPage = await runWithAbort(observer.openRunnerPage(context));
            await runWithAbort(popupPage.goto(popupUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(10000, remainingMs()) }));
            coverage.popupOpened = true;
            coverage.popupOpenMethod = 'direct-url-fallback';
            recordAction({
              type: 'open_popup',
              parameters: { method: 'direct-url-fallback', page: targetPopupRel, url: popupUrl },
              status: 'success'
            });
            await idleWait({ idleMs: 500, minWaitMs: 400, maxWaitMs: 3000 });

            const hasTargetedInput = Boolean(scenarioConfig.popupInputSelector);
            const hasTargetedSubmit = Boolean(scenarioConfig.popupSubmitSelector);

            if (hasTargetedInput) {
              const valStr = scenarioConfig.popupTestValue !== null && scenarioConfig.popupTestValue !== undefined
                ? String(scenarioConfig.popupTestValue)
                : 'TEST_MARKER_001';
              try {
                const inputLoc = popupPage.locator(scenarioConfig.popupInputSelector).first();
                if ((await inputLoc.count()) === 0) {
                  recordAction({
                    type: 'fill_input',
                    parameters: { page: targetPopupRel, selector: scenarioConfig.popupInputSelector, value: valStr },
                    status: 'failed',
                    error: makeErrorObj({
                      code: 'ACTION_FAILED',
                      message: `在弹窗页面未找到输入框选择器: ${scenarioConfig.popupInputSelector}`,
                      operation: 'fill_input',
                      resource: `${targetPopupRel}#${scenarioConfig.popupInputSelector}`
                    })
                  });
                } else {
                  await runWithAbort(inputLoc.fill(valStr, { timeout: Math.min(2500, remainingMs()) }));
                  recordAction({
                    type: 'fill_input',
                    parameters: { page: targetPopupRel, selector: scenarioConfig.popupInputSelector, value: valStr },
                    status: 'success'
                  });
                  await idleWait({ idleMs: 350, minWaitMs: 250, maxWaitMs: 2000 });
                }
              } catch (e) {
                if (e instanceof RunAbortError || abortState.aborted) throw e;
                recordAction({
                  type: 'fill_input',
                  parameters: { page: targetPopupRel, selector: scenarioConfig.popupInputSelector, value: valStr },
                  status: 'failed',
                  error: makeErrorObj({
                    code: 'ACTION_FAILED',
                    message: `弹窗输入框填写失败 (${scenarioConfig.popupInputSelector}): ${e.message}`,
                    operation: 'fill_input',
                    resource: `${targetPopupRel}#${scenarioConfig.popupInputSelector}`
                  })
                });
              }
            }

            if (hasTargetedSubmit) {
              try {
                const submitLoc = popupPage.locator(scenarioConfig.popupSubmitSelector).first();
                if ((await submitLoc.count()) === 0) {
                  recordAction({
                    type: 'click_element',
                    parameters: { page: targetPopupRel, selector: scenarioConfig.popupSubmitSelector },
                    status: 'failed',
                    error: makeErrorObj({
                      code: 'ACTION_FAILED',
                      message: `在弹窗页面未找到提交/点击选择器: ${scenarioConfig.popupSubmitSelector}`,
                      operation: 'click_element',
                      resource: `${targetPopupRel}#${scenarioConfig.popupSubmitSelector}`
                    })
                  });
                } else {
                  await runWithAbort(submitLoc.click({ timeout: Math.min(2500, remainingMs()) }));
                  coverage.popupButtonsClicked += 1;
                  recordAction({
                    type: 'click_element',
                    parameters: { page: targetPopupRel, selector: scenarioConfig.popupSubmitSelector },
                    status: 'success'
                  });
                  await idleWait({ idleMs: 500, minWaitMs: 350, maxWaitMs: 3000 });
                }
              } catch (e) {
                if (e instanceof RunAbortError || abortState.aborted) throw e;
                recordAction({
                  type: 'click_element',
                  parameters: { page: targetPopupRel, selector: scenarioConfig.popupSubmitSelector },
                  status: 'failed',
                  error: makeErrorObj({
                    code: 'ACTION_FAILED',
                    message: `弹窗点击元素失败 (${scenarioConfig.popupSubmitSelector}): ${e.message}`,
                    operation: 'click_element',
                    resource: `${targetPopupRel}#${scenarioConfig.popupSubmitSelector}`
                  })
                });
              }
            } else if (!hasTargetedInput) {
              const totalFound = await popupPage.evaluate(buildPopupFindClickablesExpr()).catch(() => 0);
              const maxClicks = Math.min(Number(totalFound || 0), 5);
              for (let i = 0; i < maxClicks; i += 1) {
                if (checkExternalCancelled()) break;
                try {
                  const targetLoc = popupPage.locator(`[data-ext-audit-idx="${i}"]`).first();
                  if ((await targetLoc.count()) === 0) continue;
                  await runWithAbort(targetLoc.click({ timeout: Math.min(2000, remainingMs()) }));
                  coverage.popupButtonsClicked += 1;
                  recordAction({
                    type: 'popup_click',
                    parameters: { page: targetPopupRel, index: i },
                    status: 'success'
                  });
                  await idleWait({ idleMs: 500, minWaitMs: 350, maxWaitMs: 3000 });
                } catch (e) {
                  if (e instanceof RunAbortError || abortState.aborted) throw e;
                  break;
                }
              }
            }
            await takeScreenshot(popupPage, 'popup', 'popup-after-click');
          }
          coverage.scenariosExecuted.push('popup');
        }
      }
    }

    if (extraWaitSeconds > 0) {
      emitProgress('executing_scenario', `正在执行额外延时观测 (${extraWaitSeconds}s)`);
      logger.log(`\n=== Scenario: extra_wait (${extraWaitSeconds}s) ===`);
      observer.setScenario('extra_wait');
      const targetWaitMs = Math.round(extraWaitSeconds * 1000);
      const waitDeadline = Date.now() + targetWaitMs;
      while (Date.now() < waitDeadline) {
        if (checkExternalCancelled()) {
          throw new RunAbortError(abortState.reason || 'cancelled');
        }
        await new Promise((r) => setTimeout(r, Math.min(100, Math.max(20, waitDeadline - Date.now()))));
      }
      if (activePage && !activePage.isClosed()) {
        await runDomAndPageCollectors(activePage, 'extra_wait');
      }
      recordAction({
        type: 'extra_wait',
        parameters: { seconds: extraWaitSeconds },
        status: 'success'
      });
    }

    emitProgress('collecting_evidence', '正在采集中后期扩展状态快照并整理证据');
    // 采集交互与弹窗后的扩展后台只读状态快照
    if (sw) {
      const postSnap = await runWithAbort(observer.snapshotExtensionState(sw));
      collectorStatus.storage_snapshot.attempted = true;
      collectorStatus.alarms.attempted = true;
      storageSnapshots.push(postSnap);
      recordStateSnapshot(observer, observer.scenario, 'post-run', postSnap);
    }

    // ============================================================
    // Scenario: reload（可选：复用 profile 重启观测）
    // ============================================================
    if (scenariosRequested.includes('reload')) {
      emitProgress('executing_scenario', '正在执行扩展重启观测 (reload)');
      logger.log('\n=== Scenario: reload ===');
      if (bcdp) {
        await bcdp.detach().catch(() => {});
        bcdp = null;
      }
      if (context) {
        await context.close().catch(() => {});
        context = null;
      }

      observer.setScenario('reload');
      await launchContextGuarded({
        headless,
        args: [
          `--disable-extensions-except=${manifestInfo.dir}`,
          `--load-extension=${manifestInfo.dir}`,
          '--no-first-run',
          '--no-default-browser-check'
        ]
      });
      await runWithAbort(observer.attachContext(context));
      sw = await runWithAbort(
        waitForServiceWorkerIfExpected(context, manifestInfo, Math.min(6000, remainingMs()), checkExternalCancelled)
      );
      if (sw) coverage.serviceWorkerDetected = true;
      await idleWait({ idleMs: 700, minWaitMs: 800, maxWaitMs: 4000 });
      if (sw) {
        const postReloadSnap = await runWithAbort(observer.snapshotExtensionState(sw));
        storageSnapshots.push(postReloadSnap);
        recordStateSnapshot(observer, 'reload', 'post-reload', postReloadSnap);
      }
      recordAction({
        type: 'reload_browser',
        parameters: { scenario: 'reload', service_worker_detected: Boolean(sw) },
        status: 'success'
      });
      coverage.scenariosExecuted.push('reload');
    }
  } catch (err) {
    if (err instanceof RunAbortError || abortState.aborted) {
      const reason = (err && err.abortReason) || abortState.reason || 'cancelled';
      runStatus = reason === 'timeout' ? 'timeout' : 'cancelled';
      stopReason = reason === 'timeout' ? 'timeout' : 'cancelled';
      runError = err && err.message ? err.message : String(err);
      logger.warn(`[analyzer] 运行已按信号终止 (${stopReason})，正在保底写出已采集证据: ${runError}`);
    } else {
      runStatus = 'partial_error';
      if (stopReason === 'completed') stopReason = 'error';
      runError = err && err.stack ? err.stack : String(err);
      logger.error('[analyzer] 执行过程发生异常（将保底写出已采集证据）:', err.message);
    }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (cancelPollTimer) clearInterval(cancelPollTimer);
    emitProgress('cleaning_up', '正在关闭沙箱浏览器与临时目录');

    let cleanupOk = true;
    try {
      if (bcdp) await bcdp.detach().catch(() => {});
      if (pendingLaunchPromise) {
        const lateCtx = await Promise.race([
          pendingLaunchPromise.catch(() => null),
          new Promise((r) => setTimeout(() => r(null), 8000))
        ]);
        if (lateCtx && lateCtx !== context) {
          await lateCtx.close().catch(() => {});
        }
        pendingLaunchPromise = null;
      }
      if (context) await context.close().catch(() => {});
      if (server) await server.close().catch(() => {});
    } catch (_) {
      cleanupOk = false;
    }

    if (!keepProfile) {
      const okProfile = await removeDirWithRetry(profileDir);
      const okUnpacked = unpackedTmpDir ? await removeDirWithRetry(unpackedTmpDir) : true;
      if (!okProfile || !okUnpacked) cleanupOk = false;
    }
    cleanupStatus = cleanupOk ? 'completed' : 'failed';
  }

  const finishedAt = formatIsoWithOffset();
  const report = buildReport({
    manifestInfo,
    extensionId,
    sourcePackage,
    networkMode,
    browserInfo: { browser: 'Chromium (Playwright)', browserVersion, headless },
    startedAt,
    finishedAt,
    status: runStatus,
    stopReason,
    cleanupStatus,
    extensionLoaded: Boolean(coverage.loadMethod),
    error: runError,
    coverage,
    events: observer.events,
    honeytokens: server ? server.tokens : null,
    storageSnapshots,
    screenshots,
    actions,
    collectorStatus
  });

  // 无论是否中途出错/超时/取消，都在 finally 之后保底写入报告（解决 B4）
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');
  }

  return report;
}

module.exports = {
  DEFAULT_SCENARIOS,
  RunAbortError,
  formatIsoWithOffset,
  makeErrorObj,
  runAnalysis
};
