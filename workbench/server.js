'use strict';

/**
 * 零依赖本地动态分析可视化工作台服务端（Node 原生 http + SSE）
 * 启动方式：node workbench/server.js [--port 3888] 或 npm run workbench
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const { getCapabilities } = require('../src/agent-adapter');
const { inspectSample } = require('./inspectors');
const { createPresetStore } = require('./presets');
const { TaskManager } = require('./task-manager');

const REPO_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(REPO_ROOT, 'workbench-data');
const MAX_JSON_BODY = 2 * 1024 * 1024;
const MAX_UPLOAD_BODY = 100 * 1024 * 1024;

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error(`请求体超出上限 (${maxBytes} bytes)`), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const buf = await readBuffer(req, MAX_JSON_BODY);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw Object.assign(new Error(`非法 JSON 请求体: ${err.message}`), { statusCode: 400 });
  }
}

function listAvailableSamples(uploadsDir) {
  const samples = [];

  const evilDir = path.join(REPO_ROOT, 'fixtures', 'evil-sim-extension');
  if (fs.existsSync(evilDir)) {
    samples.push({
      id: 'fixture-evil-sim',
      label: '[内置夹具] Simulated Malicious Fixture (evil-sim-extension)',
      kind: 'directory',
      group: 'builtin',
      path: evilDir.replace(/\\/g, '/')
    });
  }

  const pocDir = path.join(REPO_ROOT, 'extension');
  if (fs.existsSync(pocDir)) {
    samples.push({
      id: 'fixture-poc',
      label: '[内置夹具] PoC Baseline Extension (extension/)',
      kind: 'directory',
      group: 'builtin',
      path: pocDir.replace(/\\/g, '/')
    });
  }

  const samplesDir = path.join(REPO_ROOT, 'samples');
  if (fs.existsSync(samplesDir)) {
    for (const ent of fs.readdirSync(samplesDir, { withFileTypes: true })) {
      if (ent.isFile() && /\.(crx|zip)$/i.test(ent.name)) {
        const p = path.join(samplesDir, ent.name);
        samples.push({
          id: `sample-${ent.name}`,
          label: `[本地样本包] ${ent.name}`,
          kind: path.extname(ent.name).slice(1).toLowerCase(),
          group: 'samples',
          path: p.replace(/\\/g, '/')
        });
      } else if (ent.isDirectory() && fs.existsSync(path.join(samplesDir, ent.name, 'manifest.json'))) {
        samples.push({
          id: `sample-dir-${ent.name}`,
          label: `[本地解压目录] ${ent.name}`,
          kind: 'directory',
          group: 'samples',
          path: path.join(samplesDir, ent.name).replace(/\\/g, '/')
        });
      }
    }
  }

  if (fs.existsSync(uploadsDir)) {
    const uploaded = fs
      .readdirSync(uploadsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(crx|zip)$/i.test(e.name))
      .map((e) => {
        const p = path.join(uploadsDir, e.name);
        const st = fs.statSync(p);
        return {
          id: `upload-${e.name}`,
          label: `[已上传] ${e.name}`,
          kind: path.extname(e.name).slice(1).toLowerCase(),
          group: 'uploads',
          path: p.replace(/\\/g, '/'),
          mtime: st.mtimeMs
        };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const u of uploaded) {
      delete u.mtime;
      samples.push(u);
    }
  }

  return samples;
}

function createWorkbenchServer(options = {}) {
  const dataDir = path.resolve(options.dataDir || DATA_DIR);
  const presetStore = createPresetStore(dataDir);
  const taskManager = new TaskManager(dataDir);
  const sseClients = new Set();

  const unsubscribe = taskManager.subscribe(({ event, data }) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const clientRes of sseClients) {
      try {
        clientRes.write(msg);
      } catch (_) {
        sseClients.delete(clientRes);
      }
    }
  });

  const heartbeatTimer = setInterval(() => {
    for (const clientRes of sseClients) {
      try {
        clientRes.write(': ping\n\n');
      } catch (_) {
        sseClients.delete(clientRes);
      }
    }
  }, 15000);

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const pathname = decodeURIComponent(urlObj.pathname);
      const method = req.method || 'GET';

      // -------------------- API 路由 --------------------
      if (pathname === '/api/capabilities' && method === 'GET') {
        return sendJson(res, 200, getCapabilities());
      }

      if (pathname === '/api/samples' && method === 'GET') {
        return sendJson(res, 200, { samples: listAvailableSamples(taskManager.uploadsDir) });
      }

      if (pathname === '/api/samples/upload' && method === 'POST') {
        const rawHeaderName = String(req.headers['x-filename'] || 'uploaded-extension.crx');
        let decodedName = rawHeaderName;
        try {
          decodedName = decodeURIComponent(rawHeaderName);
        } catch (_) {}
        const baseName = path.basename(decodedName).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_');
        if (!/\.(crx|zip)$/i.test(baseName)) {
          return sendJson(res, 400, { error: '仅允许上传 .crx 或 .zip 扩展包' });
        }
        const buf = await readBuffer(req, MAX_UPLOAD_BODY);
        if (buf.length < 22) {
          return sendJson(res, 400, { error: '上传文件过小，不是合法的扩展包' });
        }
        const stamp = Date.now();
        const savedName = `${stamp}-${baseName}`;
        const destPath = path.join(taskManager.uploadsDir, savedName);
        fs.mkdirSync(taskManager.uploadsDir, { recursive: true });
        fs.writeFileSync(destPath, buf);
        return sendJson(res, 200, {
          sample: {
            id: `upload-${savedName}`,
            label: `[已上传] ${baseName}`,
            kind: path.extname(savedName).slice(1).toLowerCase(),
            group: 'uploads',
            path: destPath.replace(/\\/g, '/')
          }
        });
      }

      if (pathname === '/api/inspect' && method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const info = inspectSample(body.sample_path);
          return sendJson(res, 200, info);
        } catch (err) {
          return sendJson(res, 400, {
            error: err.message || String(err),
            code: err.code || 'INSPECT_FAILED'
          });
        }
      }

      if (pathname === '/api/presets' && method === 'GET') {
        return sendJson(res, 200, { presets: presetStore.listPresets() });
      }

      if (pathname === '/api/presets' && method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const saved = presetStore.saveCustomPreset(body);
          return sendJson(res, 200, { preset: saved, presets: presetStore.listPresets() });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      const presetDeleteMatch = pathname.match(/^\/api\/presets\/([^/]+)$/);
      if (presetDeleteMatch && method === 'DELETE') {
        try {
          const ok = presetStore.deleteCustomPreset(presetDeleteMatch[1]);
          if (!ok) return sendJson(res, 404, { error: '未找到指定自定义预设' });
          return sendJson(res, 200, { ok: true, presets: presetStore.listPresets() });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }

      if (pathname === '/api/jobs' && method === 'GET') {
        return sendJson(res, 200, { jobs: taskManager.listJobs() });
      }

      if (pathname === '/api/jobs' && method === 'POST') {
        const body = await readJsonBody(req);
        const queued = taskManager.enqueueJob(body);
        return sendJson(res, 202, queued);
      }

      const jobCancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
      if (jobCancelMatch && method === 'POST') {
        const cancelRes = taskManager.cancelJob(jobCancelMatch[1]);
        if (!cancelRes) return sendJson(res, 404, { error: '未找到指定任务' });
        return sendJson(res, 200, cancelRes);
      }

      if (pathname === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ jobs: taskManager.listJobs() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (pathname === '/api/runs' && method === 'GET') {
        return sendJson(res, 200, { runs: taskManager.listRuns() });
      }

      if (pathname === '/api/shutdown' && method === 'POST') {
        for (const j of taskManager.listJobs()) {
          if (j.state !== 'finished') {
            taskManager.cancelJob(j.job_id);
          }
        }
        sendJson(res, 200, { ok: true, message: '工作台服务正在关闭' });
        setTimeout(() => {
          if (typeof options.onShutdown === 'function') {
            options.onShutdown();
          } else {
            for (const c of sseClients) {
              try { c.end(); } catch (_) {}
            }
            sseClients.clear();
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            server.close(() => {});
          }
        }, 150);
        return;
      }

      const runDetailMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
      if (runDetailMatch && method === 'GET') {
        const bundle = taskManager.getRun(runDetailMatch[1]);
        if (!bundle) return sendJson(res, 404, { error: '未找到运行记录' });
        return sendJson(res, 200, bundle);
      }
      if (runDetailMatch && method === 'DELETE') {
        try {
          const ok = taskManager.deleteRun(runDetailMatch[1]);
          if (!ok) return sendJson(res, 404, { error: '未找到运行记录' });
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 409, { error: err.message });
        }
      }

      const runJsonlMatch = pathname.match(/^\/api\/runs\/([^/]+)\/jsonl$/);
      if (runJsonlMatch && method === 'GET') {
        const kind = urlObj.searchParams.get('kind') === 'network' ? 'network' : 'runtime';
        const records = taskManager.readRunJsonl(runJsonlMatch[1], kind);
        if (records === null) return sendJson(res, 404, { error: '未找到对应日志文件' });
        return sendJson(res, 200, { kind, records });
      }

      const runArtMatch = pathname.match(/^\/api\/runs\/([^/]+)\/artifacts\/([^/]+)$/);
      if (runArtMatch && method === 'GET') {
        const found = taskManager.resolveRunArtifact(runArtMatch[1], runArtMatch[2]);
        if (!found) return sendJson(res, 404, { error: '未找到指定产物' });
        const ext = path.extname(found.absPath).toLowerCase();
        const mime = MIME_MAP[ext] || 'application/octet-stream';
        res.writeHead(200, {
          'Content-Type': mime,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store'
        });
        fs.createReadStream(found.absPath).pipe(res);
        return;
      }

      const runExportMatch = pathname.match(/^\/api\/runs\/([^/]+)\/export-html$/);
      if (runExportMatch && method === 'GET') {
        const html = taskManager.renderRunOfflineHtml(runExportMatch[1]);
        if (!html) return sendJson(res, 404, { error: '该次运行未生成可导出的报告数据' });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Disposition': `attachment; filename="dynamic-report-${runExportMatch[1]}.html"`,
          'Cache-Control': 'no-store'
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: `未知 API 接口: ${method} ${pathname}` });
      }

      // -------------------- 静态页面托管 --------------------
      const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const absTarget = path.resolve(PUBLIC_DIR, relPath);
      if (absTarget !== PUBLIC_DIR && !absTarget.startsWith(PUBLIC_DIR + path.sep)) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
        return sendJson(res, 404, { error: 'Not Found' });
      }
      const ext = path.extname(absTarget).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      fs.createReadStream(absTarget).pipe(res);
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      sendJson(res, code, { error: err && err.message ? err.message : String(err) });
    }
  });

  server.on('close', () => {
    clearInterval(heartbeatTimer);
    unsubscribe();
    for (const c of sseClients) {
      try {
        c.end();
      } catch (_) {}
    }
    sseClients.clear();
  });

  return { server, taskManager, presetStore };
}

function parseCliArgs(argv) {
  let port = null;
  let openBrowser = false;
  let logFile = null;

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--port' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isInteger(n) && n >= 0 && n <= 65535) port = n;
    } else if (tok === '--open') {
      openBrowser = true;
    } else if (tok === '--no-open') {
      openBrowser = false;
    } else if (tok === '--log-file' && argv[i + 1]) {
      logFile = path.resolve(argv[++i]);
    }
  }

  if (port === null) {
    const envPort = Number(process.env.WORKBENCH_PORT || 3888);
    port = Number.isInteger(envPort) && envPort >= 0 ? envPort : 3888;
  }

  return { port, openBrowser, logFile };
}

function openBrowserUrl(url) {
  if (process.env.NO_OPEN === '1') return;
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (_) {}
}

function probeExistingWorkbench(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/capabilities`, { timeout: 1500 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(false);
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(Boolean(data && data.schema_version === 'agent-tools/1.0' && data.tool_name === 'dynamic.analyze'));
        } catch (_) {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

function tryListenPort(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

function setupOptionalLogFile(logFile) {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, `=== Workbench 启动于 ${new Date().toISOString()} ===\n`, 'utf8');
  const append = (level, args) => {
    const line = `[${new Date().toISOString()}] [${level}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
    try {
      fs.appendFileSync(logFile, line, 'utf8');
    } catch (_) {}
  };
  console.log = (...a) => append('INFO', a);
  console.warn = (...a) => append('WARN', a);
  console.error = (...a) => append('ERROR', a);
}

async function startCliServer() {
  const opts = parseCliArgs(process.argv.slice(2));
  setupOptionalLogFile(opts.logFile);

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[workbench] 正在安全关闭工作台服务...');
    if (typeof srvObj.server.closeAllConnections === 'function') {
      srvObj.server.closeAllConnections();
    }
    srvObj.server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };

  const srvObj = createWorkbenchServer({ onShutdown: shutdown });
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const startPort = opts.port;
  const maxAttempts = startPort === 0 ? 1 : 10;
  let boundPort = null;

  for (let offset = 0; offset < maxAttempts; offset += 1) {
    const candidatePort = startPort === 0 ? 0 : startPort + offset;
    try {
      boundPort = await tryListenPort(srvObj.server, candidatePort);
      break;
    } catch (err) {
      if (err && err.code === 'EADDRINUSE') {
        if (offset === 0 && candidatePort > 0) {
          const alreadyOurs = await probeExistingWorkbench(candidatePort);
          if (alreadyOurs) {
            const url = `http://127.0.0.1:${candidatePort}`;
            console.log(`[workbench] 检测到工作台已在运行 (${url})，直接为您打开页面。`);
            if (opts.openBrowser) {
              openBrowserUrl(url);
            }
            setTimeout(() => process.exit(0), 200);
            return;
          }
        }
        continue;
      }
      throw err;
    }
  }

  if (boundPort === null) {
    throw new Error(`端口 ${startPort}..${startPort + maxAttempts - 1} 均被占用，无法启动工作台`);
  }

  const url = `http://127.0.0.1:${boundPort}`;
  console.log('======================================================');
  console.log('  Chromium 扩展动态分析可视化工作台 (agent-tools/1.0)');
  console.log(`  访问地址: ${url}`);
  console.log('  停止方式: 点击网页右上角 [停止服务] 或按 Ctrl + C');
  console.log('======================================================');

  if (opts.openBrowser) {
    openBrowserUrl(url);
  }
}

if (require.main === module) {
  startCliServer().catch((err) => {
    console.error('[workbench] 启动失败:', err);
    process.exit(1);
  });
}

module.exports = {
  createWorkbenchServer,
  openBrowserUrl,
  probeExistingWorkbench
};
