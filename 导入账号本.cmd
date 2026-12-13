@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PLAYWRIGHT_BROWSERS_PATH=%~dp0runtime\browsers"
set "TMP=%~dp0runtime\tmp"
set "TEMP=%~dp0runtime\tmp"
echo.
echo 账号本格式（每行一个，用四个减号分隔）：
echo   13800000000----密码
echo   13900000000----密码
echo.
set /p FILE=账号本文件路径（可直接把文件拖进来）: 
set "FILE=%FILE:"=%"
echo.
"%~dp0runtime\node\node.exe" src\index.js vault import --file "%FILE%"
echo.
echo 导入完成后请把明文账号本删掉。
pause
