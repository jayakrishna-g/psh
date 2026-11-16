@echo off
rem Zod Doctor - restart Zod until it can reach the network. Double-click this file.
rem Do not run this as administrator: an elevated Zod is refused the network.
setlocal
title Zod Doctor - Restart Zod

set "ZOD_DOCTOR_VARIANT="
if exist "%~dp0variant.cmd" call "%~dp0variant.cmd"
if not exist "%~dp0zod_doctor_run.ps1" goto :broken
if "%ZOD_DOCTOR_VARIANT%"=="" goto :broken

echo This stops Zod and its runtime, launches the app again, and waits for both
echo the runtime and the app to report whether they can reach the network. It
echo repeats that until they do, or gives up and says why.
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0zod_doctor_run.ps1" -Scenario restart
goto :close

:broken
echo This copy of Zod Doctor is incomplete: variant.cmd or zod_doctor_run.ps1 is missing.
echo Reinstall Zod to restore the diagnostics files.

:close
echo.
echo Press any key to close this window.
pause >nul
exit /b 0
