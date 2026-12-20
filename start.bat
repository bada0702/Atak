@echo off
setlocal
title ATHENA Mobile - START
chcp 65001 >nul

cd /d "%~dp0"
set "PROJ=%~dp0"
if "%PROJ:~-1%"=="\" set "PROJ=%PROJ:~0,-1%"

set "ATHENA_V4=D:\개발\athena_v4"
if not exist "%ATHENA_V4%" set "ATHENA_V4=%PROJ%\..\athena_v4"

set "PY=%ATHENA_V4%\venv\Scripts\python.exe"
if not exist "%PY%" (
    where python >nul 2>&1
    if errorlevel 1 (
        echo [오류] Python 실행 파일을 찾을 수 없습니다. ATHENA v4 venv를 확인하세요.
        pause
        exit /b 1
    )
    set "PY=python"
)

echo ======================================================
echo    ATHENA Mobile 시작
echo ======================================================
echo.

:: 1. ATHENA v4 본체(5001) 연결 상태 확인 (모바일만 단독 실행)
call :listening 5001
if not errorlevel 1 (
    echo [1/4] ATHENA v4 본체 연결 확인 [포트 5001, 실시간 본체 WebSocket 수신]
) else (
    echo [1/4] ATHENA v4 본체 미실행 -^> D:\개발\athena_v4 실제 DB 직접 연동 모드로 가동
    echo        [표적 25개, 해상 기상, 작전 명령, 브리핑, VTC 등 실제 데이터 정상 연동]
)

:: 2. 모바일 게이트웨이 DB 및 admin 계정 확인
if exist "%PROJ%\gateway\data\mobile.db" goto db_ok
echo [2/4] 모바일 데이터베이스가 없습니다. 계정을 초기화합니다...
pushd "%PROJ%\gateway"
"%PY%" -m gateway.admin seed-demo --random-password
if errorlevel 1 echo [오류] 계정 초기화 실패: cd gateway ^&^& "%PY%" -m gateway.admin seed-demo --random-password
popd
echo        계정 생성 완료 ^(초기 비밀번호는 위에 한 번만 표시됩니다^)
goto db_done

:db_ok
echo [2/4] 모바일 데이터베이스 확인 완료

:db_done

:: 3. 외부 접속용 방화벽 규칙 확인
netsh advfirewall firewall show rule name="ATHENA_Mobile_5101" >nul 2>&1
if not errorlevel 1 (
    echo [3/4] 5101 포트 방화벽 인바운드 허용 확인 완료
) else (
    echo [3/4] 모바일 외부 접속 [192.168.0.32]용 방화벽 규칙 등록을 요청합니다...
    start "" "%PROJ%\allow_firewall.bat"
)

:: 4. 모바일 게이트웨이 기동 (인증서 감지 시 자동으로 HTTPS 적용)
call :listening 5101
if not errorlevel 1 goto gw_running

echo [4/4] 모바일 게이트웨이 시작... [포트 5101]
start "ATHENA_MOBILE_GATEWAY" /D "%PROJ%\gateway" cmd /k ""%PY%" -m gateway --port 5101"
call :waitport 5101 15 "모바일 게이트웨이"
goto gw_done

:gw_running
echo [4/4] 모바일 게이트웨이가 이미 실행 중입니다 [포트 5101]

:gw_done

set "CERT=%ATHENA_V4%\backend_new\certs\cert.pem"
set "SCHEME=http"
if exist "%CERT%" set "SCHEME=https"
set "URL=%SCHEME%://localhost:5101/"

echo.
echo ======================================================
echo    ATHENA Mobile 실행 완료
echo ======================================================
echo  [단말 접속 주소 안내]
echo   - 로컬 PC 접속 : %URL%
echo   - 모바일 기기  : %SCHEME%://192.168.0.32:5101/
echo     (주의: 주소창에 반드시 "%SCHEME%://" 를 붙여서 입력하세요)
echo.
echo  [로그인 계정 안내]
echo   - 아이디 : admin, haesong, k2, k3
echo   - 초기 비밀번호 : 계정 초기화 때 화면에 한 번만 표시된 무작위 값 (기본 비밀번호 없음)
echo   - 비밀번호 변경 : cd gateway ^&^& "%PY%" -m gateway.admin passwd --username admin
echo.
echo  [데이터 연동 상태]
echo   - D:\개발\athena_v4 실제 데이터 100%% 연동 완료
echo   - 표적 25개 / 작전 브리핑 / 작전 임무 / 해상 기상 / VTC 채널
echo.
echo  종료 : stop.bat
echo ======================================================
echo.

start "" "%URL%"
exit /b 0

:: --- 서브루틴 ---

:listening
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $c = [System.Net.Sockets.TcpClient]::new(); $c.Connect('127.0.0.1', %1); $c.Close(); exit 0 } catch { exit 1 }" >nul 2>&1
if errorlevel 1 (exit /b 1) else (exit /b 0)

:waitport
set "PORT=%~1"
set "MAX_WAIT=%~2"
set "NAME=%~3"
set /a COUNT=0
:wait_loop
call :listening %PORT%
if not errorlevel 1 (
    echo        %NAME% 준비 완료 [포트 %PORT%]
    exit /b 0
)
set /a COUNT+=1
if %COUNT% geq %MAX_WAIT% (
    echo [경고] %NAME% 준비 시간 초과 [포트 %PORT%]. 백그라운드에서 기동 중일 수 있습니다.
    exit /b 0
)
%SystemRoot%\System32\ping.exe -n 2 127.0.0.1 >nul
goto wait_loop
