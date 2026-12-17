@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 18 或更高版本。
  pause
  exit /b 1
)

if not exist "node_modules\playwright" (
  echo [提示] 尚未安装依赖，请先在本目录运行一次: npm install
  pause
  exit /b 1
)

echo 正在启动 Chromium 扩展动态分析工作台...
echo 浏览器会自动打开工作台页面；点击网页右上角“停止服务”或关闭本窗口即可停止。
echo.
node workbench\server.js --open %*
if errorlevel 1 (
  echo.
  echo [错误] 工作台启动失败，请查看上方报错信息。
  pause
)
