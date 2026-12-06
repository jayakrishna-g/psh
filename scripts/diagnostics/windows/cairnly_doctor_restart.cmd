@echo off
rem Cairnly Doctor - restart Cairnly until it can reach the network. Double-click this file.
rem Do not run this as administrator: an elevated Cairnly is refused the network.
setlocal
title Cairnly Doctor - Restart Cairnly

set "CAIRNLY_DOCTOR_VARIANT="
if exist "%~dp0variant.cmd" call "%~dp0variant.cmd"
if not exist "%~dp0cairnly_doctor_run.ps1" goto :broken
if "%CAIRNLY_DOCTOR_VARIANT%"=="" goto :broken

echo This stops Cairnly and its runtime, launches the app again, and waits for both
echo the runtime and the app to report whether they can reach the network. It
echo repeats that until they do, or gives up and says why.
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0cairnly_doctor_run.ps1" -Scenario restart
goto :close

:broken
echo This copy of Cairnly Doctor is incomplete: variant.cmd or cairnly_doctor_run.ps1 is missing.
echo Reinstall Cairnly to restore the diagnostics files.

:close
echo.
echo Press any key to close this window.
pause >nul
exit /b 0
