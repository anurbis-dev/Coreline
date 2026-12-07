@echo off
rem Builds the Coreline Deck installer for this computer and publishes it to the local Coreline server (ADR-0053),
rem so http://localhost:3000/deck offers it. Start the server first (start-coreline.cmd).
rem Arguments go to tools\dev\publish-deck-local.ps1, for example: publish-deck.cmd -Version 0.2.0
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\dev\publish-deck-local.ps1" %*
if errorlevel 1 (
  pause
  exit /b 1
)
start "" http://localhost:3000/deck
