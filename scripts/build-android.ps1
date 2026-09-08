[CmdletBinding()]
param(
  [switch]$Dev,
  [switch]$Install,
  [switch]$Check,
  [switch]$RawLogs,
  [ValidateSet('aarch64', 'armv7', 'i686', 'x86_64')]
  [string]$Target = 'aarch64',
  [string]$Device,
  [ValidateRange(1024, 65535)]
  [int]$Port = 8080
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repoRoot = Split-Path -Parent $PSScriptRoot
$toolRoot = Join-Path $repoRoot '.android-tools'
. (Join-Path $PSScriptRoot 'android-signing.ps1')

function Invoke-Native {
  param([string]$Command, [string[]]$Arguments)
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Command failed (exit $LASTEXITCODE)" }
}

function Test-NpmDependencies {
  param([string]$Prefix)
  # Windows PowerShell 5.1 turns redirected native stderr (including npm
  # warnings) into error records. The probe must use npm's exit code instead.
  $savedErrorAction = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'SilentlyContinue'
    & npm.cmd ls --prefix $Prefix --depth=0 *> $null
    return $LASTEXITCODE -eq 0
  } finally {
    $ErrorActionPreference = $savedErrorAction
  }
}

function Find-VersionDirectory {
  param([string]$Path)
  if (Test-Path -LiteralPath $Path) {
    Get-ChildItem -LiteralPath $Path -Directory |
      Where-Object { $_.Name -match '^\d+(\.\d+){1,3}$' } |
      Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1 -ExpandProperty FullName
  }
}

function Get-TauriDeviceName {
  param([string]$Serial)
  # Tauri matches the Bluetooth name (or AVD name), not the ADB serial.
  if ($Serial.StartsWith('emulator-')) {
    $output = & adb.exe -s $Serial emu avd name
    if ($LASTEXITCODE -eq 0 -and $output) { return ($output | Select-Object -First 1).Trim() }
  } else {
    $output = (& adb.exe -s $Serial shell dumpsys bluetooth_manager) -join "`n"
    if ($LASTEXITCODE -eq 0 -and $output -match '\bname: ([^\r\n]+)') { return $Matches[1].Trim() }
  }
  $model = & adb.exe -s $Serial shell getprop ro.product.model
  if ($LASTEXITCODE -ne 0 -or -not $model) { throw "Unable to read device name for $Serial" }
  return ($model -join '').Trim()
}

# Environment changes apply only to this invocation and its child processes.
$envNames = @('JAVA_HOME', 'ANDROID_HOME', 'ANDROID_SDK_ROOT', 'NDK_HOME', 'PATH', 'GRADLE_USER_HOME', 'DIRAC_DEV_URL')
$previousEnv = @{}
foreach ($name in $envNames) { $previousEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
Push-Location $repoRoot
try {
  if (-not $env:JAVA_HOME) {
    $localJava = @(Get-ChildItem "$toolRoot/java" -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
    if ($localJava.Count) { $env:JAVA_HOME = $localJava[0].FullName }
    elseif (Test-Path 'C:/Program Files/Android/Android Studio/jbr') { $env:JAVA_HOME = 'C:/Program Files/Android/Android Studio/jbr' }
    elseif (Get-Command javac.exe -ErrorAction SilentlyContinue) {
      $env:JAVA_HOME = Split-Path -Parent (Split-Path -Parent (Get-Command javac.exe).Source)
    }
  }
  if (-not $env:ANDROID_HOME) {
    if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_HOME = $env:ANDROID_SDK_ROOT }
    elseif (Test-Path "$toolRoot/sdk") { $env:ANDROID_HOME = "$toolRoot/sdk" }
    else { $env:ANDROID_HOME = "$env:LOCALAPPDATA/Android/Sdk" }
  }
  $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
  if (-not $env:NDK_HOME) {
    $pinnedNdk = "$env:ANDROID_HOME/ndk/27.2.12479018"
    if (Test-Path $pinnedNdk) { $env:NDK_HOME = $pinnedNdk }
    else { $env:NDK_HOME = Find-VersionDirectory "$env:ANDROID_HOME/ndk" }
  }
  $missing = @()
  if (-not $env:JAVA_HOME -or -not (Test-Path "$env:JAVA_HOME/bin/javac.exe")) { $missing += 'JDK 17+ (JAVA_HOME)' }
  if (-not (Test-Path "$env:ANDROID_HOME/platform-tools/adb.exe")) { $missing += 'Android SDK platform-tools (ANDROID_HOME)' }
  if (-not $env:NDK_HOME -or -not (Test-Path "$env:NDK_HOME/toolchains/llvm/prebuilt/windows-x86_64/bin/clang.exe")) { $missing += 'Windows Android NDK (NDK_HOME)' }
  $buildTools = Find-VersionDirectory "$env:ANDROID_HOME/build-tools"
  if (-not $buildTools -or -not (Test-Path "$buildTools/apksigner.bat")) { $missing += 'Android SDK build-tools' }
  if (-not (Test-Path "$env:ANDROID_HOME/platforms/android-*/android.jar")) { $missing += 'Android SDK platform' }
  foreach ($command in @('node.exe', 'npm.cmd', 'rustup.exe')) {
    if (-not (Get-Command $command -ErrorAction SilentlyContinue)) { $missing += $command }
  }
  if ($missing.Count) { throw "Missing prerequisites: $($missing -join ', '). See README.md, Android development on Windows." }
  $env:PATH = "$env:JAVA_HOME/bin;$env:ANDROID_HOME/platform-tools;$env:PATH"
  if (-not $env:GRADLE_USER_HOME) { $env:GRADLE_USER_HOME = "$toolRoot/gradle" }
  Write-Host "Java: $env:JAVA_HOME"
  Write-Host "Android SDK: $env:ANDROID_HOME"
  Write-Host "NDK: $env:NDK_HOME"
  $rustTargets = @{ aarch64 = 'aarch64-linux-android'; armv7 = 'armv7-linux-androideabi'; i686 = 'i686-linux-android'; x86_64 = 'x86_64-linux-android' }
  $installedTargets = & rustup.exe target list --installed
  if ($LASTEXITCODE -ne 0) { throw 'Unable to query Rust targets' }
  if ($Check) {
    if ($rustTargets[$Target] -notin $installedTargets) { throw "Run: rustup target add $($rustTargets[$Target])" }
    Invoke-Native java.exe @('-version')
    Write-Host 'Android prerequisites ready.'
    return
  }
  foreach ($prefix in @('.', 'web')) {
    if (-not (Test-NpmDependencies $prefix)) { Invoke-Native npm.cmd @('ci', '--prefix', $prefix) }
  }

  $adbArgs = @()
  if ($Dev -or $Install) {
    $devices = & adb.exe devices
    if ($LASTEXITCODE -ne 0) { throw 'Unable to list ADB devices' }
    $serials = @($devices | ForEach-Object { if ($_ -match '^(\S+)\s+device$') { $Matches[1] } })
    if ($Device) {
      if ($Device -notin $serials) { throw "ADB device '$Device' is not connected/authorized. Check adb devices." }
    } elseif ($serials.Count -eq 1) { $Device = $serials[0] }
    elseif ($serials.Count -eq 0 -and ($devices -match '\sunauthorized(?:\s|$)')) {
      throw 'Windows detects your phone, but USB debugging is not authorized. Unlock the phone and accept Allow USB debugging (Always allow from this computer), then rerun this command.'
    }
    else { throw 'Connect and authorize one phone/emulator, or select it with -Device <adb-serial>. For Wi-Fi: adb pair <ip:port>, then adb connect <ip:port>.' }
    $adbArgs = @('-s', $Device)
  }

  $tauriDeviceArgs = @()
  if ($Dev) {
    $abi = (& adb.exe @adbArgs shell getprop ro.product.cpu.abi) -join ''
    if ($LASTEXITCODE -ne 0) { throw 'Unable to detect the device architecture' }
    $abiTargets = @{ 'arm64-v8a' = 'aarch64'; 'armeabi-v7a' = 'armv7'; 'x86' = 'i686'; 'x86_64' = 'x86_64' }
    if (-not $abiTargets.ContainsKey($abi.Trim())) { throw "Unsupported device ABI: $abi" }
    $Target = $abiTargets[$abi.Trim()]
    if ($serials.Count -gt 1) {
      $deviceNames = @{}
      foreach ($serial in $serials) { $deviceNames[$serial] = Get-TauriDeviceName $serial }
      $selectedName = $deviceNames[$Device]
      if (@($deviceNames.Values | Where-Object { $_ -eq $selectedName }).Count -ne 1) {
        throw 'Tauri cannot distinguish devices with identical names. Disconnect the other device before live development.'
      }
      $tauriDeviceArgs = @($selectedName)
    }
  }
  if ($rustTargets[$Target] -notin $installedTargets) {
    Invoke-Native rustup.exe @('target', 'add', $rustTargets[$Target])
  }

  $cli = 'node_modules/@tauri-apps/cli/tauri.js'
  $config = 'src-tauri/tauri.dev.conf.json'
  $genDir = 'src-tauri/gen/android'
  # Initialize with the same identity used to build and launch. Preserve an
  # existing generated project, including any local Android Studio edits.
  $gradleFile = "$genDir/app/build.gradle.kts"
  if (Test-Path $gradleFile) {
    if ((Get-Content -Raw $gradleFile) -notmatch 'namespace\s*=\s*"chat\.dirac\.dev"') {
      throw 'The generated Android project has a different app identity. Move src-tauri/gen/android aside, then rerun this command to initialize Dirac Dev.'
    }
  } else {
    Invoke-Native node.exe @($cli, 'android', 'init', '--ci', '--skip-targets-install', '--config', $config)
  }
  Invoke-Native node.exe @('scripts/prepare-android.mjs', $genDir)

  # Kotlin's incremental cache cannot relativize Cargo plugin sources on C:
  # against a generated project on another drive (such as a checkout on a second drive).
  $cargoRoot = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
  if ([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($cargoRoot)) -ne [IO.Path]::GetPathRoot($repoRoot)) {
    $propertiesPath = Join-Path $repoRoot "$genDir/gradle.properties"
    $properties = Get-Content -Raw -LiteralPath $propertiesPath
    if ($properties -match '(?m)^kotlin\.incremental=') {
      $properties = $properties -replace '(?m)^kotlin\.incremental=[^\r\n]*', 'kotlin.incremental=false'
    } else {
      $properties += "`nkotlin.incremental=false`n"
    }
    [IO.File]::WriteAllText($propertiesPath, $properties)
    Write-Host 'Disabled Kotlin incremental compilation for Cargo sources on a different drive.'
  }

  $keystore = Set-AndroidDevSigning -RepoRoot $repoRoot -GradleFile (Join-Path $repoRoot $gradleFile) -Keytool "$env:JAVA_HOME/bin/keytool.exe"

  if ($Dev) {
    $env:DIRAC_DEV_URL = "http://localhost:$Port"
    Invoke-Native adb.exe ($adbArgs + @('reverse', "tcp:$Port", "tcp:$Port"))
    $liveConfigPath = Join-Path $toolRoot 'tauri-live.json'
    New-Item -ItemType Directory -Force -Path $toolRoot | Out-Null
    $liveConfig = @{ build = @{ devUrl = $env:DIRAC_DEV_URL; beforeDevCommand = "npm --prefix web start -- --host 127.0.0.1 --port $Port --strictPort" } } | ConvertTo-Json -Depth 4
    [IO.File]::WriteAllText($liveConfigPath, $liveConfig)
    $devArgs = @($cli, 'android', 'dev', '--config', $config, '--config', $liveConfigPath, '--host', '127.0.0.1') + $tauriDeviceArgs
    if (-not $RawLogs) {
      Write-Host 'Compact Android console: grouped Matrix diagnostics and limited log bursts. Full details saved to a session log; -RawLogs shows everything.'
      $devArgs = @('scripts/android-dev-console.mjs') + $devArgs
    }
    Invoke-Native node.exe $devArgs
    return
  }

  # Release mode bundles the frontend. Rust debug mode deliberately loads Vite.
  Invoke-Native node.exe @($cli, 'android', 'build', '--apk', '--target', $Target, '--config', $config, '--ci')
  $metadataFiles = @(Get-ChildItem "$genDir/app/build/outputs/apk" -Recurse -Filter output-metadata.json |
    Where-Object { $_.Directory.Name -eq 'release' })
  $apkPaths = @($metadataFiles | ForEach-Object {
    $metadata = Get-Content -Raw -LiteralPath $_.FullName | ConvertFrom-Json
    if ($metadata.applicationId -eq 'chat.dirac.dev' -and $metadata.variantName -eq 'universalRelease') {
      foreach ($element in $metadata.elements) { Join-Path $_.Directory.FullName $element.outputFile }
    }
  })
  if ($apkPaths.Count -ne 1 -or -not (Test-Path -LiteralPath $apkPaths[0])) { throw 'Expected exactly one Dirac Dev universal release APK' }
  $apk = $apkPaths[0]
  # Use the same key configured above for Gradle's live/debug builds.
  Invoke-Native "$buildTools/apksigner.bat" @('sign', '--ks', $keystore, '--ks-key-alias', 'androiddebugkey', '--ks-pass', 'pass:android', '--key-pass', 'pass:android', $apk)
  Invoke-Native "$buildTools/apksigner.bat" @('verify', $apk)
  Write-Host "APK: $apk"
  if ($Install) { Invoke-Native adb.exe ($adbArgs + @('install', '-r', $apk)) }
} finally {
  Pop-Location
  foreach ($name in $envNames) { [Environment]::SetEnvironmentVariable($name, $previousEnv[$name], 'Process') }
}
