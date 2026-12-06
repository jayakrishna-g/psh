<#
.SYNOPSIS
    Fallback test runner for the harness suite.

.DESCRIPTION
    Runs the per-case Pester files with whichever framework is available:

      * Pester, via `Invoke-Pester`, when it is installed; or
      * the bundled minimal framework in `lib/CairnlyTestFramework.psm1`, which
        defines the same `Describe` / `It` / `Should` surface so the case files
        run unmodified where Pester (and PowerShellGet) are absent.

    Every case is also runnable on its own:

        Invoke-Pester -Path .\cases\A01_TruncatedSseStream.Tests.ps1

.PARAMETER Case
    One or more case file names or globs, e.g. `A01*` or `A01_TruncatedSseStream.Tests.ps1`.
.PARAMETER Path
    Directory holding the case files. Defaults to `..\cases` relative to this script.
.PARAMETER PassThru
    Return the summary object in addition to printing it.
.EXAMPLE
    .\Invoke-HarnessTests.ps1
.EXAMPLE
    .\Invoke-HarnessTests.ps1 -Case 'A*'
#>

[CmdletBinding()]
param(
    [string[]]$Case = @('*'),
    [string]$Path,
    [switch]$PassThru
)

Set-StrictMode -Version Latest

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Path) { $Path = Join-Path $here 'cases' }
$Path = (Resolve-Path -LiteralPath $Path).Path

Import-Module (Join-Path $here 'lib\CairnlyHarnessTestKit.psm1') -Force
Import-Module (Join-Path $here 'lib\CairnlyTestFramework.psm1') -Force

$framework = if (Test-CairnlyPesterAvailable) { 'Pester' } else { 'bundled fallback' }

$files = @()
foreach ($pattern in $Case) {
    # `"$pattern.Tests.ps1"` would be read as a property access; brace the name.
    $needle = if ($pattern -match '[\*\?]') { $pattern } else { "${pattern}*" }
    $matches = Get-ChildItem -LiteralPath $Path -Filter '*.Tests.ps1' |
        Where-Object { $_.Name -like $needle }
    foreach ($match in $matches) { $files += $match.FullName }
}
$files = @($files | Sort-Object -Unique)

if ($files.Count -eq 0) {
    Write-Error "No case files matched: $($Case -join ', ') under $Path"
    exit 2
}

Write-Host "Harness / SGLang fault-injection suite"
Write-Host "  framework : $framework"
Write-Host "  cases     : $($files.Count)"
Write-Host ''

$totals = [pscustomobject]@{ Total = 0; Passed = 0; Failed = 0; Skipped = 0 }
$failedFiles = @()

foreach ($file in $files) {
    $name = Split-Path -Leaf $file
    Write-Host "--- $name"
    $summary = Invoke-Pester -Path $file -PassThru
    $totals.Total += $summary.Total
    $totals.Passed += $summary.Passed
    $totals.Failed += $summary.Failed
    $totals.Skipped += $summary.Skipped
    foreach ($result in @($summary.Results)) {
        $mark = switch ($result.Result) {
            'Passed' { '  [PASS]' }
            'Failed' { '  [FAIL]' }
            'Skipped' { '  [SKIP]' }
            default { '  [????]' }
        }
        Write-Host "$mark $($result.Name)"
        if ($result.Result -eq 'Failed') { Write-Host "         $($result.Message)" }
        elseif ($result.Result -eq 'Skipped' -and $result.Message) { Write-Host "         $($result.Message)" }
    }
    if ($summary.Failed -gt 0) { $failedFiles += $name }
    Write-Host ''
}

Write-Host '=' * 70
Write-Host ("TOTAL  tests: {0}  passed: {1}  failed: {2}  skipped: {3}" -f `
    $totals.Total, $totals.Passed, $totals.Failed, $totals.Skipped)
if ($failedFiles.Count -gt 0) {
    Write-Host "Failing cases: $($failedFiles -join ', ')"
}

$result = [pscustomobject]@{
    Framework = $framework
    Totals    = $totals
    Failing   = $failedFiles
    Files     = $files
}

if ($PassThru) { return $result }
if ($totals.Failed -gt 0) { exit 1 }
exit 0
