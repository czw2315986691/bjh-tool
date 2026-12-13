@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PLAYWRIGHT_BROWSERS_PATH=%~dp0runtime\browsers"
set "TMP=%~dp0runtime\tmp"
set "TEMP=%~dp0runtime\tmp"
echo 正在启动百家号发布助手...
"%~dp0runtime\node\node.exe" src\ui-server.js
pause
