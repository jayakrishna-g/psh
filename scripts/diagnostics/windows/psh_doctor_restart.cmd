@echo off
rem psh Doctor - restart psh until it can reach the network. Double-click this file.
rem Do not run this as administrator: an elevated psh is refused the network.
setlocal
title psh Doctor - Restart psh

set "PSH_DOCTOR_VARIANT="
if exist "%~dp0variant.cmd" call "%~dp0variant.cmd"
if not exist "%~dp0psh_doctor_run.ps1" goto :broken
if "%PSH_DOCTOR_VARIANT%"=="" goto :broken

echo This stops psh and its runtime, launches the app again, and waits for both
echo the runtime and the app to report whether they can reach the network. It
echo repeats that until they do, or gives up and says why.
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0psh_doctor_run.ps1" -Scenario restart
goto :close

:broken
echo This copy of psh Doctor is incomplete: variant.cmd or psh_doctor_run.ps1 is missing.
echo Reinstall psh to restore the diagnostics files.

:close
echo.
echo Press any key to close this window.
pause >nul
exit /b 0
