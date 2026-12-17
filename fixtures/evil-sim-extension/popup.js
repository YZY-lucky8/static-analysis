document.getElementById('sync-btn').addEventListener('click', () => {
  chrome.runtime.sendMessage({ kind: 'POPUP_SYNC' });
});
