@echo off
chcp 65001 >nul
rem Stop Hub / Bridge started by start.cmd
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launcher.ps1" stop
echo.
pause
endlocal
