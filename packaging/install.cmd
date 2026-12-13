@echo off
chcp 65001 >nul
setlocal
set "SRC=%~dp0"
set "DST=%LOCALAPPDATA%\BjhPublishTool"

echo.
echo   Baidu Baijiahao Publisher - Install
echo   ==================================
echo   Install to: %DST%
echo.

if not exist "%DST%" mkdir "%DST%"

echo   Copying files (about 1.1 GB, 1-3 minutes)...
robocopy "%SRC%." "%DST%" /E /NFL /NDL /NJH /NJS /XF "install.cmd" "README.txt" >nul
if errorlevel 8 (
  echo   [ERROR] Copy failed. Check disk space.
  pause
  exit /b 1
)

echo   Creating desktop shortcut...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$d=[Environment]::GetFolderPath('Desktop');" ^
  "$s=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $d '百家号发布助手.lnk'));" ^
  "$s.TargetPath=Join-Path '%DST%' 'node_modules\electron\dist\BjhPublishTool.exe';" ^
  "$s.Arguments='\"'+'%DST%'+'\" --no-sandbox';" ^
  "$s.WorkingDirectory='%DST%';" ^
  "$s.IconLocation=(Join-Path '%DST%' 'ui\icon.ico')+',0';" ^
  "$s.Save()"

echo.
echo   Done. Shortcut created on desktop.
echo.
echo   Notes:
echo   1. If Windows shows "Windows protected your PC", click More info - Run anyway.
echo   2. Log in to your Baijiahao account on first run (QR or SMS).
echo   3. All data stays inside %DST%.
echo.
pause
