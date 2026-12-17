# Agent 组接入使用指南（`agent-tools/1.0` · `v0.3.0`）

> 契约标准：`agent-tools/1.0` ｜ 工具标识：`tool_name = "dynamic.analyze"` ｜ 运行模式：`sync`  
> 完整字段与错误码规范可对照 [AGENT_TOOL_CONTRACT.md](./AGENT_TOOL_CONTRACT.md)。

---

## 一、1 分钟快速理解接入方式

1. **Python 直接导入 `dynamic_tool.py`（推荐）**：函数签名严格按 `agent-tools/1.0` 第 1 节实现（`get_capabilities()` 与 `run_dynamic(...)`），**仅依赖 Python 3.10+ 标准库，不需要 `pip install` 任何第三方包**。
2. **命令行调 `agent-cli.js`**：所有运行日志与进度写向 `stderr`，最终结构化 JSON 严格写入 `--result <path>`，不会污染 `stdout`。
3. **支持输入**：`.crx`（CRX2 / CRX3）、`.zip`、已解包扩展目录；请求中的 `sample_path` 和 `output_dir` 必须为**绝对路径**。
4. **现成对照夹具**：仓库内 [examples/agent-tools/](../examples/agent-tools/README.md) 已包含真实生成的 `capabilities.json`、`success/`、`partial/`、`failed/` 三态样本；[samples/](../samples/README.md) 提供了 3 个真实 `.crx` 测试包。

---

## 二、环境部署与健康检查

> 运行要求：**Node.js >= 18**、**Python >= 3.10**、Playwright Chromium（`^1.63.0`）。

```bash
npm install
npx playwright install chromium
```

**检查运行环境是否就绪：**

```bash
# Python 方式（推荐）
python dynamic_tool.py capabilities

# Node CLI 方式
node agent-cli.js capabilities
```

当返回 JSON 中 `"available": true` 时，说明 Node.js 与 Playwright Chromium 可执行文件均已就绪；若为 `false`，可读取 `"unavailable_reason"` 排查缺失项。

---

## 三、方式 A：Python 直接接入（推荐给 Agent 主控）

### 1. 可直接运行的完整示例（含能力检查、进度回调与取消控制）

```python
import hashlib
import sys
import threading
from pathlib import Path

REPO_ROOT = Path("/path/to/static-analysis").resolve()
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

import dynamic_tool  # 纯 Python 标准库实现


def calc_file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


# Step 1：调度器初始化或每次启动前查询能力
caps = dynamic_tool.get_capabilities()
if not caps.get("available"):
    raise RuntimeError(f"动态引擎不可用: {caps.get('unavailable_reason')}")

# 动态筛选当前支持的观测项，避免传入 supported=false 项导致降级为 partial
supported_obs = [k for k, v in caps["observations"].items() if v.get("supported")]

# Step 2：构造请求（路径必须为绝对路径，output_dir 每次 run 建议使用独立目录）
sample_path = (REPO_ROOT / "samples" / "dark-reader.crx").resolve()
output_dir = (REPO_ROOT / "out" / "req_001").resolve()

# 若 sample_path 为 .crx / .zip，引擎会强制核验包文件真实 SHA-256；
# 若为已解包目录，请传入调用方持有的原始包 64 位十六进制 SHA-256（原样回传）。
sample_sha256 = calc_file_sha256(sample_path)

request = {
    "request_id": "req_agent_001",
    "sample_id": "sample_dark_reader",
    "sample_sha256": sample_sha256,
    "sample_path": str(sample_path),
    "output_dir": str(output_dir),
    "timeout_seconds": 90,          # 上限 300 秒
    "scenario_id": "default_suite", # 支持: default_suite / page_visit / popup_interact
    "scenario_args": {
        "network_mode": "block_external",
        "with_json_page": False,
        "screenshots": True,
    },
    "requested_observations": supported_obs,
}

# Step 3：同步执行，并通过回调接入 Agent 进度与取消控制
cancel_event = threading.Event()


def on_progress(ev: dict) -> None:
    # ev = {"request_id", "run_id", "timestamp", "stage", "message"}
    print(f"[{ev['stage']}] {ev['message']}", flush=True)


result = dynamic_tool.run_dynamic(
    request,
    on_progress=on_progress,
    is_cancelled=cancel_event.is_set,
)

print("status =", result["status"])
print("summary =", result["summary"])
```

### 2. 进度事件 `stage` 取值清单

- `unpacking`（仅 `.crx` / `.zip` 包输入触发）
- `reading_manifest`
- `preparing_environment`
- `loading_extension`
- `executing_scenario`
- `collecting_evidence`
- `cleaning_up`
- `completed`

---

## 四、方式 B：CLI 子进程接入

```bash
# 1. 导出能力声明
node agent-cli.js capabilities --out capabilities.json

# 2. 执行实验（日志写 stderr，结构化结果写 --result）
node agent-cli.js run \
  --request request.json \
  --result result.json \
  --progress-file progress.jsonl \
  --cancel-file cancel.flag
```

**CLI 取消控制（二选一）：**
- 向子进程发送 `SIGINT` 或 `SIGTERM`；
- 或创建 `--cancel-file` 指定的标记文件，运行器会安全停止浏览器、清理临时目录，并尽可能将截至取消前采集到的结果写入 `--result`。

> 注：`python dynamic_tool.py run --request request.json --result result.json` 也可在命令行运行（进度打印到 `stderr`）；如需代码中细粒度取消控制，请导入 `dynamic_tool.run_dynamic(..., is_cancelled=...)` 或使用 `node agent-cli.js` 的 `--cancel-file`。

---

## 五、三大场景与参数配置速查

引擎暴露 3 个严格 Schema 场景（**全部开启 `additionalProperties: false`，传入未声明键或非法类型会直接返回 `INVALID_ARGUMENTS`，绝不静默回退到其他场景**）。

### 5.1 场景列表

| `scenario_id` | 适用场景 | 专属可选参数 | 通用可选参数（三场景均支持） |
| :--- | :--- | :--- | :--- |
| **`default_suite`** | 首轮通用基线取证（`install -> page_load -> [json_page] -> interaction -> popup -> [reload]`） | `target_url` (`http/s`)<br>`with_json_page` (`bool`)<br>`with_reload` (`bool`) | `network_mode`: `"block_external"`（默认）\| `"observe_only"`<br>`allow_hosts`: 纯域名数组如 `["api.example.com"]`（不含协议或路径）<br>`extra_wait_seconds`: `0`~`30`（主流程后额外静默等待秒数）<br>`screenshots`: `bool`（默认 `true`） |
| **`page_visit`** | 配合静态线索访问特定 URL 或触发特定页面元素 | `url` (`http/s`)<br>`fill_inputs`: `{"#user": "val"}`<br>`click_selectors`: `[".btn", "#go"]`<br>`scroll`: `bool`（默认 `true`） | 同上 |
| **`popup_interact`** | 定向触发工具栏弹窗或 `options.html` 等扩展页表单 | `target_url` (`http/s`，前置活动网页上下文)<br>`page`: 扩展内相对路径如 `"options.html"`（禁止 `..`、盘符与前导 `/`）<br>`input_selector`, `test_value`, `submit_selector` | 同上 |

### 5.2 常用 Agent 决策组合

1. **常规首轮默认跑法**：
   `scenario_id = "default_suite"`，`scenario_args = {"network_mode": "block_external", "screenshots": true}`
2. **JSON / 数据解析类扩展**：
   `default_suite` + `with_json_page: true`（增加访问本地 `/test-data.json` 诱饵路由）
3. **配合静态线索定向打点**：
   - 定向网页表单/按钮 → `page_visit`（`url`、`fill_inputs`、`click_selectors`）
   - 定向 `options.html` 或弹窗表单 → `popup_interact`（`page`、`input_selector`、`test_value`、`submit_selector`；若显式选择器未找到，对应 `action` 会标记 `failed`，结果 `status` 为 `partial`）
4. **疑似延时或持久化行为**：
   `default_suite` + `extra_wait_seconds: 8` + `with_reload: true`（同 profile 重启观察一轮）
5. **外网后继载荷复核（谨慎启用）**：
   优先 `block_external` + `allow_hosts: ["目标域名"]` 白名单放行；确需全放行再改 `network_mode: "observe_only"`。

---

## 六、结果解析指南

返回外壳严格遵循 `agent-tools/1.0` 第 2.2 与第 5 节约定：

### 1. 执行状态 `result["status"]`

> 注意：`status == "success"` 只表示**实验按预期执行完毕**，不代表扩展安全。

| `status` | 含义 |
| :--- | :--- |
| `success` | 请求的支持观测项与动作均执行完毕 |
| `partial` | 拿到部分有效证据，但存在不支持观测项或显式交互动作失败 |
| `blocked` | 前置条件不满足（环境不可用、不支持的场景，或全部请求观测项均不支持） |
| `failed` | 参数校验未通过、`SAMPLE_NOT_FOUND`、`HASH_MISMATCH`、包格式损坏或扩展加载失败 |
| `timeout` / `cancelled` | 到达 `timeout_seconds` 或收到取消信号；若中断前已采到事件，仍会写出可用 `evidence` 与 `artifacts` |

### 2. 覆盖率 `result["coverage"]`

- `coverage["extension_loaded"]`：为 `true` 时扩展已成功载入。
- `coverage["observations"][key]` 使用 5 态：
  - `captured`：正常采集到事件（`event_count > 0`）
  - `no_events`：采集器正常工作，窗口内未观察到此类事件
  - `unsupported`：工具暂未实现该项采集能力
  - `not_attempted`：任务提前结束或加载失败，未执行到该采集阶段
  - `failed`：采集期间发生异常
- 目录输入时 `data["verification"]["checked"]` 为 `false`，`sample_sha256` 原样回传请求值。

### 3. 证据与原始产物追溯（`evidence[]` + `artifacts[]`）

- `result["artifacts"]` 索引了落盘至 `output_dir` 的文件（含 `artifact_id`、`kind`、`path`、`sha256`、`size_bytes`）：
  - `runtime_events.jsonl`（`kind="log"`，行索引 `event_0001` ...）
  - `network_log.jsonl`（`kind="network_log"`，行索引 `net_0001` ...）
  - `raw_report_v2.json`（`kind="other"`，兼容 Schema v2.0 全量报告）
  - `screenshots/*.png`（`kind="screenshot"`）
- 每条 `evidence[i]` 通过 `artifact_id` + `location.record_id` 精确对应原始日志行。
- 网络事件中 `data["outcome"]` 区分四态 **`attempted` / `blocked` / `failed` / `response_received`**；`correlation_id` 未实际关联时固定保留 `null`。

### 4. 聚合发现与操作轨迹（`data.findings` / `data.actions`）

- `data["findings"]` 提供敏感诱饵外传（`sensitiveDataExfiltrations`）、阻断外联（`blockedExternalRequests`）、DOM/样式注入（`domInjections`）、WebSocket（`webSockets`）、T07 指纹（`fingerprintCalls`）、主动开页（`unsolicitedTabs`）、定时任务（`alarmsRegistered`）等聚合视图（加载前失败时为 `null`）。
- `data["actions"]` 按顺序列出实际执行动作及成败状态。

### 5. 错误码 `result["errors"]`

包含 `code`、`message`、`operation`、`resource`、`scope`、`retryable`、`details`：
- 常见不可原样重试错：`INVALID_ARGUMENTS`、`UNSUPPORTED_OPERATION`、`UNSUPPORTED_FORMAT`、`SAMPLE_NOT_FOUND`、`HASH_MISMATCH`、`EXTENSION_LOAD_FAILED`、`ACTION_FAILED`、`ENVIRONMENT_UNAVAILABLE`
- 超时可增大 `timeout_seconds` 重试：`TIMEOUT`（`retryable: true`）

---

## 七、对接注意事项

1. **两项暂不支持的观测项**：`runtime_message` 与 `storage_write` 当前能力查询返回 `supported: false`（未在扩展内侵入 Hook 消息体和逐次写入）；建议由 `get_capabilities()` 动态读取 `supported == true` 的类别，避免基线请求被恒定标为 `partial`。
2. **Linux 无桌面环境**：工具默认有头启动 Chromium（`headless: false`）以保证真实弹窗与 Service Worker 行为完整；在无桌面 Linux 服务器请使用 `xvfb-run -a` 包裹运行。
3. **进程超时余量**：若在外部再套进程级超时，请留出至少 `timeout_seconds + 20` 秒（引擎超时后最多需要 `15s` 清理 Chromium 与临时 profile，`dynamic_tool.py` 已内置 `18.0s` 宽限）。
4. **并发与输出隔离**：每次调用会启动独立 Chromium 实例与临时用户目录，建议单机并发控制在 2～3 路以内，并为每次运行分配独立的 `output_dir`。
5. **现成单测夹具**：可通过 [examples/agent-tools/](../examples/agent-tools/README.md) 中的静态结果直接编写 Agent 解析与状态流单元测试，或执行 `npm run agent:samples` 在本机重生成。
