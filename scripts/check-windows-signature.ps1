# Windows' own word on the signatures of a release's programs (release.yml).
#   check-windows-signature.ps1 -Trusted:$true <files and folders>
# A folder stands for every program and library in it, at any depth, and must hold one.
# With -Trusted, as for a release: a certificate Windows trusts, issued to SignPath
# Foundation, and a timestamp, without which the signature would end with the certificate.
# Without it, as for a rehearsal with SignPath's test certificate: an intact signature.
param(
  [switch]$Trusted,
  [Parameter(Mandatory, ValueFromRemainingArguments)][string[]]$Paths
)
$ErrorActionPreference = 'Stop'
$failed = $false
$files = foreach ($path in $Paths) {
  if (Test-Path -LiteralPath $path -PathType Container) {
    $found = @(Get-ChildItem -LiteralPath $path -Recurse -File -Force | Where-Object Extension -in '.exe', '.dll')
    if ($found) {
      $found.FullName
    } else {
      Write-Host "::error::No program in $path"
      $failed = $true
    }
  } else {
    $path
  }
}
foreach ($file in $files) {
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  $name = Split-Path -Leaf $file
  $problem = $null
  if ($signature.Status -in 'NotSigned', 'HashMismatch', 'NotSupportedFileFormat' -or -not $signature.SignerCertificate) {
    $problem = "has no intact signature ($($signature.Status))"
  } elseif ($Trusted -and $signature.Status -ne 'Valid') {
    $problem = "has a signature Windows does not accept: $($signature.StatusMessage)"
  } elseif ($Trusted -and $signature.SignerCertificate.Subject -notmatch '(^|, )O=SignPath Foundation(,|$)') {
    $problem = "is signed by $($signature.SignerCertificate.Subject)"
  } elseif ($Trusted -and -not $signature.TimeStamperCertificate) {
    $problem = 'has a signature without a timestamp'
  }
  if ($problem) {
    Write-Output "::error::$name $problem"
    $failed = $true
  } else {
    Write-Output "${name}: signed by $($signature.SignerCertificate.Subject)"
  }
}
if ($failed) { exit 1 }
