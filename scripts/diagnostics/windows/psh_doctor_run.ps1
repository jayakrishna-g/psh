<#
.SYNOPSIS
    Run one psh Windows diagnostics scenario and keep a transcript of it.

.DESCRIPTION
    The launcher behind psh_doctor_diagnose.cmd, psh_doctor_fix.cmd and
    psh_doctor_restart.cmd. It can be run by hand, but the three .cmd files next
    to it are what the installer puts in front of the user.

    Every run:

      1. Creates %TEMP%\psh-doctor-<yyyyMMdd-HHmmss>\ and transcribes the whole
         console session into session.log there.
      2. Runs psh-doctor.ps1 - or psh-fix.ps1 for the restart scenario - with the
         variant this package was built for, and with -OutputDirectory aimed at
         the same folder, so report.txt and the collected logs land beside the
         transcript. The redacted bundle psh-doctor.ps1 writes is a sibling of
         that folder, not a child of it, and it leaves session.log out: this
         launcher is still writing that file for the whole run, so the transcript
         stays in the folder while the bundle carries the report and the logs.
      3. Removes sessions under %TEMP% older than seven days: both the folders and
         the bundles written beside them.
      4. Prints where the log went, then exits 0 whatever the scenario found. A
         doctor run that reports failures is a normal result, not a launcher
         error, and the window has to stay open long enough to be read.

    A transcript is used deliberately, instead of Tee-Object or a pipeline.
    psh-doctor.ps1 -Fix asks for a yes on every fix with Read-Host, and piping
    that output turns the prompt into an instant default no - the diagnostics
    README calls this out under "Prompts scroll past without waiting".

    Nothing here asks for UAC, and the restart scenario must not be elevated: an
    elevated shell hands psh an administrator token, which the packet filter
    refuses on the machines this tool exists for.

.PARAMETER Scenario
    diagnose  psh-doctor.ps1 -CollectLogs. Reads and reports, changes nothing.
    fix       psh-doctor.ps1 -Fix -CollectLogs. Asks before each repair.
    restart   psh-fix.ps1. Restarts psh until its runtime reaches the network.
    stop      psh-fix.ps1 -StopOnly. Stops psh's processes and exits; no relaunch.
              Deliberately not in the Help menu: a folder convenience only.

.PARAMETER Variant
    prod, beta, nightly or dev. Defaults to PSH_DOCTOR_VARIANT, which variant.cmd sets and
    the packaging step writes for the variant being built. There is deliberately
    no built-in default: psh-fix.ps1 defaults to beta, so a prod package that
    passed nothing would restart pshBeta instead.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\psh_doctor_run.ps1 -Scenario diagnose -Variant prod
#>
#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('diagnose', 'fix', 'restart', 'stop')]
    [string] $Scenario,

    [string] $Variant
)

$ErrorActionPreference = 'Stop'

$validVariants = @('prod', 'beta', 'nightly', 'dev')
$sessionPrefix = 'psh-doctor-'
# Two things share this name: the session folder, and the "<folder>.zip" bundle
# psh-doctor.ps1 writes beside it rather than inside it. Both are matched on the
# full stem, because the prefix alone is not enough - psh-doctor.ps1 names its own
# default output folder the same way, and a manual run leaves the same pair behind.
$sessionPattern = '^psh-doctor-\d{8}-\d{6}$'
$sessionKeepDays = 7

# ── Which build is this, and what does the scenario run? ─────────────────────

$variantToUse = if ($Variant) { $Variant } else { $env:PSH_DOCTOR_VARIANT }
if ($variantToUse -notin $validVariants) {
    Write-Host ''
    Write-Host '  psh Doctor cannot tell which build this is.' -ForegroundColor Red
    Write-Host ('  PSH_DOCTOR_VARIANT should be one of: {0}' -f ($validVariants -join ', '))
    Write-Host '  Start one of the psh_doctor_*.cmd files in this folder, or pass -Variant.'
    exit 1
}

$tempRoot = if ($env:TEMP) { $env:TEMP } else { [IO.Path]::GetTempPath() }
$logDir = Join-Path $tempRoot ('{0}{1}' -f $sessionPrefix, (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

$doctorScript = Join-Path $PSScriptRoot 'psh-doctor.ps1'
$fixScript = Join-Path $PSScriptRoot 'psh-fix.ps1'

switch ($Scenario) {
    'diagnose' {
        $title = 'Collect diagnostics'
        $target = $doctorScript
        $targetArgs = @{ Variant = $variantToUse; CollectLogs = $true; OutputDirectory = $logDir }
        $hint = 'Read the Root causes section above first: it keeps only the findings that explain something.'
    }
    'fix' {
        $title = 'Diagnose and fix'
        $target = $doctorScript
        $targetArgs = @{ Variant = $variantToUse; Fix = $true; CollectLogs = $true; OutputDirectory = $logDir }
        $hint = 'Some fixes change machine-wide settings and are skipped in a normal window. To include them, right-click psh_doctor_fix.cmd, choose "Run as administrator", and run the diagnosis again to confirm.'
    }
    'restart' {
        $title = 'Restart psh until it reaches the network'
        $target = $fixScript
        $targetArgs = @{ Variant = $variantToUse }
        $hint = 'This is a retry of a race, not a repair. If it gave up, run psh_doctor_diagnose.cmd for the full diagnosis.'
    }
    'stop' {
        $title = 'Stop psh'
        $target = $fixScript
        $targetArgs = @{ Variant = $variantToUse; StopOnly = $true }
        $hint = 'Start psh again the way you usually do when you want it back.'
    }
}

if (-not (Test-Path -LiteralPath $target)) {
    Write-Host ''
    Write-Host ('  {0} is missing from this folder, so there is nothing to run.' -f (Split-Path -Leaf $target)) -ForegroundColor Red
    Write-Host '  Reinstall psh to restore the diagnostics files.'
    exit 1
}

# ── Housekeeping: drop sessions nobody is going to look at any more ──────────
#
# A session leaves two things in %TEMP%: the folder this launcher fills, and the
# redacted bundle psh-doctor.ps1 writes beside it as "<folder>.zip". Matching only
# directories left every bundle behind for good, so both are swept here. A removal
# that fails (an archive the user still has open, a scanner holding a log) is not
# worth failing the run over.

function Remove-SessionArtifact {
    param([Parameter(Mandatory)] [System.IO.FileSystemInfo] $Item)
    try {
        if ($Item.PSIsContainer) {
            Remove-Item -LiteralPath $Item.FullName -Recurse -Force -ErrorAction Stop
        } else {
            Remove-Item -LiteralPath $Item.FullName -Force -ErrorAction Stop
        }
    } catch {
        Write-Verbose ('could not remove {0}: {1}' -f $Item.FullName, $_.Exception.Message)
    }
}

$cutoff = (Get-Date).AddDays(-$sessionKeepDays)

foreach ($old in @(Get-ChildItem -LiteralPath $tempRoot -Directory -Filter 'psh-doctor-*' -ErrorAction SilentlyContinue)) {
    if ($old.Name -notmatch $sessionPattern) { continue }
    if ($old.LastWriteTime -ge $cutoff) { continue }
    Remove-SessionArtifact -Item $old
}

foreach ($bundle in @(Get-ChildItem -LiteralPath $tempRoot -File -Filter 'psh-doctor-*.zip' -ErrorAction SilentlyContinue)) {
    # BaseName drops the extension, so the same pattern matches "<stem>.zip".
    if ($bundle.BaseName -notmatch $sessionPattern) { continue }
    if ($bundle.LastWriteTime -ge $cutoff) { continue }
    Remove-SessionArtifact -Item $bundle
}

# ── Run the scenario under a transcript ──────────────────────────────────────

$transcriptPath = Join-Path $logDir 'session.log'
$transcribing = $false
try {
    Start-Transcript -Path $transcriptPath | Out-Null
    $transcribing = $true
} catch {
    Write-Host ('  Could not start the session transcript: {0}' -f $_.Exception.Message) -ForegroundColor Yellow
}

$targetExit = 0
try {
    Write-Host ''
    Write-Host '  psh Doctor' -ForegroundColor White
    Write-Host ('  {0}  ({1})' -f $title, $variantToUse) -ForegroundColor DarkGray
    Write-Host ('  {0}' -f (Split-Path -Leaf $target)) -ForegroundColor DarkGray
    Write-Host ''

    & $target @targetArgs

    # Both target scripts end in an explicit `exit`, which sets $LASTEXITCODE in
    # the caller. Read it before assigning anything to it: a local assignment
    # here would shadow the global the callee wrote to.
    $targetExit = $LASTEXITCODE
    if ($null -eq $targetExit) { $targetExit = if ($?) { 0 } else { 1 } }
} catch {
    Write-Host ''
    Write-Host ('  The scenario stopped with an error: {0}' -f $_.Exception.Message) -ForegroundColor Red
    $targetExit = 1
} finally {
    # Printed before the transcript stops so the log ends with the same summary
    # the user read on screen.
    $colour = if ($targetExit -eq 0) { 'Green' } else { 'Yellow' }
    Write-Host ''
    Write-Host ('  {0} finished with exit code {1}.' -f $title, $targetExit) -ForegroundColor $colour
    Write-Host ('  {0}' -f $hint)
    Write-Host ''
    Write-Host ('  Session log: {0}' -f $logDir) -ForegroundColor White
    Write-Host '  Attach that folder - the report and the session log - to the support ticket.'
    if ($transcribing) {
        try { Stop-Transcript | Out-Null } catch { }
    }
}

# Always 0. The scenario's own exit code is reported above; passing it on would
# only make the .cmd treat a normal "failures were found" run as a launcher
# failure and print a second, misleading message.
exit 0
