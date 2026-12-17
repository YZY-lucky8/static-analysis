# Chromium 扩展动态分析引擎（v0.3.0 · 含 `agent-tools/1.0` 对接层与可视化工作台）

基于 Playwright + 外部无侵入 CDP（Chrome DevTools Protocol）的 Chromium 扩展动态行为分析工具：不修改浏览器源码或待测扩展代码，支持 `.crx`（CRX2/CRX3）、`.zip` 与已解包目录输入，默认断网隔离（`block_external` + `allow_hosts` 白名单），完整覆盖安装期、网页加载（含 JSON 诱饵页）、表单交互、真实工具栏弹窗（`chrome.action.openPopup()`）及可选延时/重启观测。

- **给学姐的新版改动汇总**：[docs/给学姐的新版更新说明.md](./docs/%E7%BB%99%E5%AD%A6%E5%A7%90%E7%9A%84%E6%96%B0%E7%89%88%E6%9B%B4%E6%96%B0%E8%AF%B4%E6%98%8E.md)
- **工作台组员简明上手**：[docs/WORKBENCH_GUIDE_FOR_TEAM.md](./docs/WORKBENCH_GUIDE_FOR_TEAM.md)
- **`agent-tools/1.0` 接口规范与示例**：[docs/AGENT_TOOL_CONTRACT.md](./docs/AGENT_TOOL_CONTRACT.md)

---

## 一、环境准备（首次使用执行一次）

- **Node.js `>= 18`** + Chromium 运行环境（若调用 Python 入口需 Python `>= 3.10`，仅依赖标准库，无需额外 `pip install`）：

```bash
npm install
npx playwright install chromium
```

> 说明：Windows 或桌面环境下默认以有头模式（`headless: false`）配合独立临时 Profile 目录运行，以保证扩展 Service Worker 与真实工具栏弹窗（`chrome.action.openPopup`）正常激活；运行结束后会自动关闭浏览器并清理临时目录。

---

## 二、快速上手（三种使用方式）

### 方式 1：零命令行双击可视化工作台（推荐自测与调参）

- **Windows 无黑框启动**：直接双击根目录的 [启动工作台(无黑框).vbs](./%E5%90%AF%E5%8A%A8%E5%B7%A5%E4%BD%9C%E5%8F%B0(%E6%97%A0%E9%BB%91%E6%A1%86).vbs)（或带终端日志的 [启动工作台.bat](./%E5%90%AF%E5%8A%A8%E5%B7%A5%E4%BD%9C%E5%8F%B0.bat)），会自动弹开默认浏览器打开工作台。
- 支持拖拽上传 `.crx`/`.zip`、毫秒级 Manifest 预检与“一键应用建议”、5 套差异化预设模板、自定义预设保存、实时 SSE 进度与取消、历史复跑对比以及一键导出离线 HTML。用完点击网页右上角 **`停止服务`** 即可退出后台。
- （命令行等价启动：`npm run workbench`）

### 方式 2：Agent / 动静串联接口（`agent-tools/1.0`）

```python
import dynamic_tool

caps = dynamic_tool.get_capabilities()
res = dynamic_tool.run_dynamic(request_dict, on_progress=..., is_cancelled=...)
```

命令行模式（日志输出至 `stderr`，结果与日志分离）：

```bash
node agent-cli.js capabilities
node agent-cli.js run --request request.json --result result.json
```

也可运行 `npm run agent:samples` 在本机重新生成 [examples/agent-tools/](./examples/agent-tools/README.md) 中的 `success` / `partial` / `failed` 三组真实示例产物。

### 方式 3：原命令行与双基线回归断言

```bash
# 良性基准扩展回归（验证 0 误报诱饵外传）
node test.js

# 模拟恶意夹具回归（验证 5 项 Base64 诱饵外传、安装弹窗与 Alarms 检出）
npm run test:evil-sim

# 一键生成双样本带截图对比 HTML 报告
npm run report:visual

# 分析任意 .crx / .zip 或本地目录并阻断非本地外联
node cli.js --ext path/to/extension.crx --block-external --with-json-page --screenshots --out evidence/out.json --html evidence/out-report.html
```

---

## 三、目录结构

```text
ext-dynamic-analyzer-v0.3.0/
├── 启动工作台(无黑框).vbs          # Windows 一键静默启动工作台并打开浏览器
├── 启动工作台.bat                  # Windows 带日志窗启动工作台
├── dynamic_tool.py                 # agent-tools/1.0 Python 标准库包装入口
├── agent-cli.js                    # agent-tools/1.0 命令行入口
├── cli.js                          # 通用动态分析命令行入口
├── test.js                         # 基准扩展回归入口
├── package.json
├── src/
│   ├── agent-adapter.js            # agent-tools/1.0 能力声明、严格校验、产物/覆盖率封装
│   ├── crx-unpacker.js             # CRX2 / CRX3 / ZIP 安全解包（防 Zip-Slip / Zip-Bomb）
│   ├── manifest-parser.js          # manifest.json 与 _locales/__MSG_*__ 解析及 URL 匹配
│   ├── honeytoken-server.js        # 本地 HTTP 诱饵测试站（含 /test-data.json）与解码外传扫描
│   ├── cdp-observer.js             # CDP 全量请求/WS/DOM与样式注入/T07指纹/状态快照观测
│   ├── scenarios.js                # 场景编排、action.openPopup、操作轨迹、硬超时与安全取消
│   ├── report-builder.js           # Schema v2.0 结构化报告汇总
│   └── html-reporter.js            # 离线单文件 HTML（单样本及对比）生成
├── workbench/                      # 零新增依赖的可视化工作台（Node 原生 http + ES Modules）
│   ├── server.js
│   ├── task-manager.js             # 串行队列 + runs/<run_id>/ 标准目录落盘
│   ├── inspectors.js               # 可插拔 Manifest 预检规则与一键建议
│   ├── presets.js                  # 内置 5 套预设 + 自定义预设持久化
│   └── public/                     # 前端界面、JSON Schema 动态表单与括号中文词典
├── docs/
│   ├── 给学姐的新版更新说明.md     # 11.28 之后的全部增量功能与动静衔接说明
│   ├── AGENT_TOOL_CONTRACT.md      # agent-tools/1.0 参数、场景、观测与错误码文档
│   └── WORKBENCH_GUIDE_FOR_TEAM.md # 工作台组员简明说明
├── examples/agent-tools/           # 真实生成的 capabilities / success / partial / failed 示例
├── scripts/                        # 可视化报告与示例生成脚本
├── extension/                      # 自建良性基准 MV3 夹具（0 误报对照）
└── fixtures/evil-sim-extension/    # 自建模拟恶意 MV3 夹具
```

---

## 四、已知能力边界（如实声明）

1. 当前提供 **11 项支持**的动态观测；`runtime_message`（`chrome.runtime.sendMessage` 内部消息体）与 `storage_write`（逐次写入 Hook）暂未实现内部侵入式挂钩，能力查询明确声明 `supported: false`。
2. 以未打包目录/解包加载运行扩展，不触发商店原生更新（`reason="update"`）与 `chrome.runtime.onStartup`；可通过 `with_reload: true` 观测同 profile 重启后的恢复行为。
3. T07 指纹 Hook 对网页主世界完全同步捕获；对内容脚本隔离世界第 0 毫秒同步顶层调用可能因 CDP 注入时序漏捕。
4. 诱饵外传检测基于明文、URL 编码与 Base64 还原匹配，无法在网络层直接解开 AES/RSA 强加密载荷。
