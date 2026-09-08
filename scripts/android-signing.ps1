function Set-AndroidDevSigning {
  param(
    [Parameter(Mandatory = $true)][string]$RepoRoot,
    [Parameter(Mandatory = $true)][string]$GradleFile,
    [Parameter(Mandatory = $true)][string]$Keytool
  )

  $gradle = [IO.File]::ReadAllText($GradleFile)
  if ($gradle -notmatch 'namespace\s*=\s*"chat\.dirac\.dev"') {
    throw 'Local debug signing can only be configured for chat.dirac.dev.'
  }

  # An imported WSL key lets Windows update the existing dev installation.
  # Keep the machine-wide debug key intact for other Android projects.
  $keystore = Join-Path $RepoRoot '.android-tools/signing/debug.keystore'
  if (-not (Test-Path -LiteralPath $keystore)) {
    $keystore = Join-Path $env:USERPROFILE '.android/debug.keystore'
    if (-not (Test-Path -LiteralPath $keystore)) {
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $keystore) | Out-Null
      $null = & $Keytool -genkeypair -keystore $keystore -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 -storepass android -keypass android -dname 'CN=Debug,O=Android,C=US'
      if ($LASTEXITCODE -ne 0) { throw 'Unable to generate the Android debug keystore' }
    }
  }
  $null = & $Keytool -list -keystore $keystore -alias androiddebugkey -storepass android
  if ($LASTEXITCODE -ne 0) { throw "Unable to read the Android debug signing key: $keystore" }

  # Escape a path as a Kotlin string, including spaces, quotes and dollar signs.
  $kotlinPath = $keystore.Replace('\', '/').Replace('"', '\"').Replace('$', '\$')
  $block = @"
// BEGIN DIRAC LOCAL DEBUG SIGNING
android {
    signingConfigs {
        getByName("debug") {
            storeFile = file("$kotlinPath")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }
    buildTypes.getByName("debug").signingConfig = signingConfigs.getByName("debug")
}
// END DIRAC LOCAL DEBUG SIGNING
"@
  $pattern = '(?s)// BEGIN DIRAC LOCAL DEBUG SIGNING.*?// END DIRAC LOCAL DEBUG SIGNING'
  if ($gradle -match $pattern) {
    $gradle = [regex]::Replace($gradle, $pattern, [System.Text.RegularExpressions.MatchEvaluator]{ param($match) $block })
  } else {
    $gradle += "`n$block`n"
  }
  [IO.File]::WriteAllText($GradleFile, $gradle)
  Write-Host "Android debug signing key: $keystore"
  return $keystore
}
