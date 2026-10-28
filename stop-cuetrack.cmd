@echo off
rem Stops the local Cuetrack server and database.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\dev\start-local.ps1" -Stop
if errorlevel 1 (
  pause
  exit /b 1
)
ping -n 4 127.0.0.1 >nul
