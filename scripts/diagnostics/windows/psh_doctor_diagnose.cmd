@echo off
rem psh Doctor - collect diagnostics. Double-click this file.
rem Read only: it reports what it finds and changes nothing.
setlocal
title psh Doctor - Collect diagnostics

set "PSH_DOCTOR_VARIANT="
if exist "%~dp0variant.cmd" call "%~dp0variant.cmd"
if not exist "%~dp0psh_doctor_run.ps1" goto :broken
if "%PSH_DOCTOR_VARIANT%"=="" goto :broken

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0psh_doctor_run.ps1" -Scenario diagnose
goto :close

:broken
echo This copy of psh Doctor is incomplete: variant.cmd or psh_doctor_run.ps1 is missing.
echo Reinstall psh to restore the diagnostics files.

:close
echo.
echo Press any key to close this window.
pause >nul
exit /b 0
