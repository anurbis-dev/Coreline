@echo off
rem Starts the local Coreline server (if needed) and Coreline Deck from the sources. Deck stays in the tray.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\dev\start-deck.ps1"
if errorlevel 1 (
  pause
  exit /b 1
)
ping -n 4 127.0.0.1 >nul
