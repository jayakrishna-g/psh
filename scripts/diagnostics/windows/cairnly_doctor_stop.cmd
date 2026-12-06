@echo off
rem Cairnly Doctor - stop Cairnly. Double-click this file.
rem Stops this variant's processes and exits; does not relaunch.
setlocal
title Cairnly Doctor - Stop Cairnly

set "CAIRNLY_DOCTOR_VARIANT="
if exist "%~dp0variant.cmd" call "%~dp0variant.cmd"
if not exist "%~dp0cairnly_doctor_run.ps1" goto :broken
if "%CAIRNLY_DOCTOR_VARIANT%"=="" goto :broken

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0cairnly_doctor_run.ps1" -Scenario stop
goto :close

:broken
echo This copy of Cairnly Doctor is incomplete: variant.cmd or cairnly_doctor_run.ps1 is missing.
echo Reinstall Cairnly to restore the diagnostics files.

:close
echo.
echo Press any key to close this window.
pause >nul
exit /b 0
