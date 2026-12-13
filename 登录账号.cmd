@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PLAYWRIGHT_BROWSERS_PATH=%~dp0runtime\browsers"
set "TMP=%~dp0runtime\tmp"
set "TEMP=%~dp0runtime\tmp"
echo.
set /p ACC=请输入账号名（中英文/数字，如：主号）: 
echo.
echo 将打开浏览器窗口，请在其中扫码或短信登录。
"%~dp0runtime\node\node.exe" src\index.js login --account "%ACC%"
echo.
pause
