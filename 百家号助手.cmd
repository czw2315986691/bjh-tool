@echo off
cd /d "%~dp0"
set "PLAYWRIGHT_BROWSERS_PATH=%~dp0runtime\browsers"
set "TMP=%~dp0runtime\tmp"
set "TEMP=%~dp0runtime\tmp"
if not exist "%~dp0runtime\electron-userdata" mkdir "%~dp0runtime\electron-userdata"
start "" "%~dp0node_modules\electron\dist\百家号发布助手.exe" "%~dp0" --no-sandbox --user-data-dir="%~dp0runtime\electron-userdata"
