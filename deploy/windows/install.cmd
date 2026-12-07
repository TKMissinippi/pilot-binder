@echo off
rem Runs install.ps1 without changing the PowerShell execution policy (Windows 11 blocks .ps1 files by default).
rem In a Command Prompt or PowerShell opened as administrator, from the unpacked release folder:
rem   deploy\windows\install.cmd -Root C:\PilotBinder [-Port 8443]
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
exit /b %ERRORLEVEL%
