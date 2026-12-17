# Chromium 扩展动态分析引擎 (`dynamic.analyze` · v0.3.0)

基于 Playwright 与外部无侵入 CDP（Chrome DevTools Protocol）的 Chromium 扩展自动化动态行为观测引擎，面向安全分析人员与多智能体协同平台提供标准 `agent-tools/1.0` 接口及零依赖本地可视化工作台。

无需修改浏览器源码或向待测扩展插桩，支持直接输入 `.crx`（CRX2/CRX3）、`.zip` 及已解包目录，默认开启断网隔离策略（`block_external` + `allow_hosts` 域名白名单），覆盖安装期、网页加载（含 JSON 数据诱饵路由）、交互表单、真实工具栏弹窗（`chrome.action.openPopup()`）以及可选延时与重启持久化观测。

- **Agent 接入教程**：[docs/AGENT_TEAM_QUICKSTART.md](./docs/AGENT_TEAM_QUICKSTART.md)
- **`agent-tools/1.0` 接口契约**：[docs/AGENT_TOOL_CONTRACT.md](./docs/AGENT_TOOL_CONTRACT.md)
- **可视化工作台说明**：[docs/WORKBENCH_GUIDE_FOR_TEAM.md](./docs/WORKBENCH_GUIDE_FOR_TEAM.md)
- **测试扩展样本说明**：[samples/README.md](./samples/README.md)

---

## 一、核心能力

- **三端联动外部监听**：通过独立临时 Profile 与 `Extensions.loadUnpacked`（必要时回退 `--load-extension`）加载扩展，利用 `Target.setAutoAttach` 同步挂载 Service Worker、网页与弹窗会话，记录 HTTP(S) 请求/响应、WebSocket 帧、Console 与未捕获运行时异常。
- **可控本地诱饵与外传还原**：内置 HTTP 测试站（含登录页、敏感凭证与 `application/json` 路由 `/test-data.json`），在网络层扫描 Cookie、JWT、页面敏感文本与表单账密的明文、URL 编码及 Base64 外传载荷。
- **样式注入与浏览器指纹监控**：监控 `<script>`、`<iframe>`、`<style>`、`<link rel="stylesheet">` 与 `<html data-*>` 篡改，记录页内指标快照，并 Hook Canvas / WebGL / Audio 指纹 API 调用。
- **真实工具栏弹窗上下文**：优先切回活动测试网页并通过 `chrome.action.openPopup()` + CDP 目标挂载打开真实工具栏弹窗，兼容常见自定义开关与 Tab 控件选择器。
- **标准化契约与可视化工作台**：
  - Python 标准库入口（[dynamic_tool.py](./dynamic_tool.py)）与 Node CLI 入口（[agent-cli.js](./agent-cli.js)）严格遵循 `agent-tools/1.0`，支持实时进度、硬超时与取消安全停机。
  - 本地可视化工作台（`workbench/`）零新增第三方依赖，提供免浏览器启动的 Manifest 预检建议、预设策略模板、JSON Schema 动态参数微调、历史记录复跑与离线 HTML 导出。

---

## 二、环境安装

- **Node.js**：`>= 18`（项目仅依赖 `playwright@^1.63.0`）
- **Python**（可选，仅调用 Python 包装接口时需要）：`>= 3.10`（纯标准库实现，零 `pip` 依赖）

```bash
npm install
npx playwright install chromium
```

> 运行说明：为保证 Service Worker 与 `chrome.action.openPopup()` 等真实扩展行为稳定触发，引擎默认以有头模式（`headless: false`）在独立临时目录启动浏览器并在结束后自动清理；在无图形界面的 Linux 环境下建议使用 `xvfb-run -a` 运行。

---

## 三、快速使用

### 方式 1：本地可视化工作台（交互式调试与逐个验证）

- **Windows**：直接双击根目录的 [启动工作台(无黑框).vbs](./%E5%90%AF%E5%8A%A8%E5%B7%A5%E4%BD%9C%E5%8F%B0(%E6%97%A0%E9%BB%91%E6%A1%86).vbs)（或带终端日志的 [启动工作台.bat](./%E5%90%AF%E5%8A%A8%E5%B7%A5%E4%BD%9C%E5%8F%B0.bat)），将自动打开 `http://127.0.0.1:3888`；关闭时直接点击网页右上角 **`停止服务`** 即可。
- **跨平台命令行**：

```bash
npm run workbench
```

工作台启动后会自动扫描 [samples/](./samples/README.md) 与内置测试夹具，支持拖拽上传 `.crx`/`.zip`、Manifest 预检“一键应用建议”、切换 5 套预设或保存自定义预设，以及导出单文件离线 HTML 报告。

### 方式 2：`agent-tools/1.0` 程序化与命令行接入

**Python（`agent-tools/1.0` 第 1 节标准签名）：**

```python
import dynamic_tool

caps = dynamic_tool.get_capabilities()
res = dynamic_tool.run_dynamic(request_dict, on_progress=..., is_cancelled=...)
```

**Node CLI（运行日志输出到 `stderr`，结果 JSON 单独写入 `--result`）：**

```bash
node agent-cli.js capabilities
node agent-cli.js run --request examples/agent-tools/success/request.json --result out/result.json
```

具体参数规范、场景 Schema（`default_suite` / `page_visit` / `popup_interact`）与解析说明见 [docs/AGENT_TEAM_QUICKSTART.md](./docs/AGENT_TEAM_QUICKSTART.md)；可通过 `npm run agent:samples` 重新生成 [examples/agent-tools/](./examples/agent-tools/README.md) 示例产物。

### 方式 3：基线回归与单包命令行分析

```bash
# 良性基准扩展回归（验证 0 误报诱饵外传）
node test.js

# 模拟恶意夹具回归（验证 5 项诱饵编码外传、安装弹页与 Alarms 检出）
npm run test:evil-sim

# 生成双样本带截图对比 HTML 报告
npm run report:visual

# 分析 samples/ 中的单个 .crx（开启断网阻断与 JSON 诱饵页）
node cli.js --ext samples/json-formatter.crx --block-external --with-json-page --screenshots --out evidence/jsonfmt.json --html evidence/jsonfmt.html
```

---

## 四、仓库结构

```text
.
├── 启动工作台(无黑框).vbs          # Windows 静默启动工作台并自动打开浏览器
├── 启动工作台.bat                  # Windows 带控制台日志启动工作台
├── dynamic_tool.py                 # agent-tools/1.0 Python 标准库包装入口
├── agent-cli.js                    # agent-tools/1.0 CLI 入口
├── cli.js                          # 通用动态分析命令行入口
├── test.js                         # 良性基准扩展回归脚本
├── package.json
├── src/
│   ├── agent-adapter.js            # agent-tools/1.0 能力查询、严格校验与产物/覆盖率封装
│   ├── crx-unpacker.js             # CRX2 / CRX3 / ZIP 安全解包（防 Zip-Slip / Zip-Bomb）
│   ├── manifest-parser.js          # manifest.json 与 _locales 多语言字段解析
│   ├── honeytoken-server.js        # 本地 HTTP 诱饵站（含 /test-data.json）与外传扫描
│   ├── cdp-observer.js             # CDP 网络、WebSocket、DOM/样式、T07 指纹与快照采集
│   ├── scenarios.js                # 场景编排、openPopup、操作轨迹、硬超时与安全取消
│   ├── report-builder.js           # Schema v2.0 结构化报告生成
│   └── html-reporter.js            # 离线单文件 HTML 报告（单样本及对比）
├── workbench/                      # 零新增依赖本地可视化工作台（Node http/SSE + ES Modules）
│   ├── server.js
│   ├── task-manager.js             # 串行队列与 runs/<run_id>/ 产物持久化
│   ├── inspectors.js               # 可插拔 Manifest 预检规则与一键建议
│   ├── presets.js                  # 内置 5 套差异化预设 + 自定义预设存储
│   └── public/                     # 前端页面、JSON Schema 表单与简洁中文术语备注
├── samples/                        # 公开 MV3 .crx 实测扩展包（Dark Reader / Cookie-Editor / JSON Formatter）
├── examples/agent-tools/           # agent-tools/1.0 真实示例产物（capabilities / success / partial / failed）
├── extension/                      # 自建良性基准 MV3 测试夹具
├── fixtures/evil-sim-extension/    # 自建局部模拟恶意 MV3 测试夹具
├── scripts/                        # 可视化与示例产物生成脚本
└── docs/
    ├── AGENT_TEAM_QUICKSTART.md    # Agent 组快速接入指南
    ├── AGENT_TOOL_CONTRACT.md      # agent-tools/1.0 对接规范文档
    └── WORKBENCH_GUIDE_FOR_TEAM.md # 工作台简明操作说明
```

---

## 五、已知限制与能力边界

1. **观测项边界**：当前支持 `network`、`websocket`、`dom_injection`、`unsolicited_tab`、`honeytoken_exfil`、`storage_snapshot`、`alarms`、`fingerprint_api`、`page_metrics`、`console`、`runtime_error` 共 **11 项**；`runtime_message`（`chrome.runtime.sendMessage` 内部消息体 Hook）与 `storage_write`（逐次写入 Hook）暂未实现侵入式挂钩，能力接口如实声明 `supported: false`。
2. **加载机制限制**：包解压后以未打包形式加载，不触发 `chrome.runtime.onInstalled(reason="update")` 与原生重启 `chrome.runtime.onStartup`；可通过 `with_reload: true` 观测同 Profile 重启后行为。
3. **T07 指纹与加密外传边界**：指纹 Hook 可完整捕获网页主世界调用及扩展隔离世界异步/交互调用，但隔离世界注入第 0 毫秒的同步顶层调用可能早于 CDP Hook；网络层诱饵检测支持明文、URL 编码与 Base64 还原，不解密 AES/RSA 强加密载荷。
4. **外网断网策略**：默认 `block_external` 会阻断非本地回环及非白名单外网请求（记为 `blocked`），需要放行特定接口或观察第二阶段下载行为时，可通过 `allow_hosts` 或 `observe_only` 显式放行。
