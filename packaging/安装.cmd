@echo off
chcp 65001 >nul
setlocal
set "SRC=%~dp0"
set "DST=%LOCALAPPDATA%\BjhPublishTool"

echo.
echo   百家号发布助手 - 安装
echo   ========================
echo   安装位置：%DST%
echo.

if not exist "%DST%" mkdir "%DST%"

echo   正在复制文件（约 1.3 GB，需要 1~3 分钟）...
robocopy "%SRC%." "%DST%" /E /NFL /NDL /NJH /NJS /XF "安装.cmd" "说明.txt" >nul
if errorlevel 8 (
  echo   [失败] 复制出错，请确认磁盘空间足够。
  pause
  exit /b 1
)

echo   正在创建桌面快捷方式...
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$d = [Environment]::GetFolderPath('Desktop');" ^
  "$s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $d '百家号发布助手.lnk'));" ^
  "$s.TargetPath = Join-Path '%DST%' 'node_modules\electron\dist\百家号发布助手.exe';" ^
  "$s.Arguments = '\"' + '%DST%' + '\" --no-sandbox';" ^
  "$s.WorkingDirectory = '%DST%';" ^
  "$s.IconLocation = (Join-Path '%DST%' 'ui\icon.ico') + ',0';" ^
  "$s.Save()"

echo.
echo   安装完成！桌面已生成「百家号发布助手」。
echo.
echo   注意：
echo   1. 首次运行如果提示"Windows 已保护你的电脑"，点「更多信息」-「仍要运行」。
echo   2. 第一次要自己登录账号（扫码或短信），登录态会存在本机。
echo   3. 数据都保存在 %DST% 目录里，不写系统其它地方。
echo.
pause
