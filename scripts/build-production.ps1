[CmdletBinding()]
param(
  [switch]$Install,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$TauriArgs
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = (Resolve-Path (Join-Path $scriptDir "..")).Path

function Invoke-Step {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Label,
    [Parameter(Mandatory = $true)]
    [scriptblock]$Action
  )

  Write-Host "==> $Label"
  & $Action

  if ($LASTEXITCODE -ne 0) {
    throw "Step failed: $Label"
  }
}

Push-Location $repoRoot

$tempConfigPath = $null

try {
  $installRoot = $Install
  $installCinny = $Install

  if (-not $installRoot) {
    Write-Host "==> Checking root dependencies"
    npm ls --depth=0 1>$null 2>$null
    $installRoot = $LASTEXITCODE -ne 0
  }

  if (-not $installCinny) {
    Write-Host "==> Checking cinny dependencies"
    npm ls --prefix web --depth=0 1>$null 2>$null
    $installCinny = $LASTEXITCODE -ne 0
  }

  if ($installRoot) {
    Invoke-Step "Installing root dependencies" { npm ci }
  }

  if ($installCinny) {
    Invoke-Step "Installing cinny dependencies" { npm --prefix web ci }
  }

  $tauriCliArgs = @("build")
  if (-not $env:TAURI_SIGNING_PRIVATE_KEY -and $env:TAURI_PRIVATE_KEY) {
    $env:TAURI_SIGNING_PRIVATE_KEY = $env:TAURI_PRIVATE_KEY
  }
  if (-not $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -and $env:TAURI_KEY_PASSWORD) {
    $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $env:TAURI_KEY_PASSWORD
  }
  if (-not $env:TAURI_SIGNING_PRIVATE_KEY) {
    Write-Host "==> No TAURI_SIGNING_PRIVATE_KEY detected; disabling updater artifacts for a local unsigned build"
    $tempConfigPath = [System.IO.Path]::Combine(
      [System.IO.Path]::GetTempPath(),
      "dirac-tauri-local-build.json"
    )
    Set-Content -LiteralPath $tempConfigPath -Value '{"bundle":{"createUpdaterArtifacts":false}}' -NoNewline
    $tauriCliArgs += @("--config", $tempConfigPath)
  }

  $tauriCliArgs += $TauriArgs
  Invoke-Step "Building production desktop app" {
    node node_modules/@tauri-apps/cli/tauri.js @tauriCliArgs
  }

  Write-Host ""
  Write-Host "Build complete."
  Write-Host "Artifacts: $repoRoot\src-tauri\target\release\bundle"
}
finally {
  if ($tempConfigPath -and (Test-Path $tempConfigPath)) {
    Remove-Item -LiteralPath $tempConfigPath -Force
  }
  Pop-Location
}
