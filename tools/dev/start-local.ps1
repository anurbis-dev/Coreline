# Starts the local Cuetrack on a Windows machine without Docker (README, "Without Docker"):
# PostgreSQL from %LOCALAPPDATA%\Programs\PostgreSQL-17 if it is not running, then the server in the background
# with --watch, so code changes appear on reload. Safe to run again: running parts are left alone.
#   powershell -ExecutionPolicy Bypass -File tools\dev\start-local.ps1              start now
#   powershell -ExecutionPolicy Bypass -File tools\dev\start-local.ps1 -Autostart   also start at every sign-in to Windows
#   powershell -ExecutionPolicy Bypass -File tools\dev\start-local.ps1 -NoAutostart remove that again
param([switch]$Autostart, [switch]$NoAutostart)
$ErrorActionPreference = "Stop"

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$data = Join-Path $env:LOCALAPPDATA "Cuetrack"
$pgBin = Join-Path $env:LOCALAPPDATA "Programs\PostgreSQL-17\pgsql\bin"
$shortcut = Join-Path ([Environment]::GetFolderPath("Startup")) "Cuetrack local server.lnk"

if ($NoAutostart) {
  if (Test-Path $shortcut) { Remove-Item $shortcut -Confirm:$false }
  Write-Output "autostart removed"
  return
}
if ($Autostart) {
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut($shortcut)
  $link.TargetPath = "powershell.exe"
  $link.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $link.WorkingDirectory = $repo
  $link.WindowStyle = 7
  $link.Save()
  Write-Output "autostart: $shortcut"
}

& (Join-Path $pgBin "pg_isready.exe") -h localhost -q
if ($LASTEXITCODE -ne 0) {
  & (Join-Path $pgBin "pg_ctl.exe") -D (Join-Path $data "pgdata") -l (Join-Path $data "postgres.log") -w start | Out-Null
  Write-Output "PostgreSQL started"
}

$port = 3000
$listening = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if ($listening) {
  Write-Output "server already running: http://localhost:$port"
  return
}
$log = Join-Path $data "server.log"
Start-Process -FilePath "node" -ArgumentList "--watch", "--env-file=.env", "apps/server/src/index.ts" `
  -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError (Join-Path $data "server-error.log")
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    Invoke-WebRequest -UseBasicParsing "http://localhost:$port/health" -TimeoutSec 2 | Out-Null
    Write-Output "server running: http://localhost:$port (log: $log)"
    return
  } catch {}
}
throw "the server did not answer on port $port; see $log and $(Join-Path $data 'server-error.log')"
