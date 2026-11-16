@echo off
rem Zod Doctor - collect diagnostics. Double-click this file.
rem Read only: it reports what it finds and changes nothing.
setlocal
title Zod Doctor - Collect diagnostics

set "ZOD_DOCTOR_VARIANT="
if exist "%~dp0variant.cmd" call "%~dp0variant.cmd"
if not exist "%~dp0zod_doctor_run.ps1" goto :broken
if "%ZOD_DOCTOR_VARIANT%"=="" goto :broken

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0zod_doctor_run.ps1" -Scenario diagnose
goto :close

:broken
echo This copy of Zod Doctor is incomplete: variant.cmd or zod_doctor_run.ps1 is missing.
echo Reinstall Zod to restore the diagnostics files.

:close
echo.
echo Press any key to close this window.
pause >nul
exit /b 0
