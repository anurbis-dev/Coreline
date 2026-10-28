# Backs up the local Cuetrack database (Windows, no Docker; README "Without Docker") with pg_dump, into
# %LOCALAPPDATA%\Cuetrack\backups, keeping the newest 30 dumps. start-local.ps1 runs it on every start, because
# the local database holds real data (the owner's backlog notes, docs/backlog.md). Uploaded files live in
# deploy/data/files and are not part of the dump.
#   powershell -ExecutionPolicy Bypass -File tools\dev\backup-local.ps1
# Restore into an empty database (stop the server first):
#   pg_restore.exe -h localhost -U cuetrack -d cuetrack --clean --if-exists <dump>
param([int]$Keep = 30)
$ErrorActionPreference = "Stop"

$pgBin = Join-Path $env:LOCALAPPDATA "Programs\PostgreSQL-17\pgsql\bin"
$backups = Join-Path $env:LOCALAPPDATA "Cuetrack\backups"
New-Item -ItemType Directory -Force $backups | Out-Null

$file = Join-Path $backups ("cuetrack-{0}.dump" -f (Get-Date -Format "yyyyMMdd-HHmmss"))
& (Join-Path $pgBin "pg_dump.exe") -h localhost -U cuetrack -d cuetrack --format=custom --file $file
if ($LASTEXITCODE -ne 0) { throw "pg_dump failed" }

Get-ChildItem $backups -Filter "cuetrack-*.dump" | Sort-Object Name -Descending | Select-Object -Skip $Keep | Remove-Item
Write-Output "database backed up: $file"
