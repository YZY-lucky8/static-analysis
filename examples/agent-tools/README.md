# `agent-tools/1.0` 动态检测工具真实演示产物

> **演示说明**：本目录下的 `success/` 与 `partial/` 结果均由仓库内置演示夹具 [fixtures/evil-sim-extension](../../fixtures/evil-sim-extension) 在真实 Chromium + CDP 下运行生成，`failed/` 由真实缺失路径校验生成（均非虚构或手工拼装的示例；其中夹具目录调用的 `sample_sha256` 为演示用固定标识，已在 `data.verification` 中明确说明目录输入未做包哈希校验）。

## 文件索引

- [capabilities.json](./capabilities.json)：`get_capabilities()` 真实返回。
- [success/](./success/)：
  - [request.json](./success/request.json)
  - [result.json](./success/result.json)（`status="success"`，含 `actions[]`、`evidence[]`、`artifacts[]`、`coverage`）
  - `artifacts/`：`runtime_events.jsonl`、`network_log.jsonl`、`raw_report_v2.json` 与 `screenshots/*.png`
- [partial/](./partial/)：
  - [request.json](./partial/request.json)（同时请求已实现的 `network`/`honeytoken_exfil` 与未实现的 `runtime_message`）
  - [result.json](./partial/result.json)（`status="partial"`，`coverage.observations.runtime_message.status="unsupported"`）
- [failed/](./failed/)：
  - [request.json](./failed/request.json)（指向不存在的 `sample_path`）
  - [result.json](./failed/result.json)（`status="failed"`，`errors[0].code="SAMPLE_NOT_FOUND"`）

## 重新生成

在仓库根目录执行：

```bash
npm run agent:samples
```
