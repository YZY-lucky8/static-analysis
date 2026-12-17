# 动态检测工具组 Agent 对接说明（`agent-tools/1.0`）

- 协议版本：`agent-tools/1.0`
- 工具标识：`tool_name = "dynamic.analyze"`，`tool_version = "0.3.0"`
- 执行模式：`sync`（同步阻塞 + 真实进度回调 / 超时硬终止 / 取消信号安全停机）
- 核心能力：基于外部无侵入 Playwright + Chromium CDP 对 Chromium 扩展（`.crx` CRX2/CRX3、`.zip` 或已解包目录）执行隔离沙箱运行与行为取证，**不读取扩展自写存储**、**不硬编码特定样本元素 ID**。

---

## 1. 环境依赖与启动方式

### 1.1 安装依赖

- **Node.js**：`>= 18`（当前开发验证环境：`v24.18.0`）
- **Python**：`>= 3.10`（仅使用 Python 标准库，`pip` 零额外依赖；当前验证：`3.12.9`）
- **浏览器引擎**：Playwright Chromium（`^1.63.0`）

```bash
cd dynamic-poc
npm install
npx playwright install chromium
```

### 1.2 快速健康检查

```bash
# 查看能力声明（Node CLI）
node agent-cli.js capabilities

# 查看能力声明（Python 包装入口）
python dynamic_tool.py capabilities

# 启动本地可视化分析工作台（含样本预检、预设策略、实时进度与历史回看）
npm run workbench
# 默认访问: http://127.0.0.1:3888
```

---

## 2. 调用方式（Python 与 CLI 双入口）

### 2.1 Python 调用（推荐给 Agent 主控直接 `import`）

[dynamic_tool.py](../dynamic_tool.py) 直接实现规范第 1 节签名：

```python
import hashlib
from pathlib import Path
import dynamic_tool

# 1. 查询能力与环境可用性
caps = dynamic_tool.get_capabilities()
assert caps["available"], caps["unavailable_reason"]

# 2. 准备请求（包文件传入真实 SHA-256；目录输入传入调用方持有的原包 SHA-256）
crx_path = Path("E:/shared/samples/demo.crx").resolve()
sample_sha256 = hashlib.sha256(crx_path.read_bytes()).hexdigest()

request = {
    "request_id": "req_dynamic_001",
    "sample_id": "sample_demo",
    "sample_sha256": sample_sha256,
    "sample_path": str(crx_path),
    "output_dir": str(Path("E:/shared/results/dynamic_run_001").resolve()),
    "timeout_seconds": 90,
    "scenario_id": "default_suite",
    "scenario_args": {
        "network_mode": "block_external",
        "with_json_page": False,
        "screenshots": True,
    },
    "requested_observations": [
        "network",
        "dom_injection",
        "honeytoken_exfil",
        "unsolicited_tab",
        "storage_snapshot",
        "alarms",
        "console",
    ],
}

# 3. 执行带进度与取消检查的同步实验
cancel_flag = False
result = dynamic_tool.run_dynamic(
    request,
    on_progress=lambda ev: print(f"[{ev['stage']}] {ev['message']}"),
    is_cancelled=lambda: cancel_flag,
)
print(result["status"], result["summary"])
```

### 2.2 命令行调用（日志与结果严格分离）

```bash
# 全部运行日志写向 stderr，纯结构化 JSON 写入 --result 文件
node agent-cli.js run ^
  --request examples/agent-tools/success/request.json ^
  --result out/result.json ^
  --progress-file out/progress.jsonl ^
  --cancel-file out/cancel.flag
```

向进程发送 `SIGINT`/`SIGTERM` 或创建 `--cancel-file` 指定文件，均会触发安全停机、关闭 Chromium、清理临时 profile/解包目录并尽可能写出截至取消前已采集的 `evidence` 与 `artifacts`。

---

## 3. 能力边界：支持输入、场景、观测与真实限制

### 3.1 输入格式

- `input_formats`：`["crx", "zip", "directory"]`
  - `.crx`（CRX2 / CRX3）与 `.zip`：内建 Zip-Slip 路径穿越防护、10,000 文件数上限与 200 MiB 解压字节上限；会自动核对包文件实际 SHA-256 与 `request.sample_sha256` 是否一致并写入 `data.verification`（不一致报 `HASH_MISMATCH`）。
  - `directory`：不计算目录哈希，在 `data.verification` 标记 `checked=false` 并原样回传请求里的 `sample_sha256`。

### 3.2 内置场景（`scenarios`）与 `scenario_args` Schema

| `scenario_id` | 用途 | 可选 `scenario_args`（均禁止未声明字段 `additionalProperties: false`） |
| --- | --- | --- |
| `default_suite` | 执行 `install -> page_load -> [json_page] -> interaction -> popup -> [reload]` 全套行为观测 | `target_url` (http/s), `with_json_page` (bool), `with_reload` (bool), `extra_wait_seconds` (0~30), `network_mode` (`"block_external"` \| `"observe_only"`), `allow_hosts` (`string[]`), `screenshots` (bool) |
| `page_visit` | 访问指定网页或诱饵页，并按选择器列表填充/点击/滚动 | `url` (http/s), `fill_inputs` (`{selector: text}`), `click_selectors` (`string[]`), `scroll` (bool), `extra_wait_seconds` (0~30), `network_mode`, `allow_hosts` (`string[]`), `screenshots` |
| `popup_interact` | 激活标签页上下文后打开真实弹窗（优先 `chrome.action.openPopup`）或指定扩展内页面并交互 | `target_url` (http/s), `page` (扩展内相对路径), `input_selector`, `test_value`, `submit_selector`, `extra_wait_seconds` (0~30), `network_mode`, `allow_hosts` (`string[]`), `screenshots` |

**严格校验约定**：传入不存在的 `scenario_id` 或非法 `scenario_args` 字段/类型时，直接返回 `UNSUPPORTED_OPERATION` / `INVALID_ARGUMENTS`，**绝不静默回退到其他场景**。

### 3.3 观测类别（`observations`）真实能力声明

| 观测名称 | `supported` | 说明与诚实限制 |
| --- | --- | --- |
| `network` | `true` | 全量 SW/Page/Popup 请求与响应；默认 `block_external` 阻断非本地外联并标记 `outcome="blocked"`；SW 请求无 CDP `initiator` (`null`) |
| `websocket` | `true` | 页面与 direct-url 弹窗内 WebSocket 握手与消息帧（上限 4096 字符）；暂未单独挂载 SW 内 WebSocket |
| `dom_injection` | `true` | 非扩展网页 `<script>`/`<iframe>` 注入、悬浮层、样式节点（`<style>`/`<link>`）与 `<html data-*>` 变更（单页上限 200 条） |
| `unsolicited_tab` | `true` | 捕获扩展通过 `tabs.create` 主动新开的落地标签页 |
| `honeytoken_exfil` | `true` | 检测诱饵邮箱/密码/Cookie/JWT/JSON 凭证经由 URL/POST/Headers/WebSocket 外传（支持 URL/Base64 还原；不解 AES/RSA 强加密） |
| `storage_snapshot` | `true` | 安装后与运行结束节点对 `chrome.storage.local` 的只读快照（键值超 512 字符截断）；仅在存在活动 Service Worker 时可采集 |
| `alarms` | `true` | 安装后与运行结束节点对 `chrome.alarms.getAll()` 的只读快照；需存在活动 Service Worker |
| `fingerprint_api` | `true` | Canvas / WebGL / Audio 指纹 API Hook（主世界全量同步覆盖；隔离世界第 0 毫秒同步顶层调用可能早于 CDP Hook 而漏捕） |
| `page_metrics` | `true` | 页面 DOM 节点数、`style` 标签数、资源加载数与 `localStorage` 键快照 |
| `console` | `true` | SW / Page / Popup 控制台日志 |
| `runtime_error` | `true` | 页面与弹窗运行时未捕获异常 |
| `runtime_message` | `false` | 外部无侵入观测尚未 Hook `chrome.runtime.sendMessage` 内部消息体；请求此项会降级为 `partial` 或 `blocked` |
| `storage_write` | `false` | 仅提供 `storage_snapshot` 只读键快照，未逐次 Hook `storage.*.set` 调用 |

### 3.4 上限参数（`limits`）

- `max_crx_files`: `10000 files`
- `max_unpacked_bytes`: `209715200 bytes (200 MiB)`
- `max_post_data_chars` / `max_response_body_chars`: `8192 chars`
- `max_ws_payload_chars`: `4096 chars`
- `max_dom_mutations_per_page`: `200 events`
- `max_fingerprint_events_per_page`: `100 events`
- `max_popup_auto_clicks`: `5 clicks`
- `max_timeout_seconds`: `300 seconds`
- `cleanup_timeout_seconds`: `15 seconds`

---

## 4. 产物落盘与证据追溯机制

每次有效运行均会在 `request.output_dir` 下写入可持久读取的原始文件，并在顶层 `artifacts[]` 中提供完整路径、字节数与 `sha256`：

1. `runtime_events.jsonl`（`kind: "log"`）：按时间升序排列的全量运行时原始记录，每行含唯一 `record_id`（`event_0001` ...）。
2. `network_log.jsonl`（`kind: "network_log"`）：全部 HTTP(S) 与 WebSocket 通信记录（含 `request_id`、`outcome: "attempted" | "blocked" | "failed" | "response_received"`、`headers`、`post_data`、`response_status`、`response_body`、`correlation_id: null` 及 `truncations`），每行含唯一 `record_id`（`net_0001` ...）。
3. `raw_report_v2.json`（`kind: "other"`）：底层引擎原始 Schema v2.0 报告备份（兼容可视化与深度复查）。
4. `screenshots/*.png`（`kind: "screenshot"`）：关键阶段只读截屏。

顶层 `evidence[]` 的每一项都会通过 `artifact_id` + `location.record_id` 精确回指上述日志文件中的某一行，未采集到的字段严格保留 `null` 而不填补空字符串或伪造 `correlation_id`。

---

## 5. 进度阶段、硬超时与取消机制

- **进度事件字段**：`{ request_id, run_id, timestamp, stage, message }`
- **可能出现的 `stage`**：`unpacking` -> `reading_manifest` -> `preparing_environment` -> `loading_extension` -> `executing_scenario` -> `collecting_evidence` -> `cleaning_up` -> `completed`
- **硬超时**：超过 `request.timeout_seconds` 后内部定时器立即中止等待、关闭 Browser/CDP 会话，并在 `finally` 内完成临时目录清理（`cleanup_status`）与截至超时前已采集证据落盘，返回 `status = "timeout"` 与 `errors[].code = "TIMEOUT"`。
- **取消**：Python `is_cancelled()` 轮询为 `True`（或创建 CLI `--cancel-file` / 发送 `SIGTERM`）时触发安全停机，返回 `status = "cancelled"` 与 `errors[].code = "CANCELLED"`。

---

## 6. 错误码规范

| 错误码 | 触发场景 |
| --- | --- |
| `INVALID_ARGUMENTS` | 缺少/非法必填字段、相对路径、`timeout_seconds <= 0`、`scenario_args` 非法键或类型错误 |
| `UNSUPPORTED_OPERATION` | 请求了未声明的 `scenario_id` 或全部请求的观测项均不受支持 |
| `UNSUPPORTED_FORMAT` | 非 `.crx`/`.zip`/目录输入，或魔数/ZIP 结构损坏、疑似 Zip-Slip / Zip-Bomb |
| `SAMPLE_NOT_FOUND` | `sample_path` 不存在 |
| `HASH_MISMATCH` | 包文件实际 SHA-256 与请求 `sample_sha256` 不符 |
| `SOURCE_UNREADABLE` | CLI 请求文件无法读取或不可解析 |
| `ENVIRONMENT_UNAVAILABLE` | 缺少 Node.js 或 Playwright Chromium 浏览器可执行文件 |
| `EXTENSION_LOAD_FAILED` | `manifest.json` 缺失/语法错误，或浏览器加载扩展失败 |
| `ACTION_FAILED` | 显式请求的页面/弹窗选择器未找到、弹窗页面不存在或交互失败 |
| `CAPTURE_FAILED` | 截图采集失败 |
| `TIMEOUT` | 达到 `timeout_seconds` 上限终止 |
| `CANCELLED` | 收到 `is_cancelled` / 取消信号终止 |
| `INTERNAL_ERROR` | 未预期运行异常或子进程异常退出 |

---

## 7. 第 8 节交付演示样本

真实运行产物与对应 `request.json` 见 [examples/agent-tools/](../examples/agent-tools/README.md)：
- 成功态：[sample success result](../examples/agent-tools/success/result.json)
- 部分完成态（含不受支持的 `runtime_message`）：[sample partial result](../examples/agent-tools/partial/result.json)
- 失败态（`SAMPLE_NOT_FOUND`）：[sample failed result](../examples/agent-tools/failed/result.json)
