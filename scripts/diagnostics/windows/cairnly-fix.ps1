<#
.SYNOPSIS
    Restart Cairnly until it can actually reach the network.

.DESCRIPTION
    This is the loop that works, and nothing else. It stops Cairnly and its runtime
    daemon, starts Cairnly again, and then checks two things before believing it:
    the daemon says it reached the gateway, and the app's own log does not
    report a refusal. If either fails it tries again.

    It is a retry, not a repair. On affected machines a packet filter decides
    per process, at creation, whether that process gets network - so a launch
    either wins or loses, and losing twice in a row is normal. The permanent
    fix is an allow rule in whatever owns that filter (ESET, on the machine
    this was written for) covering both CairnlyBeta.exe and the runtime's
    python.exe. Run cairnly-doctor.ps1 for that diagnosis; this script only gets
    you working again.

    Exit codes: 0 once a launch is verified, 1 when none was (or the executable
    could not be found), 2 when this shell is elevated - it cleans up but
    deliberately does not relaunch.

.PARAMETER Variant
    Which install: beta (default), prod or dev.

.PARAMETER Attempts
    How many launches to try before giving up. Default 5.

.PARAMETER WaitSeconds
    How long to wait after each launch for the runtime and the app to report
    their verdict. Default 50.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\cairnly-fix.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\cairnly-fix.ps1 -Variant prod -Attempts 10 -WaitSeconds 60

.NOTES
    Do not run this elevated. An elevated shell hands Cairnly an administrator
    token, and on affected machines the filter refuses the elevated process
    every single time. If it detects elevation it will clean up but refuse to
    launch, because a Cairnly started from here would inherit that token.
#>
[CmdletBinding()]
param(
    [ValidateSet('prod', 'beta', 'nightly', 'dev')]
    [string] $Variant = 'beta',
    [ValidateRange(1, 20)]
    [int]    $Attempts = 5,
    [ValidateRange(10, 300)]
    [int]    $WaitSeconds = 50,
    # Stop this variant's processes and exit; do not relaunch. The stop entry
    # runs this: a clean baseline before a diagnosis, or a manual upgrade,
    # without the restart loop. Not in the Help menu on purpose.
    [switch] $StopOnly
)

$ErrorActionPreference = 'Stop'

$appName = @{ prod = 'Cairnly'; beta = 'CairnlyBeta'; nightly = 'Cairnly Nightly'; dev = 'Cairnly Dev' }[$Variant]
$dataDir = @{ prod = 'cairnly'; beta = 'cairnly-beta'; nightly = 'cairnly-nightly'; dev = 'cairnly-dev' }[$Variant]
$cairnlyHome = Join-Path $env:USERPROFILE ".$dataDir"
$logPath = Join-Path $cairnlyHome 'logs\desktop\main.log'
$instances = Join-Path $cairnlyHome 'runtime\instances'

$elevated = ([Security.Principal.WindowsPrincipal] `
    [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)

# The executable: from the running app if it is up, otherwise from the install.
function Get-CairnlyExe {
    $running = Get-CimInstance Win32_Process -Filter "Name='$appName.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath } | Select-Object -First 1
    if ($running) { return $running.ExecutablePath }
    $programs = Join-Path $env:LOCALAPPDATA 'Programs'
    $found = Get-ChildItem $programs -Directory -Filter 'cairnly-desktop-client*' -ErrorAction SilentlyContinue |
        ForEach-Object { Join-Path $_.FullName "$appName.exe" } |
        Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    return $found
}

# Everything to stop. Matched on image name and on the pid each runtime lock
# records, because Windows hides the path and command line of a process that
# outranks this one - which is exactly how an elevated Cairnly goes unnoticed.
function Get-CairnlyProcess {
    $lockPids = @(Get-ChildItem $instances -Recurse -Filter runtime.lock -ErrorAction SilentlyContinue |
        ForEach-Object { try { (Get-Content $_.FullName -Raw | ConvertFrom-Json).pid } catch { $null } } |
        Where-Object { $_ })
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.Name -eq "$appName.exe" -or
        ($lockPids -contains [int] $_.ProcessId) -or
        ($_.Name -match '^(python|pythonw|runtime)\.exe$' -and $_.ExecutablePath -match "(?i)\\\.$dataDir\\")
    }
}

# The runtime's own answer, from the newest lock.
function Test-RuntimeReachesNetwork {
    $lock = Get-ChildItem $instances -Recurse -Filter runtime.lock -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $lock) { return $null }
    try { $port = (Get-Content $lock.FullName -Raw | ConvertFrom-Json).port } catch { return $null }
    try {
        $body = (Invoke-WebRequest "http://127.0.0.1:$port/health" -UseBasicParsing -TimeoutSec 5).Content | ConvertFrom-Json
        return [pscustomobject]@{ Port = $port; Ok = [bool] $body.gateway_reachable }
    } catch { return $null }
}

# The app's own answer, for its current launch only. The filter judges the app
# and the daemon separately, so a healthy daemon behind a refused app is a Cairnly
# that opens and cannot load a model.
function Get-AppVerdict {
    if (-not (Test-Path -LiteralPath $logPath)) { return 'unknown' }
    $lines = Get-Content $logPath -Tail 400 -ErrorAction SilentlyContinue
    $start = 0
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match 'configured app identity') { $start = $i }
    }
    $verdict = 'unknown'
    for ($i = $start; $i -lt $lines.Count; $i++) {
        $line = $lines[$i]
        if ($line -match 'ERR_NETWORK_ACCESS_DENIED' -or
            $line -match 'LLM registry still empty' -or
            $line -match 'reachability changed:\s*true') { $verdict = 'denied' }
        elseif ($line -match 'diagnosis changed:.*reachable') { $verdict = 'healthy' }
    }
    return $verdict
}

$exe = Get-CairnlyExe
if (-not $exe) {
    Write-Host "Cannot find $appName.exe. Is the $Variant build installed?" -ForegroundColor Red
    exit 1
}
Write-Host "app: $exe" -ForegroundColor Gray

for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
    Write-Host ""
    if ($StopOnly) {
        Write-Host "stop" -ForegroundColor Cyan
    } else {
        Write-Host "attempt $attempt of $Attempts" -ForegroundColor Cyan
    }

    $stopped = 0
    $refused = @()
    foreach ($process in @(Get-CairnlyProcess)) {
        try { Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop; $stopped++ }
        catch {
            # Already gone counts as stopped. Killing the Electron main takes
            # its renderers and the runtime with it, so by the time this loop
            # reaches them the enumeration is a moment out of date. Treating
            # that as a refusal reported "running as administrator" over
            # processes that had simply exited, and then gave up.
            if (-not (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue)) { $stopped++; continue }
            $refused += "pid $($process.ProcessId) $($process.Name)"
        }
    }
    Write-Host "  stopped $stopped process(es)"

    if ($refused.Count -gt 0) {
        Write-Host "  cannot stop (running as administrator): $($refused -join ', ')" -ForegroundColor Yellow

        # An un-stoppable app process is fatal: Electron's single-instance lock
        # means the relaunch would just hand off to the broken one.
        if ($refused -match "$appName\.exe") {
            Write-Host "  Cairnly itself is elevated. Quit it from its window or tray, then run this again." -ForegroundColor Red
            exit 1
        }

        if ($StopOnly) {
            # No launch follows that would reattach to a stubborn daemon, so the
            # lock is left alone: dropping it is what makes the next launch start
            # a fresh runtime, and that decision belongs to whoever runs the
            # restart entry next.
            Write-Host "  Nothing else was changed." -ForegroundColor Yellow
            exit 1
        }

        # An un-stoppable daemon is survivable: drop the lock naming it so the
        # new app cannot reattach to it and inherit its broken networking. The
        # orphan keeps its own port and is ignored.
        foreach ($lock in @(Get-ChildItem $instances -Recurse -Filter runtime.lock -ErrorAction SilentlyContinue)) {
            $lockPid = try { (Get-Content $lock.FullName -Raw | ConvertFrom-Json).pid } catch { $null }
            if ($lockPid -and ($refused -match "pid $lockPid")) {
                Remove-Item -LiteralPath $lock.FullName -Force -ErrorAction SilentlyContinue
                Write-Host "  removed its lock so the new Cairnly starts a fresh runtime" -ForegroundColor Gray
            }
        }
    }

    if ($StopOnly) {
        Write-Host ""
        Write-Host "Cairnly is stopped." -ForegroundColor Green
        exit 0
    }

    Start-Sleep -Seconds 8

    if ($elevated) {
        Write-Host "  Stopped everything, but NOT relaunching: this shell is elevated and Cairnly" -ForegroundColor Yellow
        Write-Host "  would inherit an administrator token, which is refused the network." -ForegroundColor Yellow
        Write-Host "  Start Cairnly normally from the Start menu now." -ForegroundColor Yellow
        exit 2
    }

    # Cairnly is Electron, and Electron on Windows attaches to the console it was
    # started from unless told not to. Launched from here, that console is the
    # diagnostics window the launcher keeps open for the user to read - so Cairnly
    # would join its process group, close when the window is closed (its child
    # processes die with STATUS_CONTROL_C_EXIT, 0xC000013A), and hold the
    # window open past the launcher's "press any key". Opt out once, before any
    # launch, so the app is independent of this window.
    $env:ELECTRON_NO_ATTACH_CONSOLE = '1'
    Start-Process -FilePath $exe
    Write-Host "  relaunched; waiting ${WaitSeconds}s"
    Start-Sleep -Seconds $WaitSeconds

    $runtime = Test-RuntimeReachesNetwork
    $app = Get-AppVerdict
    $runtimeText = if ($runtime) { "port $($runtime.Port) ok=$($runtime.Ok)" } else { 'no answer' }
    Write-Host "  runtime: $runtimeText   app: $app"

    if ($runtime -and $runtime.Ok -and $app -ne 'denied') {
        Write-Host ""
        Write-Host "Cairnly is working." -ForegroundColor Green
        exit 0
    }
}

Write-Host ""
Write-Host "Gave up after $Attempts launches." -ForegroundColor Red
Write-Host "Each launch is judged independently by a packet filter, so this can happen." -ForegroundColor Gray
Write-Host "Run cairnly-doctor.ps1 to identify the filter and its owner - the lasting fix is" -ForegroundColor Gray
Write-Host "an allow rule there for $appName.exe and the runtime's python.exe." -ForegroundColor Gray
exit 1
