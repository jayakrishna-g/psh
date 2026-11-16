@echo off
rem Zod Doctor - stop Zod. Double-click this file.
rem Stops this variant's processes and exits; does not relaunch.
setlocal
title Zod Doctor - Stop Zod

set "ZOD_DOCTOR_VARIANT="
if exist "%~dp0variant.cmd" call "%~dp0variant.cmd"
if not exist "%~dp0zod_doctor_run.ps1" goto :broken
if "%ZOD_DOCTOR_VARIANT%"=="" goto :broken

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0zod_doctor_run.ps1" -Scenario stop
goto :close

:broken
echo This copy of Zod Doctor is incomplete: variant.cmd or zod_doctor_run.ps1 is missing.
echo Reinstall Zod to restore the diagnostics files.

:close
echo.
echo Press any key to close this window.
pause >nul
exit /b 0
