@echo off
rem Removes a Pilot Binder installed from the release zip with install.cmd (an install made with the Setup .exe
rem is removed from Settings > Apps > Installed apps instead). As administrator:
rem   <install folder>\app\deploy\windows\uninstall.cmd                keeps settings, master key, data and backups
rem   <install folder>\app\deploy\windows\uninstall.cmd -DeleteData    removes those too
setlocal
for %%I in ("%~dp0..\..\..") do set "PBROOT=%%~fI"
if not exist "%PBROOT%\app\deploy\windows\uninstall-service.ps1" (echo Run the uninstall.cmd inside the install folder: ^<install folder^>\app\deploy\windows\uninstall.cmd & exit /b 1)
rem It removes the folder this file is in, so it runs a copy from TEMP, and the last line holds the whole run.
copy /y "%~dp0uninstall-service.ps1" "%TEMP%\pb-uninstall-service.ps1" >nul || exit /b 1
cd /d "%TEMP%" & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TEMP%\pb-uninstall-service.ps1" -Root "%PBROOT%" %* & exit /b
