@echo off
setlocal
cd /d "%~dp0"
echo 花园托管 2.0 启动中...
echo   本机访问: http://127.0.0.1:8088
echo   1.x 控制台: http://127.0.0.1:8088/legacy/
echo.
set HOST=127.0.0.1
set PORT=8088
set GARDEN_V2_SCHEDULER=1
node v2\server.js
endlocal
