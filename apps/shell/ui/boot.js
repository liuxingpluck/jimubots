(() => {
  'use strict';

  const server = (window.__JIMUBOTS_SERVER__ || 'http://127.0.0.1:30186').replace(/\/+$/, '');
  const shellVersion =
    String(window.__JIMUBOTS_SHELL_VERSION__ || '0.8.001')
      .trim()
      .replace(/^v/i, '') || '0.8.001';
  window.__JIMUBOTS_SHELL_VERSION__ = shellVersion;

  const FAST_RETRY_MS = 800;
  const SLOW_RETRY_MS = 2000;
  let attempts = 0;

  const faceEl = document.getElementById('face');
  const titleEl = document.getElementById('title');
  const detailEl = document.getElementById('detail');

  document.title = `积木AI v${shellVersion}`;
  if (titleEl) {
    titleEl.textContent = `正在连接 积木AI v${shellVersion}…`;
  }

  function showWaiting(reason) {
    if (faceEl) faceEl.textContent = attempts > 5 ? '(－_－) zzZ' : '(・ω・)';
    if (titleEl) {
      titleEl.textContent =
        attempts > 5
          ? `休假中 / 等待后端就绪 (壳子 v${shellVersion})`
          : `正在连接 积木AI v${shellVersion}…`;
    }
    if (detailEl) detailEl.textContent = reason;
  }

  async function tryConnect() {
    attempts += 1;
    if (detailEl) detailEl.textContent = server;
    try {
      await fetch(`${server}/api/health`, { mode: 'no-cors', cache: 'no-store' });
      window.location.replace(`${server}/`);
    } catch (_error) {
      const delay = attempts <= 5 ? FAST_RETRY_MS : SLOW_RETRY_MS;
      showWaiting(`等待后端响应：${server}（${(delay / 1000).toFixed(1)} 秒后重试）`);
      window.setTimeout(tryConnect, delay);
    }
  }

  void tryConnect();
})();
