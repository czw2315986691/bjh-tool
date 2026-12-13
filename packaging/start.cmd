@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "%~dp0node_modules\electron\dist\BjhPublishTool.exe" (
  echo Program files not found. The archive may be incomplete.
  pause
  exit /b 1
)
start "" "%~dp0node_modules\electron\dist\BjhPublishTool.exe" "%~dp0" --no-sandbox
