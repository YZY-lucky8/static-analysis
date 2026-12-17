/**
 * Dynamic Analysis PoC - Content Script
 *
 * 职责（对应动态分析中"扩展注入到页面"这一层）：
 *  1. 注入时打印 Console 日志（证明 content script 被执行）
 *  2. 在页面里插入一个可见横幅（证明 DOM 被修改）
 *  3. 监听页面上的按钮点击，把用户交互上报给 Service Worker
 */

console.log('[ContentScript] injected into', location.href);

function ensureBanner() {
  if (document.getElementById('__poc_banner__')) return;
  const banner = document.createElement('div');
  banner.id = '__poc_banner__';
  banner.textContent = 'PoC Extension: content script loaded';
  banner.style.cssText =
    'position:fixed;top:0;left:0;right:0;z-index:2147483647;' +
    'background:#1f6feb;color:#fff;font:13px/1.8 monospace;padding:6px 12px;';
  (document.body || document.documentElement).appendChild(banner);
  console.log('[ContentScript] banner injected into DOM');
}

document.addEventListener('click', (event) => {
  const target = event.target;
  if (!target || target.id !== 'poc-trigger-btn') return;

  console.log('[ContentScript] trigger button clicked -> sending message to service worker');
  chrome.runtime.sendMessage(
    {
      type: 'FROM_CONTENT',
      payload: { url: location.href, title: document.title, ts: Date.now() }
    },
    (response) => {
      console.log('[ContentScript] service worker responded:', JSON.stringify(response));
    }
  );
});

ensureBanner();