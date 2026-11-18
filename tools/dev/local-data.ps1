# The local data folder on a Windows machine without Docker (README, "Without Docker"): PostgreSQL data, logs, and
# database dumps. It is %LOCALAPPDATA%\Coreline. Before the rename (ADR-0035) it was %LOCALAPPDATA%\Cuetrack: while
# the database is only in the old folder, that folder is used where it is, because a live PostgreSQL data directory is
# never moved automatically. Stop Coreline (stop-coreline.cmd) and rename the folder to Coreline to switch.
# Dot-sourced by start-local.ps1 and backup-local.ps1.

function Get-LocalDataDir {
  $new = Join-Path $env:LOCALAPPDATA "Coreline"
  $old = Join-Path $env:LOCALAPPDATA "Cuetrack"
  if (Test-Path (Join-Path $new "pgdata")) { return $new }
  if (Test-Path $old) { return $old }
  return $new
}
