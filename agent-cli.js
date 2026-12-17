'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { SCHEMA_VERSION, TOOL_NAME, TOOL_VERSION, getCapabilities, runDynamic } = require('./src/agent-adapter');
const { formatIsoWithOffset, makeErrorObj } = require('./src/scenarios');

function printUsage() {
  console.error(`用法:
  node agent-cli.js capabilities [--out <capabilities.json>]
  node agent-cli.js run --request <request.json> --result <result.json> [--progress-file <progress.jsonl>] [--cancel-file <cancel.flag>] [--headless]

说明:
  - 全部运行日志输出到 stderr，最终结构化 JSON 仅写入 --result 指定文件（capabilities 无 --out 时输出到 stdout）。
  - 收到 SIGINT/SIGTERM 或发现 --cancel-file 存在时，会安全清理浏览器与临时目录并尽可能写出已采集结果后退出。`);
}

function parseCliArgs(argv) {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printUsage();
    process.exit(0);
  }
  const opts = {
    cmd,
    out: null,
    request: null,
    result: null,
    progressFile: null,
    cancelFile: null,
    headless: process.env.HEADLESS === '1'
  };

  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === '--out' && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else if (tok === '--request' && argv[i + 1]) {
      opts.request = path.resolve(argv[++i]);
    } else if (tok === '--result' && argv[i + 1]) {
      opts.result = path.resolve(argv[++i]);
    } else if (tok === '--progress-file' && argv[i + 1]) {
      opts.progressFile = path.resolve(argv[++i]);
    } else if (tok === '--cancel-file' && argv[i + 1]) {
      opts.cancelFile = path.resolve(argv[++i]);
    } else if (tok === '--headless') {
      opts.headless = true;
    } else if (tok === '--help' || tok === '-h') {
      printUsage();
      process.exit(0);
    } else {
      console.error(`[agent-cli] 未知参数: ${tok}`);
      printUsage();
      process.exit(2);
    }
  }
  return opts;
}

function writeJsonFile(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function makeCliErrorResult(requestObj, code, message) {
  const now = formatIsoWithOffset();
  return {
    schema_version: SCHEMA_VERSION,
    tool_name: TOOL_NAME,
    tool_version: TOOL_VERSION,
    request_id: (requestObj && requestObj.request_id) || 'invalid_request',
    run_id: `dynamic_run_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    sample_id: (requestObj && requestObj.sample_id) || 'unknown_sample',
    sample_sha256: (requestObj && requestObj.sample_sha256) || '',
    status: 'failed',
    summary: message,
    duration_ms: 0,
    data: {
      scenario_id: (requestObj && requestObj.scenario_id) || null,
      environment: null,
      started_at: now,
      ended_at: now,
      actions: [],
      stop_reason: 'invalid_request',
      cleanup_status: 'completed',
      verification: {
        checked: false,
        target: null,
        computed_sha256: null,
        matches_sample_sha256: null,
        note: '请求文件读取或解析失败'
      },
      findings: null
    },
    evidence: [],
    artifacts: [],
    coverage: {
      extension_loaded: false,
      observation_seconds: 0,
      observations: {}
    },
    limitations: [],
    errors: [
      makeErrorObj({
        code,
        message,
        operation: 'cli_parse_request',
        resource: null,
        scope: 'operation'
      })
    ]
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.cmd === 'capabilities') {
    const caps = getCapabilities();
    if (opts.out) {
      writeJsonFile(opts.out, caps);
      console.error(`[agent-cli] capabilities 已写入: ${opts.out}`);
    } else {
      process.stdout.write(`${JSON.stringify(caps, null, 2)}\n`);
    }
    return;
  }

  if (opts.cmd !== 'run') {
    console.error(`[agent-cli] 不支持的子命令: ${opts.cmd}（支持 capabilities | run）`);
    printUsage();
    process.exit(2);
  }

  if (!opts.request || !opts.result) {
    console.error('[agent-cli] run 命令必须提供 --request <file> 与 --result <file>');
    printUsage();
    process.exit(2);
  }

  let requestObj = null;
  try {
    const rawText = fs.readFileSync(opts.request, 'utf8').replace(/^\uFEFF/, '');
    requestObj = JSON.parse(rawText);
  } catch (err) {
    const errRes = makeCliErrorResult(
      null,
      err.code === 'ENOENT' ? 'SOURCE_UNREADABLE' : 'INVALID_ARGUMENTS',
      `无法读取或解析请求 JSON (${opts.request}): ${err.message}`
    );
    writeJsonFile(opts.result, errRes);
    console.error(`[agent-cli] 请求解析失败，已写出错误结果至: ${opts.result}`);
    process.exit(1);
  }

  let signalCancelled = false;
  const onSig = (sig) => {
    console.error(`[agent-cli] 收到终止信号 ${sig}，正在触发安全取消与清理...`);
    signalCancelled = true;
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  if (opts.progressFile) {
    fs.mkdirSync(path.dirname(opts.progressFile), { recursive: true });
    fs.writeFileSync(opts.progressFile, '', 'utf8');
  }

  const stderrLogger = {
    log: (...a) => console.error(...a),
    warn: (...a) => console.error(...a),
    error: (...a) => console.error(...a)
  };

  try {
    const result = await runDynamic(requestObj, {
      headless: opts.headless,
      cancelFile: opts.cancelFile,
      isCancelled: () => signalCancelled,
      logger: stderrLogger,
      onProgress: (ev) => {
        console.error(`[progress] ${ev.stage}: ${ev.message}`);
        if (opts.progressFile) {
          try {
            fs.appendFileSync(opts.progressFile, `${JSON.stringify(ev)}\n`, 'utf8');
          } catch (_) {}
        }
      }
    });

    writeJsonFile(opts.result, result);
    console.error(`[agent-cli] 结果 (status=${result.status}) 已写入: ${opts.result}`);
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
  }
}

main().catch((err) => {
  console.error('[agent-cli] 未捕获异常:', err);
  process.exit(1);
});
