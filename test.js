'use strict';

/**
 * 默认回归入口：使用新版外部无侵入 CDP 动态分析引擎对基准夹具 `./extension` 执行验证
 * - 完全不读取扩展自己写入 chrome.storage.local 的 records，验证纯外部观测能力
 * - 输出 Schema v2.0 结构化证据至 evidence/evidence.json
 * - 执行内置回归断言，缺少关键事件时返回非 0 退出码
 *
 * 分析任意其他扩展请直接使用:
 *   node cli.js --ext <扩展目录> [--url <目标URL>] [--scenarios install,page_load,interaction,popup] [--out <输出路径>]
 */

const path = require('path');
const { runAnalysis } = require('./src/scenarios');
const { assertReport } = require('./cli');

async function main() {
  const outFile = path.join(__dirname, 'evidence', 'evidence.json');
  const report = await runAnalysis({
    extensionDir: path.join(__dirname, 'extension'),
    port: 8787,
    outFile,
    headless: process.env.HEADLESS === '1'
  });

  console.log('\n===== Evidence 统计 (Schema v2.0) =====');
  console.log(JSON.stringify(report.countsByScenario, null, 2));
  console.log(`共 ${report.evidence.length} 条按时间排序的 Evidence，已写入: ${outFile}`);

  const failures = assertReport(report, 'poc');
  if (failures.length > 0) {
    console.error('\n[ASSERT FAILED] (poc):');
    for (const f of failures) console.error('  -', f);
    process.exit(1);
  }
  console.log('\n[ASSERT PASSED] (poc) 全部外部无侵入观测断言通过！');
}

main().catch((err) => {
  console.error('\n[FATAL]', err);
  process.exit(1);
});
