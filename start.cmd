@echo off
chcp 65001 >nul
rem One-click launcher: Hub + Bridge. All logic lives in scripts\launcher.ps1
rem Usage:
rem   start.cmd            start Hub and Bridge, then open the browser
rem   start.cmd status     show current state
rem   start.cmd stop       stop processes started by this launcher
rem   start.cmd restart    stop then start
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launcher.ps1" %*
if errorlevel 1 pause
endlocal
