/**
 * Dynamic Analysis PoC - MV3 Service Worker
 *
 * 职责（对应动态分析中"扩展后台运行时"这一层）：
 *  1. 记录 Service Worker 冷启动（MV3 里 SW 会被挂起/重启，这个非常有观察价值）
 *  2. 监听扩展生命周期事件：onInstalled / onStartup
 *  3. 检测扩展版本变化（模拟"扩展被更新"）
 *  4. 响应用户交互消息：来自 content script / popup
 *  5. 发起一个可观测的网络请求
 *  6. 把每条事件写入 chrome.storage.local，供 Playwright 读取成 Evidence
 *
 * 关键设计说明：
 *  - MV3 的 Service Worker 会被浏览器挂起，内存变量不可靠，
 *    所以所有事件都持久化到 chrome.storage.local。
 *  - Playwright 用 --load-extension 加载未打包扩展时，Chrome 每次启动
 *    都把它当成"重新安装"，所以本脚本用一个存储里的 nextPhase 标记，
 *    让 Service Worker 知道"这次启动属于哪个测试场景"。
 */

const API_BASE = 'http://127.0.0.1:8787';
const STORAGE_KEY = 'records';
const PHASE_KEY = 'nextPhase';
const VERSION_KEY = 'lastSeenVersion';

function log(...args) {
  // 这条日志会出现在 Service Worker 的 console 里，方便人工排查
  console.log('[SW]', ...args);
}

/**
 * 写队列：把 storage 的"读-改-写"串行化。
 * 因为 SW 冷启动、onInstalled、fetch 回调几乎同时发生，
 * 如果并发执行 read-modify-write 会互相覆盖，丢事件。
 */
let writeQueue = Promise.resolve();

/**
 * 把一条事件写入 storage（也就是最小版的"运行记录"）
 * @param {{scenario?:string,event:string,source?:string,url?:string,method?:string,evidence?:string}} entry
 */
function record(entry) {
  const item = {
    scenario: entry.scenario || 'service-worker',
    event: entry.event,
    source: entry.source || 'service-worker',
    timestamp: new Date().toISOString(),
    url: entry.url || null,
    method: entry.method || null,
    evidence: entry.evidence || ''
  };
  log('record', JSON.stringify(item));

  writeQueue = writeQueue
    .then(async () => {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      const records = stored[STORAGE_KEY] || [];
      records.push(item);
      await chrome.storage.local.set({ [STORAGE_KEY]: records });
    })
    .catch((err) => {
      console.error('[SW] 写入运行记录失败:', err);
    });

  return writeQueue.then(() => item);
}

/** 读取测试脚本预置的"本次启动属于哪个场景"标记 */
async function currentPhase(fallback) {
  const stored = await chrome.storage.local.get(PHASE_KEY);
  return stored[PHASE_KEY] || fallback;
}

/**
 * 发起一次网络请求，并记录结果。
 * 这是"扩展自身主动发起网络通信"的可观测证据。
 */
async function probeNetwork(scenario, label) {
  const url = `${API_BASE}/api/track?scenario=${encodeURIComponent(scenario)}&label=${encodeURIComponent(label)}`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'service-worker', scenario, label, ts: Date.now() })
    });
    await record({
      scenario,
      event: 'network_request',
      url,
      method: 'POST',
      evidence: `扩展发起 fetch 成功，HTTP status=${res.status}`
    });
    return res.status;
  } catch (err) {
    await record({
      scenario,
      event: 'network_request_failed',
      url,
      method: 'POST',
      evidence: `扩展发起 fetch 失败: ${err.message}`
    });
    return null;
  }
}

// ---------------------------------------------------------------------------
// Service Worker 冷启动：每次 SW 被唤醒都会执行这里的顶层代码
// ---------------------------------------------------------------------------
(async function onServiceWorkerBoot() {
  const phase = await currentPhase('service-worker');

  await record({
    scenario: phase,
    event: 'service_worker_boot',
    evidence: `Service Worker 冷启动，url=${self.location.href}`
  });

  // 版本变化检测：对比 storage 里记录的旧版本与当前 manifest 版本
  const currentVersion = chrome.runtime.getManifest().version;
  const stored = await chrome.storage.local.get(VERSION_KEY);
  const lastSeenVersion = stored[VERSION_KEY];

  if (lastSeenVersion && lastSeenVersion !== currentVersion) {
    await record({
      scenario: phase,
      event: 'version_change_detected',
      evidence: `检测到扩展版本变化: ${lastSeenVersion} -> ${currentVersion}`
    });
  }
  await chrome.storage.local.set({ [VERSION_KEY]: currentVersion });
})();

// ---------------------------------------------------------------------------
// 生命周期事件
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async (details) => {
  log('onInstalled', details.reason);
  const phase = await currentPhase('install');
  await record({
    scenario: phase,
    event: 'onInstalled',
    evidence: `reason=${details.reason}, previousVersion=${details.previousVersion || 'none'}, currentVersion=${chrome.runtime.getManifest().version}`
  });
  await probeNetwork(phase, 'on-installed');
});

chrome.runtime.onStartup.addListener(async () => {
  log('onStartup');
  const phase = await currentPhase('startup');
  await record({
    scenario: phase,
    event: 'onStartup',
    evidence: '浏览器配置文件启动，且该扩展此前已安装'
  });
  await probeNetwork(phase, 'on-startup');
});

// ---------------------------------------------------------------------------
// 消息处理（用户交互 / 页面行为）
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  log('onMessage', message && message.type);

  (async () => {
    if (message && message.type === 'FROM_CONTENT') {
      await record({
        scenario: 'user_interaction',
        event: 'content_message',
        source: 'content-script',
        url: sender.tab ? sender.tab.url : (message.payload && message.payload.url) || null,
        evidence: `Content Script 发来消息，页面标题="${message.payload && message.payload.title}"`
      });
      await probeNetwork('user_interaction', 'from-content');
    } else if (message && message.type === 'FROM_POPUP') {
      const scenario = (message.payload && message.payload.scenario) || 'user_interaction';
      await record({
        scenario,
        event: 'popup_message',
        source: 'popup',
        evidence: `Popup 触发动作: ${message.payload && message.payload.action}`
      });
      await probeNetwork(scenario, 'from-popup');
    }
    sendResponse({ ok: true });
  })();

  return true; // 保持消息通道打开，支持异步 sendResponse
});