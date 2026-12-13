@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "%~dp0node_modules\electron\dist\百家号发布助手.exe" (
  echo 没找到程序文件，可能没解压完整。
  pause
  exit /b 1
)
start "" "%~dp0node_modules\electron\dist\百家号发布助手.exe" "%~dp0" --no-sandbox
