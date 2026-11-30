@echo off
rem Starts the local Coreline (database and server) and opens it in the browser.
rem On a clean main it first pulls the newest code from GitHub (fast-forward only; CORELINE_NO_PULL=1 skips it).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\dev\start-local.ps1"
if errorlevel 1 (
  pause
  exit /b 1
)
start "" http://localhost:3000
ping -n 4 127.0.0.1 >nul
