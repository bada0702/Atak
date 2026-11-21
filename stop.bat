@echo off
setlocal EnableDelayedExpansion
title ATHENA Mobile - STOP
chcp 65001 >nul

cd /d "%~dp0"

echo ======================================================
echo    ATHENA Mobile 종료
echo ======================================================

echo [1/2] 모바일 게이트웨이 창 닫는 중...
taskkill /FI "WINDOWTITLE eq ATHENA_MOBILE_GATEWAY*" /T /F >nul 2>&1

echo [2/2] 5101 포트 프로세스 정리 중...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr /r /c:":5101 .*LISTENING"') do (
    taskkill /PID %%a /F >nul 2>&1
)

echo.
echo ======================================================
echo    ATHENA Mobile 게이트웨이가 정상 종료되었습니다.
echo ======================================================
echo.
%SystemRoot%\System32\ping.exe -n 3 127.0.0.1 >nul
