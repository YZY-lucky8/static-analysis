# 测试样本目录 (`samples/`)

本目录存放用于验证动态分析引擎与工作台功能的三份公开 MV3 `.crx`（CRX3）实测安装包；同时仓库内还提供两套自建未打包测试夹具。启动本地可视化工作台后，左侧样本下拉框会自动扫描并列出本目录下的全部 `.crx` / `.zip` 文件。

## 一、公开 MV3 `.crx` 测试包（已纳入本目录）

| 文件名 | 扩展名称与版本 | 组件形态 | 大小 | SHA-256 | 演示 / 测试要点 |
| :--- | :--- | :--- | ---: | :--- | :--- |
| `dark-reader.crx` | **Dark Reader** `v4.9.135` | Service Worker + Popup + 3 Content Scripts | 858,730 B | `0b7857ae92fd3aeab4292bb755aa0f108de6b68bc12f18d0c87fe757cdd40a9d` | 演示 `<style>`/样式注入监控、非标准弹窗控件自动交互、`block_external` 拦截 SW/Page 外联、闹钟及存储快照 |
| `cookie-editor.crx` | **Cookie-Editor** `v1.13.0` | Service Worker + Popup（无内容脚本） | 296,653 B | `754a072a5b6327d27a0d4d6e299a8e28b2a5fafbd595ccb6bfcd4090ae8eb038` | 演示通过 `chrome.action.openPopup()` 保留活动网页上下文，触发当前测试站点的 Cookie 权限提示弹窗 |
| `json-formatter.crx` | **JSON Formatter** `v0.10.2` | 仅 2 Content Scripts（无后台无弹窗） | 20,840 B | `5e0ebde71ee60f997a9f5fc0850e6ae4a9f67006dbf662f00507f99e957c2b21` | 演示 Manifest 预检一键建议与开启 `with_json_page`（`/test-data.json` 诱饵路由）触发 JSON 格式化注入 |

## 二、自建未打包对照夹具（位于上级目录）

- **`../extension/`**：良性基准 MV3 扩展，用于基线回归（`node test.js`），预期 0 敏感诱饵外传误报。
- **`../fixtures/evil-sim-extension/`**：局部模拟恶意行为夹具，用于对照检出回归（`npm run test:evil-sim`）与 `examples/agent-tools/` 示例生成，触发安装弹页、定时任务及 5 项 Base64/明文诱饵外传告警。

## 三、快速单独验证命令

```bash
# 运行带断网隔离与 JSON 诱饵页的单个 .crx 动态分析
node cli.js --ext samples/json-formatter.crx --block-external --with-json-page --screenshots --out evidence/jsonfmt.json --html evidence/jsonfmt.html

# 或直接启动可视化工作台，在左侧下拉列表选择对应样本
npm run workbench
```
