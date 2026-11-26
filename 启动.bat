@echo off
chcp 65001 >nul
title 彩票分析工作台
cd /d "%~dp0"

set LOTTERY_HOST=0.0.0.0
set PYTHONIOENCODING=utf-8

echo ============================================
echo   正在启动彩票分析工作台
echo ============================================
echo.

python server.py

echo.
echo 服务已停止。按任意键关闭窗口。
pause >nul
