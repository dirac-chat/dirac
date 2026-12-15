# Installs a signed release and checks every program and library it put on the computer
# (release.yml), then removes it again.
#   check-windows-install.ps1 -Trusted:$true <installer>
# -Trusted as for check-windows-signature.ps1.
param(
  [switch]$Trusted,
  [Parameter(Mandatory)][string]$Setup
)
$ErrorActionPreference = 'Stop'
$folder = Join-Path ([IO.Path]::GetTempPath()) "dirac-installed-$PID"
# NSIS takes the rest of the line for /D, spaces included, so it is last and has no quotes.
$install = Start-Process -FilePath $Setup -ArgumentList "/S /D=$folder" -Wait -PassThru
if ($install.ExitCode -ne 0) {
  Write-Output "::error::The installer ended with $($install.ExitCode)"
  exit 1
}
# Without one of these, what was checked was not the app.
foreach ($name in 'Dirac.exe', 'dirac-thumbnails.exe', 'dirac-update.exe', 'uninstall.exe') {
  if (-not (Test-Path -LiteralPath (Join-Path $folder $name))) {
    Write-Output "::error::The installer did not install $name"
    exit 1
  }
}
$global:LASTEXITCODE = 0
& (Join-Path $PSScriptRoot 'check-windows-signature.ps1') -Trusted:$Trusted $folder
$result = $LASTEXITCODE
Start-Process -FilePath (Join-Path $folder 'uninstall.exe') -ArgumentList '/S' -Wait
exit $result
