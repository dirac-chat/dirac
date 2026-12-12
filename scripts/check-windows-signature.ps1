# Windows' own word on the signatures of a release's programs (release.yml).
#   check-windows-signature.ps1 -Trusted:$true <files>
# With -Trusted, as for a release: a certificate Windows trusts, issued to SignPath
# Foundation, and a timestamp, without which the signature would end with the certificate.
# Without it, as for a rehearsal with SignPath's test certificate: an intact signature.
param(
  [switch]$Trusted,
  [Parameter(Mandatory, ValueFromRemainingArguments)][string[]]$Files
)
$ErrorActionPreference = 'Stop'
$failed = $false
foreach ($file in $Files) {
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
