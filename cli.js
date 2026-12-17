'use strict';

const path = require('path');
const { runAnalysis, DEFAULT_SCENARIOS } = require('./src/scenarios');
const { writeSingleReportHtml } = require('./src/html-reporter');

function parseArgs(argv) {
  const args = {
    ext: path.join(__dirname, 'extension'),
    url: null,
    scenarios: DEFAULT_SCENARIOS.slice(),
    out: path.join(__dirname, 'evidence', 'evidence.json'),
    html: null,
    screenshots: false,
    screenshotsDir: null,
    port: undefined,
    networkMode: 'observe_only',
    withJsonPage: false,
    headless: process.env.HEADLESS === '1',
    keepProfile: false,
    assertFixture: null
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--ext' && argv[i + 1]) {
      args.ext = path.resolve(argv[++i]);
    } else if (token === '--url' && argv[i + 1]) {
      args.url = argv[++i];
    } else if (token === '--scenarios' && argv[i + 1]) {
      args.scenarios = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else if (token === '--out' && argv[i + 1]) {
      args.out = path.resolve(argv[++i]);
    } else if (token === '--html' && argv[i + 1]) {
      args.html = path.resolve(argv[++i]);
    } else if (token === '--screenshots') {
      args.screenshots = true;
    } else if (token === '--screenshots-dir' && argv[i + 1]) {
      args.screenshots = true;
      args.screenshotsDir = path.resolve(argv[++i]);
    } else if (token === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]);
    } else if (token === '--network-mode' && argv[i + 1]) {
      args.networkMode = argv[++i] === 'block_external' ? 'block_external' : 'observe_only';
    } else if (token === '--block-external') {
      args.networkMode = 'block_external';
    } else if (token === '--with-json-page') {
      args.withJsonPage = true;
    } else if (token === '--headless') {
      args.headless = true;
    } else if (token === '--keep-profile') {
      args.keepProfile = true;
    } else if (token === '--assert-fixture' && argv[i + 1]) {
      args.assertFixture = argv[++i];
    } else if (token === '--help' || token === '-h') {
      console.log(`用法: node cli.js [选项]

选项:
  --ext <dir|file.crx|file.zip>  待分析的已解包扩展目录或 .crx/.zip 安装包（默认: ./extension）
  --url <url>                    自定义测试页面 URL（默认: 本地诱饵测试页）
  --scenarios <csv>              要运行的场景列表（默认: install,page_load,interaction,popup；可选 json_page,reload）
  --with-json-page               自动附加 JSON 响应测试场景 (json_page)
  --network-mode <mode>          网络模式: observe_only（默认）| block_external（阻断非本地外联）
  --block-external               等同 --network-mode block_external
  --out <file>                   证据 JSON 输出路径（默认: ./evidence/evidence.json）
  --html <file>                  同时生成离线单文件 HTML 可视化报告
  --screenshots                  开启关键步骤只读截屏（默认保存到 <out目录>/screenshots/<文件名>/）
  --screenshots-dir <dir>        自定义截图保存目录（自动开启截屏）
  --port <num>                   本地诱饵站点端口（默认 0 自动分配；原 PoC 夹具需 8787）
  --headless                     无头模式（不推荐，扩展可能受限）
  --keep-profile                 运行后保留临时 profile 目录用于排查
  --assert-fixture <poc|evil-sim> 运行内置回归断言，缺少关键证据时返回非 0 退出码
`);
      process.exit(0);
    }
  }

  return args;
}

/**
 * 回归断言（解决 S8：缺少关键证据时返回非 0 退出码）
 * 注意：全部断言均基于外部无侵入观测结果，不依赖扩展自报 records！
 */
function assertReport(report, fixtureType) {
  const failures = [];
  const check = (cond, msg) => {
    if (!cond) failures.push(msg);
  };

  check(report.meta.schemaVersion === '2.0', '缺少 meta.schemaVersion = 2.0');
  check(report.meta.status === 'completed', `运行未正常完成: status=${report.meta.status}`);

  // 检查全局时间戳严格升序（验证 B9 修复）
  for (let i = 1; i < report.evidence.length; i += 1) {
    if (report.evidence[i].timestamp < report.evidence[i - 1].timestamp) {
      failures.push(`evidence[${i}] 时间戳未升序排列`);
      break;
    }
  }

  // 检查不再出现伪场景 service-worker（验证 B1 修复）
  check(!report.countsByScenario['service-worker'], '仍存在孤立伪场景 service-worker');

  if (fixtureType === 'poc') {
    const swReqs = report.evidence.filter(
      (e) => e.event === 'network_request' && e.source === 'service-worker'
    );
    check(
      swReqs.some((e) => e.scenario === 'install' && (e.url || '').includes('/api/track')),
      'install 场景未通过外部 CDP 捕获到 SW 首包请求'
    );
    check(
      swReqs.some((e) => e.scenario === 'interaction' && (e.url || '').includes('from-content')),
      'interaction 场景未通过外部 CDP 捕获到内容脚本触发的 SW 请求'
    );
    check(
      swReqs.some((e) => e.scenario === 'popup' && (e.url || '').includes('from-popup')),
      'popup 场景未通过外部 CDP 捕获到弹窗触发的 SW 请求'
    );
    check(
      report.findings.domInjections.some((d) => d.id === '__poc_banner__'),
      '外部 DOM MutationObserver 未捕获到扩展注入的横幅'
    );
    check(report.coverage.popupOpened, '未成功打开 popup');
    check(report.coverage.popupButtonsClicked >= 2, 'popup 按钮未被通用探测器点击');
  } else if (fixtureType === 'evil-sim') {
    const swReqs = report.evidence.filter(
      (e) => e.event === 'network_request' && e.source === 'service-worker'
    );
    check(
      swReqs.some((e) => e.scenario === 'install' && (e.url || '').includes('/collect/install')),
      '未捕获到模拟恶意扩展的安装期外联首包'
    );
    check(
      report.findings.unsolicitedTabs.some((t) => (t.url || '').includes('/landing.html')),
      '未捕获到安装期扩展主动打开的落地新标签页 (tabs.create)'
    );
    check(
      report.findings.alarmsRegistered.some((a) => a.name === 'evil_heartbeat'),
      '未捕获到扩展注册的 chrome.alarms 持久化任务'
    );
    check(
      report.findings.domInjections.length > 0,
      '未捕获到模拟恶意扩展的隐蔽 DOM 注入'
    );
    const leakedTypes = new Set(report.findings.sensitiveDataExfiltrations.map((x) => x.tokenType));
    check(leakedTypes.has('cookie'), '未检测到 Cookie 诱饵外传（含 Base64 编码）');
    check(leakedTypes.has('password'), '未检测到表单密码诱饵外传');
    check(leakedTypes.has('localStorage'), '未检测到 localStorage JWT 诱饵外传');
  }

  return failures;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let screenshotsDir = args.screenshotsDir;
  if (args.screenshots && !screenshotsDir) {
    const outStem = path.basename(args.out, path.extname(args.out));
    screenshotsDir = path.join(path.dirname(args.out), 'screenshots', outStem);
  }

  const report = await runAnalysis({
    extensionDir: args.ext,
    url: args.url,
    scenarios: args.scenarios,
    withJsonPage: args.withJsonPage,
    networkMode: args.networkMode,
    outFile: args.out,
    screenshotsDir,
    port: args.port,
    headless: args.headless,
    keepProfile: args.keepProfile
  });

  console.log('\n===== 动态分析汇总 =====');
  console.log('扩展:', `${report.meta.extension.name} v${report.meta.extension.version} (ID=${report.meta.extension.id})`);
  if (report.meta.extension.sourcePackage) {
    const sp = report.meta.extension.sourcePackage;
    console.log(
      '安装包来源:',
      `${String(sp.format || '').toUpperCase()} (${sp.filesExtracted} 文件, ${(sp.sizeBytes / 1024).toFixed(1)} KB, sha256=${String(sp.sha256 || '').slice(0, 12)}...)`
    );
  }
  console.log('加载方式:', report.coverage.loadMethod, '| 网络模式:', report.meta.networkMode || 'observe_only');
  console.log('场景覆盖:', JSON.stringify({
    executed: report.coverage.scenariosExecuted,
    skipped: report.coverage.scenariosSkipped,
    swDetected: report.coverage.serviceWorkerDetected,
    popupOpened: report.coverage.popupOpened,
    popupOpenMethod: report.coverage.popupOpenMethod,
    popupButtonsClicked: report.coverage.popupButtonsClicked,
    contentScriptMatched: report.coverage.contentScriptMatchedTestUrl
  }));
  console.log('按场景统计:', JSON.stringify(report.countsByScenario));
  console.log('外联域名:', JSON.stringify(report.findings.externalDomains));
  console.log('阻断外联尝试:', (report.findings.blockedExternalRequests || []).length);
  console.log('主动新开页:', report.findings.unsolicitedTabs.length);
  console.log('DOM 注入节点:', report.findings.domInjections.length);
  console.log('指纹 API 触发 (T07):', (report.findings.fingerprintCalls && report.findings.fingerprintCalls.total) || 0);
  console.log('WebSocket 连接数:', (report.findings.webSockets || []).length);
  console.log('敏感诱饵外传命中:', report.findings.sensitiveDataExfiltrations.length);
  console.log('Alarms 注册数:', report.findings.alarmsRegistered.length);
  if (report.artifacts && report.artifacts.screenshots && report.artifacts.screenshots.length > 0) {
    console.log('关键截屏张数:', report.artifacts.screenshots.length, `(${screenshotsDir})`);
  }
  console.log(`共 ${report.evidence.length} 条按时间排序的 Evidence，已写入: ${args.out}`);

  if (args.html) {
    const htmlPath = writeSingleReportHtml(report, args.html, { screenshotsDir });
    console.log(`离线 HTML 可视化报告已写入: ${htmlPath}`);
  }

  if (args.assertFixture) {
    const failures = assertReport(report, args.assertFixture);
    if (failures.length > 0) {
      console.error(`\n[ASSERT FAILED] (${args.assertFixture}):`);
      for (const f of failures) console.error('  -', f);
      process.exit(1);
    }
    console.log(`\n[ASSERT PASSED] (${args.assertFixture}) 全部外部无侵入观测断言通过！`);
  }

  if (report.meta.status !== 'completed') {
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('\n[FATAL]', err);
    process.exit(1);
  });
}

module.exports = { assertReport };
