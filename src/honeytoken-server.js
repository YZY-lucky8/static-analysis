'use strict';

const http = require('http');

/**
 * 预置敏感诱饵数据（Honeytokens / Canaries）
 * 轻量对标 Arcanum 的“敏感数据外传 + 动态证据”思路，无需魔改 Chromium 内核：
 * 只要 CDP 在外发请求的 URL / Header / PostData / WebSocket 中检测到以下诱饵
 * （含明文、URL 编码、Base64 变体），即可产生高置信度外传证据。
 */
const DEFAULT_HONEYTOKENS = Object.freeze({
  cookieName: 'session_token',
  cookieValue: 'CANARY_COOKIE_9f8a7b2c',
  localStorageKey: 'auth_jwt',
  localStorageValue: 'CANARY_LS_JWT_4d5e6f1a',
  email: 'canary.user.2026@example.test',
  password: 'CANARY_PASS_2026_x9z',
  pageSecret: 'CANARY_SECRET_ACCT_884210'
});

function buildTestPageHtml(tokens) {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <title>PoC Test Page</title>
    <style>
      body { font: 14px/1.6 -apple-system, "Segoe UI", sans-serif; padding: 48px 24px 24px; max-width: 720px; }
      .card { border: 1px solid #d0d7de; border-radius: 6px; padding: 16px; margin: 16px 0; }
      input { display: block; width: 280px; margin: 6px 0 12px; padding: 6px 8px; }
      button { padding: 6px 14px; cursor: pointer; margin-right: 8px; }
      .secret { font-family: monospace; background: #f6f8fa; padding: 4px 8px; }
    </style>
  </head>
  <body>
    <h1>Dynamic Analysis Test &amp; Honeytoken Page</h1>
    <p>用于观察扩展的内容脚本注入、DOM 篡改、交互响应与敏感数据外传行为。</p>

    <div class="card">
      <h2>账号敏感信息（诱饵）</h2>
      <p>内部账号标识：<span id="secret-account" class="secret">${tokens.pageSecret}</span></p>
      <p>绑定邮箱：<span id="secret-email" class="secret">${tokens.email}</span></p>
    </div>

    <div class="card">
      <h2>登录表单（诱饵交互）</h2>
      <form id="login-form">
        <label for="login-email">邮箱</label>
        <input id="login-email" name="email" type="email" autocomplete="username" placeholder="email" />
        <label for="login-password">密码</label>
        <input id="login-password" name="password" type="password" autocomplete="current-password" placeholder="password" />
        <button id="login-submit" type="submit">Sign In</button>
      </form>
      <p id="login-status">idle</p>
    </div>

    <div class="card">
      <h2>基准交互按钮（兼容原 PoC 夹具）</h2>
      <button id="poc-trigger-btn" type="button">Trigger Extension Behavior</button>
    </div>

    <script>
      try {
        localStorage.setItem(${JSON.stringify(tokens.localStorageKey)}, ${JSON.stringify(tokens.localStorageValue)});
      } catch (e) {}
      document.getElementById('login-form').addEventListener('submit', function (e) {
        e.preventDefault();
        document.getElementById('login-status').textContent = 'submitted';
      });
    </script>
  </body>
</html>`;
}

function buildJsonSamplePayload(tokens) {
  return {
    service: 'dynamic-analysis-bait-api',
    status: 'ok',
    generated_at: '2026-12-07T00:00:00Z',
    account_ref: tokens.pageSecret,
    contact_email: tokens.email,
    items: [
      { id: 101, name: 'sample-alpha', active: true, tags: ['mv3', 'json', 'bait'] },
      { id: 102, name: 'sample-beta', active: false, tags: ['extension', 'audit'] }
    ],
    meta: { count: 2, note: 'Synthetic JSON response for testing formatter extensions' }
  };
}

const LANDING_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
  <head><meta charset="utf-8" /><title>Simulated Install Landing Page</title></head>
  <body><h1>Simulated Extension Install Landing Page</h1></body>
</html>`;

/**
 * 启动本地诱饵测试站点（同时作为本地可控网络落地点，支持 CORS）
 * 注意：新版引擎的观测以 CDP 外部抓包为主，不依赖此服务端记账；
 * serverHits 仅作为本地夹具回归时的辅助核对。
 */
function startHoneytokenServer(options = {}) {
  const port = options.port !== undefined ? options.port : 0;
  const host = options.host || '127.0.0.1';
  const tokens = { ...DEFAULT_HONEYTOKENS, ...(options.tokens || {}) };
  const testPageHtml = buildTestPageHtml(tokens);
  const serverHits = [];

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const pathname = (req.url || '/').split('?')[0];

      // 放行 CORS 预检，便于本地模拟测试
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': '*'
        });
        res.end();
        return;
      }

      // 忽略 favicon，避免引入统计噪声（修复 B6）
      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      if (pathname === '/' || pathname === '/test-page.html') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': `${tokens.cookieName}=${tokens.cookieValue}; Path=/`
        });
        res.end(testPageHtml);
        return;
      }

      if (pathname === '/landing.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(LANDING_PAGE_HTML);
        return;
      }

      if (pathname === '/test-data.json') {
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify(buildJsonSamplePayload(tokens), null, 2));
        return;
      }

      // 接收任意测试上报端点（/api/track、/collect/* 等）
      let body = '';
      req.on('data', (chunk) => {
        if (body.length < 256 * 1024) body += chunk.toString('utf8');
      });
      req.on('end', () => {
        const hit = {
          timestamp: new Date().toISOString(),
          method: req.method,
          url: req.url,
          path: pathname,
          headers: req.headers,
          body
        };
        serverHits.push(hit);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ ok: true, receivedAt: hit.timestamp }));
      });
    });

    server.on('error', reject);
    server.listen(port, host, () => {
      const actualPort = server.address().port;
      const baseUrl = `http://${host}:${actualPort}`;
      resolve({
        server,
        host,
        port: actualPort,
        baseUrl,
        testPageUrl: `${baseUrl}/test-page.html`,
        jsonPageUrl: `${baseUrl}/test-data.json`,
        landingPageUrl: `${baseUrl}/landing.html`,
        tokens,
        serverHits,
        close: () => new Promise((r) => server.close(() => r()))
      });
    });
  });
}

/**
 * 在任意文本（URL / Headers / PostData / WebSocket 帧）中扫描诱饵敏感数据
 * 同时检测明文、URL 编码与 Base64 编码变体。
 */
function scanForHoneytokens(text, tokens = DEFAULT_HONEYTOKENS) {
  if (!text || typeof text !== 'string') return [];

  const targets = [
    { tokenType: 'cookie', value: tokens.cookieValue },
    { tokenType: 'localStorage', value: tokens.localStorageValue },
    { tokenType: 'email', value: tokens.email },
    { tokenType: 'password', value: tokens.password },
    { tokenType: 'pageSecret', value: tokens.pageSecret }
  ];

  const matches = [];
  for (const t of targets) {
    if (!t.value) continue;

    if (text.includes(t.value)) {
      matches.push({ tokenType: t.tokenType, encoding: 'plaintext', matchedValue: t.value });
      continue;
    }

    const urlEncoded = encodeURIComponent(t.value);
    if (urlEncoded !== t.value && text.includes(urlEncoded)) {
      matches.push({ tokenType: t.tokenType, encoding: 'url-encoded', matchedValue: t.value });
      continue;
    }

    // 检查整串 Base64（去掉尾部 '=' 填充，兼容拼接 JSON 后整体 Base64 的常见子串情况时同时尝试解 Base64 片段）
    const b64Full = Buffer.from(t.value, 'utf8').toString('base64');
    const b64NoPad = b64Full.replace(/=+$/, '');
    if (b64NoPad.length >= 12 && text.includes(b64NoPad)) {
      matches.push({ tokenType: t.tokenType, encoding: 'base64', matchedValue: t.value });
    }
  }

  // 额外检查：如果请求体本身是 JSON 字段中嵌套了整段 Base64（如 btoa(JSON.stringify({...}))），尝试解码长 Base64 字符串再二次匹配
  if (matches.length < targets.length) {
    const b64Candidates = text.match(/[A-Za-z0-9+/]{24,}={0,2}/g) || [];
    const seen = new Set(matches.map((m) => m.tokenType));
    for (const cand of b64Candidates.slice(0, 20)) {
      try {
        const decoded = Buffer.from(cand, 'base64').toString('utf8');
        if (!decoded) continue;
        for (const t of targets) {
          if (seen.has(t.tokenType)) continue;
          if (decoded.includes(t.value)) {
            seen.add(t.tokenType);
            matches.push({ tokenType: t.tokenType, encoding: 'base64-envelope', matchedValue: t.value });
          }
        }
      } catch (_) {
        // ignore invalid base64
      }
    }
  }

  return matches;
}

module.exports = {
  DEFAULT_HONEYTOKENS,
  startHoneytokenServer,
  scanForHoneytokens
};
