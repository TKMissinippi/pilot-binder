@echo off
rem Runs pb.ps1 without changing the PowerShell execution policy (Windows 11 blocks .ps1 files by default).
rem As administrator, in <install folder>\app\deploy\windows:  .\pb.cmd backup   (same commands as pb.ps1)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0pb.ps1" %*
exit /b %ERRORLEVEL%
