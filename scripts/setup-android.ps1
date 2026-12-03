# Installs a project-local Windows x64 toolchain. No global PATH changes.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$toolRoot = Join-Path (Split-Path -Parent $PSScriptRoot) '.android-tools'
New-Item -ItemType Directory -Force -Path $toolRoot | Out-Null

function Get-VerifiedArchive {
  param([string]$Url, [string]$Path, [string]$Sha256)
  if (-not (Test-Path $Path) -or (Get-FileHash $Path -Algorithm SHA256).Hash -ne $Sha256) {
    Write-Host "Downloading $Url"
    & curl.exe -fL --retry 3 --silent --show-error $Url -o $Path
    if ($LASTEXITCODE -ne 0) { throw "Download failed: $Url" }
  }
  if ((Get-FileHash $Path -Algorithm SHA256).Hash -ne $Sha256) { throw "Checksum mismatch: $Path" }
}

$previousJava = $env:JAVA_HOME
try {
  $javaDir = "$toolRoot/java/jdk-17.0.20.1+1"
  if (-not (Test-Path "$javaDir/bin/javac.exe")) {
    # Official Temurin release and SHA-256 from api.adoptium.net.
    Get-VerifiedArchive 'https://github.com/adoptium/temurin17-binaries/releases/download/jdk-17.0.20.1%2B1/OpenJDK17U-jdk_x64_windows_hotspot_17.0.20.1_1.zip' "$toolRoot/jdk.zip" 'e53a79c3c3d86865bd7e787903884331068e71321714ffd44f145785affc7cb0'
    New-Item -ItemType Directory -Force -Path "$toolRoot/java" | Out-Null
    & tar.exe -xf "$toolRoot/jdk.zip" -C "$toolRoot/java"
    if ($LASTEXITCODE -ne 0) { throw 'JDK extraction failed' }
  }
  $env:JAVA_HOME = $javaDir
  $sdk = "$toolRoot/sdk"
  $sdkManager = "$sdk/cmdline-tools/latest/bin/sdkmanager.bat"
  if (-not (Test-Path $sdkManager)) {
    # Official command-line package and SHA-256 from developer.android.com/studio.
    Get-VerifiedArchive 'https://dl.google.com/android/repository/commandlinetools-win-15859902_latest.zip' "$toolRoot/cmdline-tools.zip" '90ae805d20434428bffcb699c290860f19bb5f66a67e6b330067e3de801fb04a'
    $unpack = "$toolRoot/sdk-unpack-$([guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Force -Path $unpack, "$sdk/cmdline-tools" | Out-Null
    & tar.exe -xf "$toolRoot/cmdline-tools.zip" -C $unpack
    if ($LASTEXITCODE -ne 0) { throw 'SDK tools extraction failed' }
    $source = (Resolve-Path "$unpack/cmdline-tools").Path
    $destination = [IO.Path]::GetFullPath("$sdk/cmdline-tools/latest")
    $allowedRoot = [IO.Path]::GetFullPath($toolRoot) + [IO.Path]::DirectorySeparatorChar
    if (-not $source.StartsWith($allowedRoot, [StringComparison]::OrdinalIgnoreCase) -or
        -not $destination.StartsWith($allowedRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid extraction path' }
    Move-Item -LiteralPath $source -Destination $destination
  }
  Write-Host 'Installing Android SDK packages. Accept the SDK license when prompted.'
  & $sdkManager "--sdk_root=$sdk" --install 'platform-tools' 'platforms;android-37.0' 'build-tools;36.0.0' 'ndk;27.2.12479018'
  if ($LASTEXITCODE -ne 0) { throw 'Android SDK installation failed' }
  Push-Location (Split-Path -Parent $PSScriptRoot)
  try {
    & rustup.exe target add aarch64-linux-android
    if ($LASTEXITCODE -ne 0) { throw 'Rust Android target installation failed' }
  } finally { Pop-Location }
  Write-Host 'Toolchain installed. Run npm run android:check, then npm run android:build.'
} finally {
  $env:JAVA_HOME = $previousJava
}
