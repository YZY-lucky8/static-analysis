'use strict';

/**
 * 生成符合 agent-tools/1.0 第 8 节交付清单的真实示例产物：
 *   - examples/agent-tools/capabilities.json
 *   - examples/agent-tools/success/{request.json, result.json, artifacts/...}
 *   - examples/agent-tools/partial/{request.json, result.json, artifacts/...}
 *   - examples/agent-tools/failed/{request.json, result.json}
 *   - examples/agent-tools/README.md
 *
 * 注：示例使用仓库内置演示夹具 fixtures/evil-sim-extension 生成，非真实第三方商店恶意样本。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { getCapabilities, runDynamic } = require('../src/agent-adapter');

const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_BASE = path.join(ROOT_DIR, 'examples', 'agent-tools');
const EVIL_FIXTURE_DIR = path.join(ROOT_DIR, 'fixtures', 'evil-sim-extension');

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), 'utf8');
}

function deterministicFixtureSha(fixtureName) {
  // 对目录型夹具，第 2.1 节约定由调用方传入原始样本包 SHA-256（此处生成固定的演示 SHA-256 以便重复生成）
  return crypto.createHash('sha256').update(`demo-fixture:${fixtureName}`).digest('hex');
}

async function main() {
  fs.rmSync(OUT_BASE, { recursive: true, force: true });
  fs.mkdirSync(OUT_BASE, { recursive: true });

  console.log('>>> [1/4] 导出 get_capabilities() 示例...');
  const caps = getCapabilities();
  writeJson(path.join(OUT_BASE, 'capabilities.json'), caps);

  console.log('>>> [2/4] 执行真实动态实验生成 success 示例 (evil-sim-extension)...');
  const successDir = path.join(OUT_BASE, 'success');
  const successArtifactsDir = path.join(successDir, 'artifacts');
  const successReq = {
    request_id: 'req_demo_dynamic_success_001',
    sample_id: 'demo_evil_sim_unpacked',
    sample_sha256: deterministicFixtureSha('evil-sim-extension'),
    sample_path: EVIL_FIXTURE_DIR,
    output_dir: successArtifactsDir,
    timeout_seconds: 90,
    scenario_id: 'default_suite',
    scenario_args: {
      network_mode: 'block_external',
      with_json_page: false,
      screenshots: true
    },
    requested_observations: [
      'network',
      'dom_injection',
      'unsolicited_tab',
      'honeytoken_exfil',
      'storage_snapshot',
      'alarms',
      'console'
    ]
  };
  writeJson(path.join(successDir, 'request.json'), successReq);
  const successRes = await runDynamic(successReq, {
    headless: process.env.HEADLESS === '1',
    onProgress: (ev) => console.log(`  [success progress] ${ev.stage}: ${ev.message}`)
  });
  writeJson(path.join(successDir, 'result.json'), successRes);
  if (successRes.status !== 'success') {
    throw new Error(`Expected success status, got ${successRes.status}: ${successRes.summary}`);
  }

  console.log('>>> [3/4] 执行真实动态实验生成 partial 示例（含不受支持观测 runtime_message）...');
  const partialDir = path.join(OUT_BASE, 'partial');
  const partialArtifactsDir = path.join(partialDir, 'artifacts');
  const partialReq = {
    request_id: 'req_demo_dynamic_partial_001',
    sample_id: 'demo_evil_sim_unpacked',
    sample_sha256: deterministicFixtureSha('evil-sim-extension'),
    sample_path: EVIL_FIXTURE_DIR,
    output_dir: partialArtifactsDir,
    timeout_seconds: 90,
    scenario_id: 'default_suite',
    scenario_args: {
      network_mode: 'block_external',
      screenshots: true
    },
    requested_observations: [
      'network',
      'honeytoken_exfil',
      'dom_injection',
      'runtime_message'
    ]
  };
  writeJson(path.join(partialDir, 'request.json'), partialReq);
  const partialRes = await runDynamic(partialReq, {
    headless: process.env.HEADLESS === '1',
    onProgress: (ev) => console.log(`  [partial progress] ${ev.stage}: ${ev.message}`)
  });
  writeJson(path.join(partialDir, 'result.json'), partialRes);
  if (partialRes.status !== 'partial') {
    throw new Error(`Expected partial status, got ${partialRes.status}: ${partialRes.summary}`);
  }

  console.log('>>> [4/4] 执行真实错误校验生成 failed 示例 (SAMPLE_NOT_FOUND)...');
  const failedDir = path.join(OUT_BASE, 'failed');
  const failedReq = {
    request_id: 'req_demo_dynamic_failed_001',
    sample_id: 'demo_missing_sample',
    sample_sha256: '0'.repeat(64),
    sample_path: path.join(ROOT_DIR, 'fixtures', 'does-not-exist-sample.crx'),
    output_dir: path.join(failedDir, 'artifacts'),
    timeout_seconds: 60,
    scenario_id: 'default_suite',
    scenario_args: {
      network_mode: 'block_external'
    },
    requested_observations: ['network', 'honeytoken_exfil']
  };
  writeJson(path.join(failedDir, 'request.json'), failedReq);
  const failedRes = await runDynamic(failedReq);
  writeJson(path.join(failedDir, 'result.json'), failedRes);
  if (failedRes.status !== 'failed') {
    throw new Error(`Expected failed status, got ${failedRes.status}: ${failedRes.summary}`);
  }

  const readme = `# \`agent-tools/1.0\` 动态检测工具真实演示产物

> **演示说明**：本目录下的 \`success/\` 与 \`partial/\` 结果均由仓库内置演示夹具 [fixtures/evil-sim-extension](../../fixtures/evil-sim-extension) 在真实 Chromium + CDP 下运行生成，\`failed/\` 由真实缺失路径校验生成（均非虚构或手工拼装的示例；其中夹具目录调用的 \`sample_sha256\` 为演示用固定标识，已在 \`data.verification\` 中明确说明目录输入未做包哈希校验）。

## 文件索引

- [capabilities.json](./capabilities.json)：\`get_capabilities()\` 真实返回。
- [success/](./success/)：
  - [request.json](./success/request.json)
  - [result.json](./success/result.json)（\`status="success"\`，含 \`actions[]\`、\`evidence[]\`、\`artifacts[]\`、\`coverage\`）
  - \`artifacts/\`：\`runtime_events.jsonl\`、\`network_log.jsonl\`、\`raw_report_v2.json\` 与 \`screenshots/*.png\`
- [partial/](./partial/)：
  - [request.json](./partial/request.json)（同时请求已实现的 \`network\`/\`honeytoken_exfil\` 与未实现的 \`runtime_message\`）
  - [result.json](./partial/result.json)（\`status="partial"\`，\`coverage.observations.runtime_message.status="unsupported"\`）
- [failed/](./failed/)：
  - [request.json](./failed/request.json)（指向不存在的 \`sample_path\`）
  - [result.json](./failed/result.json)（\`status="failed"\`，\`errors[0].code="SAMPLE_NOT_FOUND"\`）

## 重新生成

在仓库根目录执行：

\`\`\`bash
npm run agent:samples
\`\`\`
`;
  fs.writeFileSync(path.join(OUT_BASE, 'README.md'), readme, 'utf8');
  console.log(`\n[OK] 全部交付示例已生成至: ${OUT_BASE}`);
}

main().catch((err) => {
  console.error('\n[FATAL]', err);
  process.exit(1);
});
