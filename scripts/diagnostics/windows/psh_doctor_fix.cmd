@echo off
rem psh Doctor - diagnose and repair. Double-click this file.
rem Nothing is changed without a yes: every fix describes itself and waits.
setlocal
title psh Doctor - Diagnose and fix

set "PSH_DOCTOR_VARIANT="
if exist "%~dp0variant.cmd" call "%~dp0variant.cmd"
if not exist "%~dp0psh_doctor_run.ps1" goto :broken
if "%PSH_DOCTOR_VARIANT%"=="" goto :broken

echo This run reports what it finds and then asks before each repair.
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0psh_doctor_run.ps1" -Scenario fix
goto :close

:broken
echo This copy of psh Doctor is incomplete: variant.cmd or psh_doctor_run.ps1 is missing.
echo Reinstall psh to restore the diagnostics files.

:close
echo.
echo Press any key to close this window.
pause >nul
exit /b 0
