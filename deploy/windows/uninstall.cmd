@echo off
rem Removes a Pilot Binder installed from the release zip with install.cmd (an install made with the Setup .exe
rem is removed from Settings > Apps > Installed apps instead). As administrator:
rem   <install folder>\app\deploy\windows\uninstall.cmd                keeps settings, master key, data and backups
rem   <install folder>\app\deploy\windows\uninstall.cmd -DeleteData    removes those too
setlocal
if defined PB_UNINSTALL_ROOT goto run
for %%I in ("%~dp0..\..\..") do set "PB_UNINSTALL_ROOT=%%~fI"
if not exist "%PB_UNINSTALL_ROOT%\app\deploy\windows\uninstall-service.ps1" (echo Run the uninstall.cmd inside the install folder: ^<install folder^>\app\deploy\windows\uninstall.cmd & exit /b 1)
rem This removes the folder this file is in, and Windows reads a .cmd file line by line as it runs it. So the
rem work is done by copies in TEMP: the line below hands over to the copy for good (no "call").
copy /y "%~dp0uninstall-service.ps1" "%TEMP%\pb-uninstall-service.ps1" >nul || exit /b 1
copy /y "%~f0" "%TEMP%\pb-uninstall.cmd" >nul || exit /b 1
"%TEMP%\pb-uninstall.cmd" %*
:run
cd /d "%TEMP%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%TEMP%\pb-uninstall-service.ps1" -Root "%PB_UNINSTALL_ROOT%" %*
exit /b %ERRORLEVEL%
