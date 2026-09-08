# Run with Windows PowerShell 5.1 to exercise native stderr handling.
# powershell -NoProfile -File scripts/build-android.test.ps1
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Load only the dependency probe, without starting a build or touching devices.
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(
  (Join-Path $PSScriptRoot 'build-android.ps1'), [ref]$null, [ref]$parseErrors
)
if ($parseErrors.Count) { throw 'Android build script has syntax errors' }
$probe = $ast.Find({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-NpmDependencies'
}, $true)
if (-not $probe) { throw 'Dependency probe not found' }
. ([scriptblock]::Create($probe.Extent.Text))

# A native process writes an npm-style warning, including when it succeeds.
function npm.cmd {
  & node.exe -e "process.stderr.write('npm warn Unknown env config\n'); process.exit($script:dependencyExit)"
}

$script:dependencyExit = 0
if (-not (Test-NpmDependencies '.')) { throw 'An npm warning must not invalidate a successful dependency check' }
if ($ErrorActionPreference -ne 'Stop') { throw 'Error handling was not restored' }

$script:dependencyExit = 1
if (Test-NpmDependencies '.') { throw 'A failed npm dependency check must request dependency installation' }
if ($ErrorActionPreference -ne 'Stop') { throw 'Error handling was not restored after a failed probe' }

Write-Output 'PASS: npm warnings are nonfatal, failed checks are detected, and error handling is restored.'
