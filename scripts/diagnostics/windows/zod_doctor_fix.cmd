@echo off
rem Zod Doctor - diagnose and repair. Double-click this file.
rem Nothing is changed without a yes: every fix describes itself and waits.
setlocal
title Zod Doctor - Diagnose and fix

set "ZOD_DOCTOR_VARIANT="
if exist "%~dp0variant.cmd" call "%~dp0variant.cmd"
if not exist "%~dp0zod_doctor_run.ps1" goto :broken
if "%ZOD_DOCTOR_VARIANT%"=="" goto :broken

echo This run reports what it finds and then asks before each repair.
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0zod_doctor_run.ps1" -Scenario fix
goto :close

:broken
echo This copy of Zod Doctor is incomplete: variant.cmd or zod_doctor_run.ps1 is missing.
echo Reinstall Zod to restore the diagnostics files.

:close
echo.
echo Press any key to close this window.
pause >nul
exit /b 0
