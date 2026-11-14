@echo off
title ATHENA Mobile - Firewall Allow Port 5101
net session >nul 2>&1
if not errorlevel 1 goto admin

powershell -NoProfile -Command "Start-Process cmd.exe -ArgumentList '/c \"\"%~f0\"\"' -Verb RunAs"
exit /b

:admin
echo ======================================================
echo    ATHENA Mobile - Firewall Port 5101 Inbound Allow
echo ======================================================
netsh advfirewall firewall delete rule name="ATHENA_Mobile_5101" >nul 2>&1
netsh advfirewall firewall add rule name="ATHENA_Mobile_5101" dir=in action=allow protocol=TCP localport=5101 >nul 2>&1

if not errorlevel 1 (
    echo.
    echo [SUCCESS] Firewall rule registered successfully!
    echo           Mobile can now connect to:
    echo           https://192.168.0.32:5101/
) else (
    echo.
    echo [ERROR] Failed to add firewall rule.
)
echo.
echo Press any key to close this window...
pause >nul
