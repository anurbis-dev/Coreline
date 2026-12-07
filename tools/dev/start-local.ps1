# Starts or stops the local Coreline on a Windows machine without Docker (README, "Without Docker"):
# PostgreSQL from %LOCALAPPDATA%\Programs\PostgreSQL-17, and the server in the background with --watch,
# so code changes appear on reload. Safe to run again: running parts are left alone.
# start-coreline.cmd and stop-coreline.cmd in the repository root call this script.
# The data folder comes from local-data.ps1. On the first start it creates the database and the administrator.
#   powershell -ExecutionPolicy Bypass -File tools\dev\start-local.ps1         start
#   powershell -ExecutionPolicy Bypass -File tools\dev\start-local.ps1 -Stop   stop the server and PostgreSQL
param([switch]$Stop)
$ErrorActionPreference = "Stop"

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
. (Join-Path $PSScriptRoot "local-data.ps1")
$data = Get-LocalDataDir
if (-not $Stop -and (Split-Path $data -Leaf) -eq "Cuetrack") {
  Write-Output "note: data stays in $data (the name before Coreline); to rename it, run stop-coreline.cmd, then rename the folder to Coreline"
}
$pgBin = Join-Path $env:LOCALAPPDATA "Programs\PostgreSQL-17\pgsql\bin"
$pgData = Join-Path $data "pgdata"
$port = 3000

function Test-Postgres {
  & (Join-Path $pgBin "pg_isready.exe") -h localhost -q
  return $LASTEXITCODE -eq 0
}

if ($Stop) {
  $listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    # node --watch restarts its child, so stop the topmost node process above the one that listens.
    $target = Get-CimInstance Win32_Process -Filter "ProcessId = $($listener.OwningProcess)"
    while ($true) {
      $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($target.ParentProcessId)" -ErrorAction SilentlyContinue
      if (-not $parent -or $parent.Name -ne "node.exe") { break }
      $target = $parent
    }
    & taskkill.exe /PID $target.ProcessId /T /F | Out-Null
    Write-Output "server stopped"
  } else {
    Write-Output "server was not running"
  }
  if (Test-Postgres) {
    & (Join-Path $pgBin "pg_ctl.exe") -D $pgData -m fast -w stop | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "PostgreSQL did not stop" }
    Write-Output "PostgreSQL stopped"
  } else {
    Write-Output "PostgreSQL was not running"
  }
  return
}

if (-not (Test-Path (Join-Path $pgBin "pg_ctl.exe"))) {
  throw "PostgreSQL 17 not found in $pgBin; unpack the PostgreSQL 17 Windows binaries (zip) there, see README, 'Without Docker'"
}

# First start on this machine: create the cluster as README describes (builtin C.UTF-8 locale, trust auth on localhost).
# The user and the database keep the names from before the rename (ADR-0035), matching DATABASE_URL in .env.
$firstStart = -not (Test-Path (Join-Path $pgData "PG_VERSION"))
if ($firstStart) {
  if ((Test-Path $pgData) -and (Get-ChildItem $pgData -Force | Select-Object -First 1)) {
    throw "$pgData exists but is not a PostgreSQL data folder; move it away and run again"
  }
  New-Item -ItemType Directory -Force $data | Out-Null
  Write-Output "first start: creating the local database in $pgData"
  $init = Start-Process -FilePath (Join-Path $pgBin "initdb.exe") -PassThru -Wait -WindowStyle Hidden `
    -ArgumentList "-D", "`"$pgData`"", "-U", "cuetrack", "-A", "trust", "-E", "UTF8", `
      "--locale-provider=builtin", "--builtin-locale=C.UTF-8"
  if ($init.ExitCode -ne 0) { throw "initdb failed (exit code $($init.ExitCode))" }
}

if (-not (Test-Postgres)) {
  # Not `& pg_ctl ... | Out-Null`: PostgreSQL inherits the pipe and the script would wait for it forever.
  $pgCtl = Start-Process -FilePath (Join-Path $pgBin "pg_ctl.exe") -PassThru -WindowStyle Hidden `
    -ArgumentList "-D", "`"$pgData`"", "-l", "`"$(Join-Path $data 'postgres.log')`"", "-w", "start"
  $pgCtl.WaitForExit()
  if ($pgCtl.ExitCode -ne 0) { throw "PostgreSQL did not start; see $(Join-Path $data 'postgres.log')" }
  Write-Output "PostgreSQL started"
}

# The server applies migrations itself, but the database has to exist.
$dbExists = & (Join-Path $pgBin "psql.exe") -h localhost -U cuetrack -d postgres -tAc "select 1 from pg_database where datname = 'cuetrack'"
if ($dbExists -ne "1") {
  & (Join-Path $pgBin "createdb.exe") -h localhost -U cuetrack cuetrack
  if ($LASTEXITCODE -ne 0) { throw "could not create the database 'cuetrack'" }
  Write-Output "database 'cuetrack' created"
}

# The local database holds real data (the backlog notes); keep a dump from every start.
try {
  & (Join-Path $PSScriptRoot "backup-local.ps1")
} catch {
  Write-Warning "database backup failed: $_"
}

# Bring the checkout up to date with GitHub, so the local server runs the newest main (including Sight's review code,
# which reaches main through sync-sight.yml). Only on a clean main and only as a fast-forward: local work, another
# branch or a diverged main are left alone with a note. Set CORELINE_NO_PULL=1 to skip. After the database backup
# above, so a pull that brings migrations starts from a fresh dump. A running server (node --watch) picks the new code up.
function Update-Checkout {
  if ($env:CORELINE_NO_PULL -eq "1") { return }
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Write-Output "note: git not found, skipping the update"; return }
  Push-Location $repo
  try {
    $branch = (& git rev-parse --abbrev-ref HEAD)
    if ($branch -ne "main") { Write-Output "note: on branch '$branch', not updating from GitHub"; return }
    if (& git status --porcelain --untracked-files=no) { Write-Output "note: uncommitted changes, not updating from GitHub"; return }
    $before = (& git rev-parse HEAD)
    # No stderr redirection: under $ErrorActionPreference = "Stop", Windows PowerShell 5.1 turns redirected native
    # stderr into a terminating error.
    & git pull --ff-only --quiet
    if ($LASTEXITCODE -ne 0) { Write-Warning "git pull --ff-only failed (offline, or main diverged); starting the current code"; return }
    $after = (& git rev-parse HEAD)
    if ($before -ne $after) { Write-Output "updated from GitHub: $($before.Substring(0,7)) -> $($after.Substring(0,7))" }
  } finally {
    Pop-Location
  }
}
try { Update-Checkout } catch { Write-Warning "update from GitHub skipped: $_" }

if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
  Write-Output "server already running: http://localhost:$port"
  return
}
# After a pull that changed packages (the rename to @coreline/* in ADR-0035, for one), node_modules is refreshed
# first, or the server cannot start.
# package.json, not the folder: after the checkout is moved or renamed, the workspace junctions still exist but point
# at the old path.
$needsInstall = -not (Test-Path (Join-Path $repo "node_modules\@coreline\shared\package.json"))
if (-not $needsInstall) {
  $installed = Join-Path $repo "node_modules\.package-lock.json"
  $needsInstall = (-not (Test-Path $installed)) -or ((Get-Item (Join-Path $repo "package-lock.json")).LastWriteTime -gt (Get-Item $installed).LastWriteTime)
}
if ($needsInstall) {
  Write-Output "packages changed: running npm install"
  Push-Location $repo
  try {
    & npm.cmd install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
  } finally {
    Pop-Location
  }
}
# A new database has no users: create the administrator and keep the password where README says
# (deploy/data/admin-password, git-ignored). LOCAL_SIGN_IN=admin in .env then signs in without it.
# No stderr redirection (see Update-Checkout); the users table is missing until the server's first migration.
$psql = Join-Path $pgBin "psql.exe"
$hasUsersTable = & $psql -h localhost -U cuetrack -d cuetrack -tAc "select count(*) from pg_tables where schemaname = 'public' and tablename = 'users'"
$userCount = if ($hasUsersTable -eq "1") { & $psql -h localhost -U cuetrack -d cuetrack -tAc "select count(*) from users" } else { "0" }
if ($userCount -eq "0") {
  Push-Location $repo
  try {
    $env:DATABASE_URL = "postgres://cuetrack@localhost:5432/cuetrack"
    $out = (& node apps/server/src/auth/create-admin-cli.ts admin --if-none) -join "`n"
    $m = [regex]::Match($out, 'password: (\S+)')
    if ($m.Success) {
      $pwFile = Join-Path $repo "deploy\data\admin-password"
      New-Item -ItemType Directory -Force (Split-Path $pwFile) | Out-Null
      if (Test-Path $pwFile) { Copy-Item $pwFile "$pwFile.old" -Force }
      [IO.File]::WriteAllText($pwFile, $m.Groups[1].Value + "`n")
      Write-Output "administrator 'admin' created; password in $pwFile"
    }
  } finally {
    Pop-Location
  }
}

$log = Join-Path $data "server.log"
$errLog = Join-Path $data "server-error.log"
$proc = Start-Process -FilePath "node" -ArgumentList "--watch", "--env-file=.env", "apps/server/src/index.ts" `
  -WorkingDirectory $repo -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $errLog -PassThru
# Probe 127.0.0.1, not localhost: the server listens on IPv4 only, and Windows PowerShell tries ::1 first and only
# falls back after about 2 s, so with a 2 s timeout every probe of localhost failed although the server was up.
# Long migrations can still make a start slow, so wait up to two minutes, and stop early if the process has exited.
# node --watch keeps running after a crash of its child, so also stop early when it reports the failure in server.log.
$deadline = (Get-Date).AddSeconds(120)
$noted = $false
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 500
  try {
    Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$port/health" -TimeoutSec 2 | Out-Null
    Write-Output "server running: http://localhost:$port (log: $log)"
    return
  } catch {}
  if ($proc.HasExited) { break }
  if ((Test-Path $log) -and (Select-String -Path $log -Pattern "Failed running" -Quiet)) { break }
  if (-not $noted -and (Get-Date) -gt $deadline.AddSeconds(-105)) {
    Write-Output "waiting for the server to start..."
    $noted = $true
  }
}
foreach ($f in $log, $errLog) { if (Test-Path $f) { Get-Content $f -Tail 15 | Write-Output } }
throw "the server did not answer on port $port; see $log and $errLog"
