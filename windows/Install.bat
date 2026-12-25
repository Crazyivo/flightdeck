@echo off
setlocal
title FlightDeck for OpenCode - Install
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -File "%~dp0Plugins.ps1" Install
set "result=%errorlevel%"
if not "%result%"=="0" echo Installation failed. See README.txt for manual installation.
pause
exit /b %result%
