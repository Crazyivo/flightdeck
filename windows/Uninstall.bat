@echo off
setlocal
title FlightDeck for OpenCode - Uninstall
choice /M "Remove the seven plugins installed by FlightDeck for OpenCode"
if errorlevel 2 exit /b 0
if errorlevel 1 goto remove
exit /b 1
:remove
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File "%~dp0Plugins.ps1" Uninstall
set "result=%errorlevel%"
pause
exit /b %result%
