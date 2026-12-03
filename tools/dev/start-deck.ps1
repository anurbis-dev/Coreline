# Starts Coreline Deck from the sources on this machine (development): the local server first, then Deck.
# start-deck.cmd in the repository root calls this script. Safe to run again: a running Deck just opens its window
# (one instance per user), a running server is left alone.
#   powershell -ExecutionPolicy Bypass -File tools\dev\start-deck.ps1             server, then Deck
#   powershell -ExecutionPolicy Bypass -File tools\dev\start-deck.ps1 -NoServer   Deck only (another server)
param([switch]$NoServer)
$ErrorActionPreference = "Stop"

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$deck = Join-Path $repo "apps\deck"

if (-not $NoServer) {
  & (Join-Path $PSScriptRoot "start-local.ps1")
}

# Electron's binary is downloaded by its install script; a checkout from before Deck has no Electron yet.
function Get-ElectronExe {
  Push-Location $deck
  try {
    $exe = & node.exe -e "try { process.stdout.write(String(require('electron'))) } catch { }" 2>$null
  } finally {
    Pop-Location
  }
  if ($exe -and (Test-Path $exe)) { return $exe }
  return $null
}

$electron = Get-ElectronExe
if (-not $electron) {
  Write-Output "first start of Deck: installing its packages (one time, a few minutes)"
  Push-Location $repo
  try {
    & npm.cmd install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
  } finally {
    Pop-Location
  }
  $electron = Get-ElectronExe
  if (-not $electron) { throw "Electron is still missing after npm install; run 'npm install' in $repo and look at its output" }
}

# A shell started from this repository's agent may carry ELECTRON_RUN_AS_NODE; Electron would then run as Node.
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Start-Process -FilePath $electron -ArgumentList "." -WorkingDirectory $deck | Out-Null
Write-Output "Coreline Deck started: its icon is in the tray (bottom right; it may be under the ^ arrow). Sign in with the local server http://127.0.0.1:3000"
