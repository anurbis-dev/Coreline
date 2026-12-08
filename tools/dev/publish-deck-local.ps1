# Builds the Coreline Deck installer for this computer (Windows NSIS) and publishes it to the local Coreline server
# with the CLI (ADR-0053), so the "Download Coreline Deck" page works on http://localhost:3000 and installed Decks
# update from it. publish-deck.cmd in the repository root calls this script.
#   powershell -ExecutionPolicy Bypass -File tools\dev\publish-deck-local.ps1
#   ... -Server http://localhost:3000 -Channel stable -Version 0.2.0 -SkipBuild
# Without -Version the build is a prerelease of the next patch after the Coreline release version (the root
# package.json, which the server reports too) with a time stamp: release 0.1.0 builds 0.1.1-local.20261203153000.
# Every run is a new release that Decks on the channel update to. Not 0.1.0-local...: a prerelease sorts below its
# release, so it would be below the server's minimum Deck version (0.1.0) and Deck would call itself too old; the
# real 0.1.1 still sorts above every 0.1.1-local build, so local Decks update to it.
# Signing in: CORELINE_TOKEN (an administrator's API key) when set, else local sign-in (LOCAL_SIGN_IN=admin in .env,
# as start-local.ps1 sets it up), else the CLI's own saved login (coreline login).
param(
  [string]$Server = "http://localhost:3000",
  [string]$Channel = "stable",
  [string]$Version = "",
  [switch]$SkipBuild
)
$ErrorActionPreference = "Stop"

$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$deck = Join-Path $repo "apps\deck"
$out = Join-Path $deck "dist\installers"
$cli = Join-Path $repo "apps\cli\bin\coreline.js"

try {
  Invoke-RestMethod -Uri "$Server/health" -TimeoutSec 5 | Out-Null
} catch {
  throw "the Coreline server at $Server does not answer; start it first (start-coreline.cmd)"
}

# With -SkipBuild the version is read from the built latest.yml by the server.
if (-not $Version -and -not $SkipBuild) {
  $release = (Get-Content (Join-Path $repo "package.json") -Raw | ConvertFrom-Json).version
  if ($release -notmatch '^(\d+)\.(\d+)\.(\d+)') { throw "the root package.json version is not 1.2.3: $release" }
  $Version = "$($Matches[1]).$($Matches[2]).$([int]$Matches[3] + 1)-local.$(Get-Date -Format 'yyyyMMddHHmmss')"
}
if ($Version -and $Version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') { throw "version must look like 1.2.3 or 1.2.3-local.1: $Version" }

Push-Location $repo
try {
  if (-not $SkipBuild) {
    Write-Output "building Coreline Deck $Version (a few minutes)"
    # Old installers would be published with the new one.
    if (Test-Path $out) {
      Get-ChildItem $out -File | Where-Object { $_.Name -match '\.(exe|blockmap|yml)$' } | Remove-Item
    }
    $env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
    # npm.cmd, not npm: npm.ps1 cuts its arguments out of the calling line by the length of "npm", so "& npm run ..."
    # in a script reaches npm as "pm run ..." (Unknown command: "pm").
    & npm.cmd run bundle:agent -w "@coreline/deck"
    if ($LASTEXITCODE -ne 0) { throw "bundling the agent failed" }
    # scripts/build.mjs runs electron-builder with this version (ADR-0053).
    $env:CORELINE_DECK_VERSION = $Version
    try {
      & node (Join-Path $deck "scripts\build.mjs") --win nsis --publish never
      if ($LASTEXITCODE -ne 0) { throw "electron-builder failed" }
    } finally {
      Remove-Item Env:CORELINE_DECK_VERSION -ErrorAction SilentlyContinue
    }
  }
  $files = @(Get-ChildItem $out -File | Where-Object { $_.Name -match '\.exe$|\.exe\.blockmap$|^latest\.yml$' } | ForEach-Object { $_.FullName })
  if ($files.Count -eq 0) { throw "no installer in $out; run without -SkipBuild" }

  # A throwaway CLI login, so the person's own saved login is left alone.
  $config = Join-Path ([IO.Path]::GetTempPath()) "coreline-publish-deck-$PID.json"
  $previousConfig = $env:CORELINE_CONFIG
  $usedTemp = $false
  if (-not $env:CORELINE_TOKEN) {
    $env:CORELINE_CONFIG = $config
    & node $cli login --server $Server --local | Out-Null
    if ($LASTEXITCODE -eq 0) {
      $usedTemp = $true
    } else {
      # No local sign-in on this server: the CLI's own saved login, if it is for this server.
      $env:CORELINE_CONFIG = $previousConfig
      Write-Output "local sign-in is off; using your saved CLI login (coreline login --server $Server --login NAME)"
    }
  } elseif (-not $env:CORELINE_SERVER) {
    $env:CORELINE_SERVER = $Server
  }
  try {
    Write-Output "publishing Coreline Deck $Version to channel $Channel on $Server"
    $versionArgs = if ($Version) { @("--version", $Version) } else { @() }
    & node $cli deck release publish @files @versionArgs --channel $Channel --pretty
    if ($LASTEXITCODE -ne 0) { throw "publishing failed (the CLI said why above)" }
  } finally {
    if ($usedTemp) {
      & node $cli logout | Out-Null
      Remove-Item $config -ErrorAction SilentlyContinue
    }
    $env:CORELINE_CONFIG = $previousConfig
  }
  Write-Output "done: $Server/deck offers the new Coreline Deck"
} finally {
  Pop-Location
}
