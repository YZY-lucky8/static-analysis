/**
 * Dynamic Analysis PoC - Popup
 *
 * 职责：模拟"用户点击扩展图标后与扩展交互"这一行为。
 * 点击按钮会给 Service Worker 发消息，从而触发可观测的运行行为。
 */

const logEl = document.getElementById('popup-log');

function log(message) {
  console.log('[Popup]', message);
  logEl.textContent = message;
}

function send(payload, label) {
  log('sending: ' + label);
  chrome.runtime.sendMessage({ type: 'FROM_POPUP', payload }, (response) => {
    log(label + ' -> response ' + JSON.stringify(response));
  });
}

document.getElementById('popup-ping').addEventListener('click', () => {
  send({ action: 'ping', scenario: 'user_interaction' }, 'ping');
});

document.getElementById('popup-probe').addEventListener('click', () => {
  send({ action: 'network-probe', scenario: 'network_request' }, 'network-probe');
});

console.log('[Popup] popup loaded');