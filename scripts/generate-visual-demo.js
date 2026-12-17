'use strict';

/**
 * 方案 A 一键可视化验收报告生成脚本：
 * 1. 对良性基准夹具 (extension/) 与模拟恶意夹具 (fixtures/evil-sim-extension/) 分别执行无侵入动态分析并采集只读截图；
 * 2. 运行内置断言确保两条链路均通过真实观测验证；
 * 3. 生成 3 份离线单文件 HTML 报告（均可直接用浏览器双击打开，零外部依赖）：
 *    - evidence/poc-report.html        （良性基准扩展详细时间轴与截图）
 *    - evidence/evil-sim-report.html   （模拟恶意扩展详细时间轴、Base64 还原与截图）
 *    - evidence/compare-report.html    （双样本并排对照报告，适合组会展示）
 */

const fs = require('fs');
const path = require('path');
const { runAnalysis } = require('../src/scenarios');
const { assertReport } = require('../cli');
const { writeSingleReportHtml, writeCompareReportHtml } = require('../src/html-reporter');

async function main() {
  const rootDir = path.resolve(__dirname, '..');
  const evidenceDir = path.join(rootDir, 'evidence');
  const pocShotsDir = path.join(evidenceDir, 'screenshots', 'poc');
  const evilShotsDir = path.join(evidenceDir, 'screenshots', 'evil-sim');

  // 清理旧截图避免残余历史图片混入
  fs.rmSync(pocShotsDir, { recursive: true, force: true });
  fs.rmSync(evilShotsDir, { recursive: true, force: true });

  console.log('>>> [1/3] 正在运行良性基准夹具 (extension/) 并采集截图...');
  const pocJsonPath = path.join(evidenceDir, 'evidence.json');
  const pocReport = await runAnalysis({
    extensionDir: path.join(rootDir, 'extension'),
    port: 8787,
    outFile: pocJsonPath,
    screenshotsDir: pocShotsDir,
    headless: process.env.HEADLESS === '1'
  });
  const pocFailures = assertReport(pocReport, 'poc');
  if (pocFailures.length > 0) {
    console.error('[ASSERT FAILED] (poc):', pocFailures);
    process.exit(1);
  }
  const pocHtmlPath = writeSingleReportHtml(pocReport, path.join(evidenceDir, 'poc-report.html'), {
    screenshotsDir: pocShotsDir
  });
  console.log(`[OK] 良性夹具断言通过 (${pocReport.evidence.length} 条证据, ${pocReport.artifacts.screenshots.length} 张截图) -> ${pocHtmlPath}`);

  console.log('\n>>> [2/3] 正在运行模拟恶意夹具 (fixtures/evil-sim-extension/) 并采集截图...');
  const evilJsonPath = path.join(evidenceDir, 'evil-sim-evidence.json');
  const evilReport = await runAnalysis({
    extensionDir: path.join(rootDir, 'fixtures', 'evil-sim-extension'),
    port: 8787,
    outFile: evilJsonPath,
    screenshotsDir: evilShotsDir,
    headless: process.env.HEADLESS === '1'
  });
  const evilFailures = assertReport(evilReport, 'evil-sim');
  if (evilFailures.length > 0) {
    console.error('[ASSERT FAILED] (evil-sim):', evilFailures);
    process.exit(1);
  }
  const evilHtmlPath = writeSingleReportHtml(evilReport, path.join(evidenceDir, 'evil-sim-report.html'), {
    screenshotsDir: evilShotsDir
  });
  console.log(`[OK] 模拟恶意夹具断言通过 (${evilReport.evidence.length} 条证据, ${evilReport.findings.sensitiveDataExfiltrations.length} 项诱饵命中, ${evilReport.artifacts.screenshots.length} 张截图) -> ${evilHtmlPath}`);

  console.log('\n>>> [3/3] 正在生成双样本并排对照 HTML 报告...');
  const compareHtmlPath = writeCompareReportHtml(
    pocReport,
    evilReport,
    path.join(evidenceDir, 'compare-report.html'),
    {
      leftScreenshotsDir: pocShotsDir,
      rightScreenshotsDir: evilShotsDir,
      leftReportHref: 'poc-report.html',
      rightReportHref: 'evil-sim-report.html'
    }
  );
  console.log(`[OK] 双样本并排对照报告已生成 -> ${compareHtmlPath}`);
}

main().catch((err) => {
  console.error('\n[FATAL]', err);
  process.exit(1);
});
