<#
.SYNOPSIS
    Offline Windows diagnostics for the Cairnly desktop app and its local runtime.

.DESCRIPTION
    Answers one question — "why is Cairnly not working on this machine?" — using only
    what Windows already ships. Nothing is downloaded to run it and no package
    manager is invoked, with one exception: the fix that installs the VC++
    redistributable uses winget, and only after you approve it. Every network
    call is a measurement rather than a dependency, so the script is useful on
    the locked-down machines where Cairnly fails most often.

    It checks, in order:

      1. Environment: which variants are installed and where they keep their
         data, free space, CAIRNLY_* and proxy overrides, long-path support, the
         processes that are running, orphaned runtime daemons, and the network
         variables this script was handed and therefore passes on.
      2. Network reachability and latency: ICMP loss, jitter and round-trip
         times, TCP handshake time to 443, DNS resolution, then proxy
         configuration, TLS interception and clock skew.
      3. The ports Cairnly actually uses, read from the runtime lock files: reserved
         port ranges, the dynamic port range, firewall rules, port proxies and
         squatters, followed by the runtime's own /health and /ready endpoints.
      4. Runtime egress contrast: what the running daemon can reach versus what
         this script reached over the same link, and what the daemon's own
         python.exe reaches when it is started fresh.
      5. Desktop network errors: the Chromium error codes the app logged during
         its current launch.
      6. Who refused the connection: the Windows Filtering Platform's own drop
         log, naming the filter and, where the dump allows it, the product that
         owns it.
      7. Access denied (WinError 5) and file locks: a delete/replace probe over
         every database file, sidecar and lock, the holder resolved through the
         Restart Manager API, ACLs, Controlled Folder Access, security-software
         and event-log evidence, and the VC++ runtime DLLs the runtime's
         compiled extensions link against — whose absence only surfaces on
         first install as a migration failure.
      8. Root causes: the findings above correlated into a ranked list, each
         with a cause and a remedy.
      9. Mitigations for what can be repaired, then the report and the log
         bundle.

    Findings are correlated into ranked root causes. Each fix is described
    before it runs and needs an explicit yes (or -Yes for unattended repair).
    Whatever is left unfixed is packaged into a redacted zip for upload.

    -RestartUntilHealthy skips all of the above: it stops Cairnly and its runtime
    daemon, relaunches the app and verifies the result, retrying until both the
    runtime and the app report that they can reach the network.

.PARAMETER Variant
    Which install to inspect: prod, beta, nightly, dev, or all (default).

.PARAMETER Fix
    Offer mitigations for the root causes found. Each one still prompts.

.PARAMETER Yes
    Answer yes to every mitigation prompt. Only meaningful with -Fix.

.PARAMETER CollectLogs
    Always write the diagnostic bundle, even when nothing failed.

.PARAMETER OutputDirectory
    Where the report and bundle are written. Defaults to a timestamped folder
    under %TEMP%.

.PARAMETER PingCount
    Echo requests per target. Default 10.

.PARAMETER RestartRetries
    Further restart attempts to make when the relaunched daemon still cannot
    reach the network. Default 1, so 4 means five launches in all.

.PARAMETER RestartWaitSeconds
    How long to wait after each relaunch for the new daemon's verdict.
    Default 45.

.PARAMETER RestartBackoffSeconds
    How long to pause between restart attempts. Default 120, because the block
    clears on its own timescale rather than the script's. 0 retries immediately.

.PARAMETER WfpDump
    Path to a "netsh wfp show netevents" dump taken elsewhere, parsed instead of
    collecting one (which needs elevation).

.PARAMETER WfpFilterDump
    Path to a "netsh wfp show filters" dump, used to name the product that owns
    the filter.

.PARAMETER RestartUntilHealthy
    Skip the diagnosis: stop Cairnly and every runtime daemon, relaunch the app and
    verify that both the runtime and the app can reach the network, retrying
    until they can. Exits 0 only on a verified success.

.PARAMETER SkipNetwork
    Run only the local checks. Use on a machine with no connectivity at all.

.PARAMETER Json
    Also write the findings as JSON for machine consumption.

.PARAMETER SelfTest
    Run the built-in assertions over the pure helpers and exit. It changes
    nothing that outlives the run and touches no user data, though it does read
    the host process image and ntdll and writes one temporary file it removes.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -Fix

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\cairnly-doctor.ps1 -SkipNetwork -CollectLogs
#>

#Requires -Version 5.1

[CmdletBinding()]
param(
    [ValidateSet('prod', 'beta', 'nightly', 'dev', 'all')]
    [string] $Variant = 'all',
    [switch] $Fix,
    [switch] $Yes,
    [switch] $CollectLogs,
    [string] $OutputDirectory,
    [ValidateRange(1, 100)]
    [int]    $PingCount = 10,
    [ValidateRange(0, 10)]
    [int]    $RestartRetries = 1,
    [ValidateRange(5, 600)]
    [int]    $RestartWaitSeconds = 45,
    [ValidateRange(0, 3600)]
    [int]    $RestartBackoffSeconds = 120,
    [string] $WfpDump,
    [string] $WfpFilterDump,
    [switch] $RestartUntilHealthy,
    [switch] $SkipNetwork,
    [switch] $Json,
    [switch] $SelfTest
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

# ═══════════════════════════════════════════════════════════════════════════
#  Constants — what Cairnly is, from the runtime's own settings and infra-urls
# ═══════════════════════════════════════════════════════════════════════════

# Mirrors apps/runtime/local_runtime/settings.py (_BUILTIN_VARIANTS)
# and apps/desktop/src/main/app/identity.ts. Nightly never had a
# pre-identity install, so it has no legacy userData dir to migrate from.
$script:Variants = @(
    [pscustomobject]@{ Name = 'prod';    AppName = 'Cairnly';         DataDir = 'cairnly';         RuntimeCommand = 'cairnly-local-runtime';         LegacyUserData = 'cairnly-desktop-client' }
    [pscustomobject]@{ Name = 'beta';    AppName = 'CairnlyBeta';     DataDir = 'cairnly-beta';     RuntimeCommand = 'cairnly-local-runtime-beta';     LegacyUserData = 'Cairnly Beta' }
    [pscustomobject]@{ Name = 'nightly'; AppName = 'Cairnly Nightly'; DataDir = 'cairnly-nightly';  RuntimeCommand = 'cairnly-local-runtime-nightly'; LegacyUserData = $null }
    [pscustomobject]@{ Name = 'dev';     AppName = 'Cairnly Dev';     DataDir = 'cairnly-dev';      RuntimeCommand = 'cairnly-local-runtime-dev';      LegacyUserData = $null }
)

# From infra-urls.cjs and runtime/local_runtime/network/connectivity.py.
# Each host and port can be overridden for a self-hosted deployment.
function Get-DoctorSetting([string]$Name, $Default) {
    $value = [Environment]::GetEnvironmentVariable($Name)
    if ([string]::IsNullOrWhiteSpace($value)) { return $Default }
    return $value
}
$script:ServiceTargets = @(
    [pscustomobject]@{ Name = 'gateway';  Host = (Get-DoctorSetting 'CAIRNLY_DOCTOR_GATEWAY_HOST' 'localhost');  Port = [int](Get-DoctorSetting 'CAIRNLY_DOCTOR_GATEWAY_PORT' 8000);  Why = 'Model execution. Chat cannot run without it.' }
    [pscustomobject]@{ Name = 'registry'; Host = (Get-DoctorSetting 'CAIRNLY_DOCTOR_REGISTRY_HOST' 'localhost'); Port = [int](Get-DoctorSetting 'CAIRNLY_DOCTOR_REGISTRY_PORT' 8001); Why = 'Service discovery.' }
    [pscustomobject]@{ Name = 'web';      Host = (Get-DoctorSetting 'CAIRNLY_DOCTOR_WEB_HOST' 'localhost');      Port = [int](Get-DoctorSetting 'CAIRNLY_DOCTOR_WEB_PORT' 3000);      Why = 'Web client and marketplace assets.' }
    [pscustomobject]@{ Name = 'internet'; Host = (Get-DoctorSetting 'CAIRNLY_DOCTOR_INTERNET_HOST' 'pypi.org');   Port = 443; Why = 'Public-internet probe and the package index for optional features.' }
    [pscustomobject]@{ Name = 'gitlab';   Host = (Get-DoctorSetting 'CAIRNLY_DOCTOR_GITLAB_HOST' 'gitlab.com');   Port = 443; Why = 'MR Hub and skill installs.' }
)

# Fixed ports Cairnly or its development stack binds. Everything else is ephemeral
# and discovered from the runtime lock files.
$script:WellKnownPorts = @(
    [pscustomobject]@{ Port = 54321; Why = 'Attached-mode local runtime (npm run dev:runtime:attached).' }
    [pscustomobject]@{ Port = 5173;  Why = 'Vite dev server for the desktop renderer.' }
    [pscustomobject]@{ Port = 8003;  Why = 'Local MR Hub service in development.' }
    [pscustomobject]@{ Port = 27018; Why = 'Local MongoDB used by MR Hub in development.' }
)

$script:CairnlyProcessNames = @(
    'Cairnly', 'CairnlyBeta', 'Cairnly Dev', 'cairnly-local-runtime', 'cairnly-local-runtime-beta',
    'cairnly-local-runtime-dev', 'cairnly', 'python', 'pythonw', 'node', 'electron', 'uv'
)

# The binary extensions the runtime's Python needs beyond what CPython itself
# links against. greenlet's _greenlet.pyd carries a C++ dependency on
# vcruntime140_1.dll that python312.dll does not have: the runtime daemon starts
# and serves /health fine without it, and only the first database migration dies
# with "DLL load failed while importing _greenlet". So a machine can look
# healthy and still be one missing redist away from a first-install failure.
# Traced to a real case: 26.903.3 on a clean Windows 10 Home machine, 2026-09-08.
$script:VcruntimeDlls = @('vcruntime140.dll', 'vcruntime140_1.dll')

$script:StartedAt = Get-Date
# Kept for the double-dash guard: by the time Invoke-Main runs, $MyInvocation
# describes the function call rather than the command the user typed.
$script:RawInvocation = [string] $MyInvocation.Line
$script:Findings = New-Object System.Collections.ArrayList
$script:Mitigations = New-Object System.Collections.ArrayList
$script:Artifacts = New-Object System.Collections.ArrayList
$script:Facts = [ordered]@{}

# The repairs -Fix offers, in the order they run. The only list: Invoke-Mitigations
# executes it, so a repair defined but absent from here is dead code — and the
# damaged-image rebuild is worth nothing to the user if it is never offered.
$script:RepairSequence = @(
    'Repair-StaleLock'
    'Stop-OrphanRuntime'
    'Restart-CairnlyDesktop'
    'Repair-LockedFile'
    'Repair-PortReservation'
    'Repair-DataDirectoryPermission'
    'Repair-MissingVcruntime'
    'Repair-RuntimeImage'
    'Add-DefenderExclusion'
    'Add-ProxyBypass'
)

# Cairnly is Electron, and Electron on Windows attaches to the console it was
# started from unless told not to. Every app launch in this script (-Fix's
# restart mitigation, and -RestartUntilHealthy) happens inside the diagnostics
# console, so without this Cairnly joins that console's process group and dies when
# the window is closed. Set once here, before any launch, so no launch path can
# forget it. ELECTRON_NO_ATTACH_CONSOLE is Electron's documented Windows opt-out.
$env:ELECTRON_NO_ATTACH_CONSOLE = '1'

# ═══════════════════════════════════════════════════════════════════════════
#  Pure helpers — no system access, covered by -SelfTest
# ═══════════════════════════════════════════════════════════════════════════

function Get-PingStatistic {
    <#
      Latency statistics from a list of round-trip times.

      Loss is computed against attempts rather than replies, because a target
      that answers three of ten pings is the interesting case: the average of
      those three looks healthy and says nothing.
    #>
    param(
        [int[]] $ResponseTimes = @(),
        [int]   $Attempts = 0
    )
    $replies = @($ResponseTimes | Where-Object { $null -ne $_ })
    if ($Attempts -le 0) { $Attempts = $replies.Count }
    $result = [ordered]@{
        Attempts = $Attempts
        Replies  = $replies.Count
        LossPct  = 0.0
        MinMs    = $null
        AvgMs    = $null
        MaxMs    = $null
        JitterMs = $null
    }
    if ($Attempts -gt 0) {
        $result.LossPct = [math]::Round((($Attempts - $replies.Count) / [double]$Attempts) * 100, 1)
    }
    if ($replies.Count -gt 0) {
        $measure = $replies | Measure-Object -Minimum -Maximum -Average
        $result.MinMs = [int] $measure.Minimum
        $result.MaxMs = [int] $measure.Maximum
        $result.AvgMs = [math]::Round($measure.Average, 1)
        if ($replies.Count -gt 1) {
            # Mean absolute deviation between consecutive samples: closer to what
            # a user feels than a standard deviation over the whole run.
            $deltas = @()
            for ($i = 1; $i -lt $replies.Count; $i++) {
                $deltas += [math]::Abs($replies[$i] - $replies[$i - 1])
            }
            $result.JitterMs = [math]::Round(($deltas | Measure-Object -Average).Average, 1)
        } else {
            $result.JitterMs = 0
        }
    }
    return [pscustomobject] $result
}

function ConvertTo-RedactedText {
    <#
      Strip credentials before anything leaves the machine.

      Mirrors the redaction the runtime applies to its own remote diagnostics
      (_redact_runtime_diagnostic in local_runtime/cli/runtime_logs.py): tokens are the one
      thing a support bundle must never carry.
    #>
    param([string] $Text)
    if ([string]::IsNullOrEmpty($Text)) { return $Text }
    $patterns = @(
        @{ Pattern = '(?i)("?(?:token|access_token|refresh_token|id_token|session_token|api[_-]?key|secret|password|passphrase)"?\s*[:=]\s*"?)([^"\s,;}]+)'; Replace = '${1}<redacted>' },
        @{ Pattern = '(?i)(authorization\s*:\s*bearer\s+)(\S+)'; Replace = '${1}<redacted>' },
        @{ Pattern = '(?i)\bglpat-[A-Za-z0-9_\-]{8,}'; Replace = '<redacted-gitlab-pat>' },
        @{ Pattern = '\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]+'; Replace = '<redacted-jwt>' },
        @{ Pattern = '(?i)\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b'; Replace = '<redacted-email>' },
        @{ Pattern = '(?i)(://[^/\s:@]+):([^/\s@]+)@'; Replace = '${1}:<redacted>@' }
    )
    $result = $Text
    foreach ($rule in $patterns) {
        $result = [regex]::Replace($result, $rule.Pattern, $rule.Replace)
    }
    return $result
}

function Test-DoubleDashSwitch {
    <#
      Whether the caller used a GNU-style "--switch".

      PowerShell neither binds those nor complains about them: "--fix" leaves
      $Fix false and the whole run silently becomes a read-only pass that looks
      like the fix did nothing. Two of those went unnoticed on 2026-09-09
      before the working spelling was found.
    #>
    param([string[]] $Arguments)

    foreach ($argument in @($Arguments)) {
        if ($argument -match '^--[A-Za-z]') { return $true }
    }
    return $false
}

function Select-OrphanRuntime {
    <#
      A runtime daemon is orphaned when its parent is gone AND it is not
      serving.

      The parent test alone is not enough. The desktop app spawns the runtime
      with --print-port-and-detach, so the parent of a perfectly healthy daemon
      has always exited. Reporting those as orphans sent -Fix on to offer
      killing the runtime the app was using.
    #>
    param([object[]] $Runtimes, [int[]] $LivePids, [hashtable] $ServingPids)

    $serving = $ServingPids
    if ($null -eq $serving) { $serving = @{} }
    return @(@($Runtimes) | Where-Object {
        $LivePids -notcontains $_.ParentId -and -not $serving.ContainsKey([int] $_.ProcessId)
    })
}

function Test-HolderIsServingDaemon {
    <#
      Whether every process holding a file is a daemon that is currently
      serving.

      A running runtime holds cairnly.db and its -wal and -shm sidecars open for
      its whole life. That blocks a migration only when the holder is some
      other process, so reporting it against the live daemon is three failures
      and a non-zero exit code on a machine with nothing wrong with it.
    #>
    param([object[]] $Holders, [hashtable] $ServingPids)

    $list = @($Holders)
    if ($list.Count -eq 0) { return $false }
    $serving = $ServingPids
    if ($null -eq $serving) { $serving = @{} }
    foreach ($holder in $list) {
        if (-not $serving.ContainsKey([int] $holder.ProcessId)) { return $false }
    }
    return $true
}

function Test-DaemonEgressHealthy {
    <#
      Whether a daemon's own /health says it can reach the network.

      Both halves matter. Empty probe reasons alone are not enough: a daemon
      that has only just started has not run its first probe and reports none,
      which would read as success barely a second after the relaunch that was
      supposed to be verified.
    #>
    param([hashtable] $Reasons, $GatewayReachable)

    if ($null -ne $Reasons -and $Reasons.Count -gt 0) { return $false }
    # A runtime too old to publish gateway_reachable is judged on reasons alone.
    if ($null -eq $GatewayReachable) { return $true }
    return [bool] $GatewayReachable
}

function Select-DesktopNetworkError {
    <#
      Chromium network errors in the desktop log, counted for the current app
      session only - the launch that is failing now, not last week's.
    #>
    param([string[]] $Lines)

    $lines = @($Lines)
    $start = 0
    for ($index = 0; $index -lt $lines.Count; $index++) {
        if ($lines[$index] -match 'configured app identity') { $start = $index }
    }

    $codes = @{}
    $stamp = $null
    for ($index = $start; $index -lt $lines.Count; $index++) {
        $line = [string] $lines[$index]
        if ($line -notmatch 'net::(ERR_[A-Z0-9_]+)') { continue }
        $code = $Matches[1]
        if (-not $codes.ContainsKey($code)) { $codes[$code] = 0 }
        $codes[$code] = $codes[$code] + 1
        if ($line -match '^\[([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9:.]+)\]') { $stamp = $Matches[1] }
    }
    return [pscustomobject]@{ Codes = $codes; LastSeen = $stamp; SessionLine = $start }
}

function Select-FreshProbeResult {
    <#
      Parse the fresh-process probe's tab-separated output.
    #>
    param([string[]] $Lines)

    $results = @()
    foreach ($line in @($Lines)) {
        $parts = ([string] $line) -split "`t"
        if ($parts.Count -lt 4) { continue }
        if ($parts[0] -ne 'PROBE') { continue }
        $milliseconds = 0
        [void] [int]::TryParse($parts[3], [ref] $milliseconds)
        $results += [pscustomobject]@{
            Target    = $parts[1]
            Connected = ($parts[2] -eq 'ok')
            Ms        = $milliseconds
        }
    }
    return @($results)
}

function Test-DenyWindowOpen {
    <#
      Whether a process born right now would be denied the network.

      The contrast the script draws about itself is weaker than it looks:
      powershell.exe is a signed in-box binary in System32, and proving *it*
      can reach a host says little about a runtime that lives under the user
      profile. This asks the sharper question - can a brand new process from
      the Cairnly install reach anything - and only answers yes when every target
      it tried refused it.
    #>
    param([object[]] $ProbeResults)

    $list = @($ProbeResults)
    if ($list.Count -eq 0) { return $false }
    foreach ($result in $list) {
        if ($result.Connected) { return $false }
    }
    return $true
}

function Select-InheritedNetworkVariable {
    <#
      The environment variables this script inherited that a client library
      would act on - and therefore the ones the app inherits if this script is
      what relaunches it.

      The README has claimed since the first version that proxy and CAIRNLY_
      overrides are checked. They were not. Only the machine-wide WinHTTP
      setting was, which is a different thing, and it is exactly the setting
      that reports "Direct access (no proxy server)" on a machine whose shell
      exports HTTPS_PROXY.
    #>
    param([hashtable] $Variables)

    $pattern = '(?i)^(https?_proxy|all_proxy|no_proxy|CAIRNLY_[A-Z0-9_]*|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|ELECTRON_[A-Z0-9_]*)$'
    $found = @()
    foreach ($entry in $Variables.GetEnumerator()) {
        if ([string] $entry.Key -notmatch $pattern) { continue }
        $found += [pscustomobject]@{ Name = [string] $entry.Key; Value = [string] $entry.Value }
    }
    return @($found | Sort-Object Name)
}

function Test-ProxyBypassesLoopback {
    <#
      Whether NO_PROXY spares the loopback address. Without it, every client
      that honours these variables sends its local-runtime traffic to the
      corporate proxy, and the desktop reports a healthy runtime as
      unreachable.
    #>
    param([string] $NoProxy)

    if ([string]::IsNullOrWhiteSpace($NoProxy)) { return $false }
    foreach ($entry in ($NoProxy -split '[,;]')) {
        if ($entry.Trim() -match '(?i)^(127\.0\.0\.1|localhost|::1)$') { return $true }
    }
    return $false
}

function Select-WfpDrop {
    <#
      Parse a "netsh wfp show netevents" dump into one record per dropped
      connection, with the application decoded.

      appId arrives as hex-encoded UTF-16 of an NT device path
      (\device\harddiskvolume3\users\...\cairnlybeta.exe), which is why searching
      the raw XML for the app name finds nothing.
    #>
    param([string] $Xml)

    if ([string]::IsNullOrWhiteSpace($Xml)) { return @() }
    $document = $null
    try {
        $document = [xml] $Xml
    } catch {
        return @()
    }

    # Every read goes through SelectSingleNode: under StrictMode a missing
    # property throws, and these events are irregular by nature - an IPv6 drop
    # has no remoteAddrV4, and a drop with no owning process has no appId.
    function Get-NodeText {
        param($Node, [string] $Path)
        if ($null -eq $Node) { return '' }
        $found = $Node.SelectSingleNode($Path)
        if ($null -eq $found) { return '' }
        return [string] $found.InnerText
    }

    $drops = @()
    foreach ($item in @($document.SelectNodes('/netEvents/item'))) {
        if ($null -eq $item) { continue }
        if ($null -eq $item.SelectSingleNode('classifyDrop')) { continue }

        $application = ''
        $hex = Get-NodeText -Node $item -Path 'header/appId/data'
        if ($hex) {
            $clean = ($hex -replace '\s', '')
            if ($clean.Length -ge 2 -and $clean.Length % 2 -eq 0) {
                try {
                    $bytes = for ($i = 0; $i -lt $clean.Length; $i += 2) {
                        [Convert]::ToByte($clean.Substring($i, 2), 16)
                    }
                    $application = ([Text.Encoding]::Unicode.GetString([byte[]] $bytes)).TrimEnd([char] 0)
                } catch {
                    $application = ''
                }
            }
        }

        $drops += [pscustomobject]@{
            FilterId    = Get-NodeText -Node $item -Path 'classifyDrop/filterId'
            LayerId     = Get-NodeText -Node $item -Path 'classifyDrop/layerId'
            Application = $application
            Remote      = Get-NodeText -Node $item -Path 'header/remoteAddrV4'
            RemotePort  = Get-NodeText -Node $item -Path 'header/remotePort'
            Time        = Get-NodeText -Node $item -Path 'header/timeStamp'
        }
    }
    return @($drops)
}

function Select-CairnlyDropSummary {
    <#
      Group the drops that hit Cairnly by the filter that made them. One filter id
      accounting for every refusal is the answer to "what is blocking the app",
      and it is the only form of that answer Windows will give.
    #>
    param([object[]] $Drops)

    $mine = @(@($Drops) | Where-Object {
        $_.Application -match '(?i)(\\cairnly-desktop-client\\|\\\.cairnly[a-z-]*\\)'
    })
    if ($mine.Count -eq 0) { return @() }

    $summary = @()
    foreach ($group in ($mine | Group-Object FilterId)) {
        $apps = @($group.Group | ForEach-Object { ($_.Application -split '\\')[-1] } | Sort-Object -Unique)
        $summary += [pscustomobject]@{
            FilterId = $group.Name
            Count    = $group.Count
            Layers   = (@($group.Group | ForEach-Object { $_.LayerId } | Sort-Object -Unique) -join ',')
            Apps     = ($apps -join ', ')
        }
    }
    return @($summary | Sort-Object -Property Count -Descending)
}

function Select-WfpFilterInfo {
    <#
      Find one filter in a "netsh wfp show filters" dump and report who put it
      there. The provider is the actionable half: a filter owned by a
      third-party product is a rule in that product's console, not in Windows.

      Two things about the real output make this harder than it reads.

      The document is <wfpdiag><filters><item>, not the <wfpFilters> this
      function first assumed - so the earlier version matched nothing at all
      against a genuine dump.

      And the filter that did the dropping is often absent. On 2026-09-09 the
      drops named filter 190831 and netsh listed 190832, 190834, 190836 and
      190838 but not 190831: the odd half of each pair is not enumerated.
      Providers are allocated contiguous id blocks, so when the exact id is
      missing the neighbours identify the owner - and this says so rather than
      presenting it as a direct reading.
    #>
    param([string] $Xml, [string] $FilterId, [int] $NeighbourWindow = 16)

    if ([string]::IsNullOrWhiteSpace($Xml) -or [string]::IsNullOrWhiteSpace($FilterId)) { return $null }
    $document = $null
    try { $document = [xml] $Xml } catch { return $null }

    $wanted = 0
    if (-not [int]::TryParse($FilterId, [ref] $wanted)) { $wanted = 0 }

    $neighbours = @()
    foreach ($item in @($document.SelectNodes('//filters/item'))) {
        if ($null -eq $item) { continue }
        $idNode = $item.SelectSingleNode('filterId')
        if ($null -eq $idNode) { continue }
        $id = [string] $idNode.InnerText

        $nameNode = $item.SelectSingleNode('displayData/name')
        $provNode = $item.SelectSingleNode('providerKey')
        $layerNode = $item.SelectSingleNode('layerKey')
        $actionNode = $item.SelectSingleNode('action/type')
        $info = [pscustomobject]@{
            FilterId     = $id
            Name         = $(if ($nameNode) { [string] $nameNode.InnerText } else { '' })
            Provider     = $(if ($provNode) { [string] $provNode.InnerText } else { '' })
            Layer        = $(if ($layerNode) { [string] $layerNode.InnerText } else { '' })
            Action       = $(if ($actionNode) { [string] $actionNode.InnerText } else { '' })
            Inferred     = $false
            InferredFrom = ''
        }

        if ($id -eq [string] $FilterId) { return $info }

        if ($wanted -gt 0) {
            $other = 0
            if ([int]::TryParse($id, [ref] $other) -and [Math]::Abs($other - $wanted) -le $NeighbourWindow) {
                $neighbours += $info
            }
        }
    }

    if ($neighbours.Count -eq 0) { return $null }

    # Only claim an owner when every neighbour in the block agrees on one.
    $names = @($neighbours | ForEach-Object { $_.Name } | Sort-Object -Unique)
    if ($names.Count -ne 1) { return $null }

    $closest = @($neighbours | Sort-Object -Property @{ Expression = { [Math]::Abs([int] $_.FilterId - $wanted) } })[0]
    $closest.Inferred = $true
    $closest.InferredFrom = $closest.FilterId
    $closest.FilterId = [string] $FilterId
    return $closest
}

function Get-SecurityProductRemedy {
    <#
      Turn a filter owner into an instruction. A callout filter from a security
      product is not a rule anyone can edit in Windows - the decision is made
      inside that product's driver, so the allow list has to be set there.
    #>
    param([string] $ProviderName)

    $known = 'ESET|Kaspersky|McAfee|Symantec|Sophos|Trend Micro|CrowdStrike|SentinelOne|Bitdefender|Norton|Avast|AVG|Malwarebytes|Cylance|Carbon Black'
    if ($ProviderName -match "(?i)($known)") {
        # -f binds tighter than +, so the template is assembled first and
        # formatted afterwards. Inlining the -f would leave {0} unsubstituted.
        $template = ("The filter belongs to {0}. Add an allow rule there for BOTH the desktop executable and the runtime's " +
                     "python.exe - the daemon is refused separately from the app, so allowing only one leaves Cairnly broken. " +
                     "This is the durable fix: it removes the dependence on winning the race at process creation. Changing " +
                     "it needs administrator rights and that product's own console.")
        return ($template -f $ProviderName)
    }
    if ($ProviderName -match '(?i)MPSSVC') {
        return ('The filter belongs to Windows Firewall. Look for a block rule covering the Cairnly install directories ' +
                'and remove it, or add an explicit allow rule for the desktop executable and the runtime''s python.exe.')
    }
    return ('Identify the product that registered this provider and add an allow rule there for the desktop ' +
            'executable and the runtime''s python.exe.')
}

function Get-CairnlyAppProcess {
    <#
      The desktop app's processes, matched on image name.

      Not on ExecutablePath, which is what every other lookup here used and
      which is silently empty for a process running at higher integrity than
      this script. On 2026-09-09 that made an elevated Cairnly invisible: the
      restart matched nothing, killed nothing, and relaunched into the same
      broken daemon while reporting that it had done its job.
    #>
    param([object[]] $Processes, [object[]] $Installed)

    $names = @(@($Installed) | ForEach-Object { ("{0}.exe" -f $_.AppName) })
    if ($names.Count -eq 0) { return @() }
    return @(@($Processes) | Where-Object { $names -contains [string] $_.Name })
}

function Test-ProcessOutOfReach {
    <#
      Whether a process is running at a higher integrity level than this
      script - the same-user case where Windows hides its command line and
      refuses to terminate it. An empty image path on a live process is the
      readable symptom.
    #>
    param($Process)

    if ($null -eq $Process) { return $false }
    return [string]::IsNullOrEmpty([string] $Process.ExecutablePath)
}

function Test-DesktopSessionHealthy {
    <#
      The desktop app's own verdict for its current launch, read from its log.

      The app and the runtime are judged separately by the filter - on
      2026-09-09 it dropped 126 connections from the daemon and 16 from the
      app - so a daemon that reaches the gateway does not mean a usable app.
      Checking only the daemon is how a restart came to report success over an
      app that could not load a model.

      Returns 'healthy', 'denied' or 'unknown'.
    #>
    param([string[]] $Lines)

    $lines = @($Lines)
    $start = 0
    for ($index = 0; $index -lt $lines.Count; $index++) {
        if ($lines[$index] -match 'configured app identity') { $start = $index }
    }

    $verdict = 'unknown'
    for ($index = $start; $index -lt $lines.Count; $index++) {
        $line = [string] $lines[$index]
        if ($line -match 'ERR_NETWORK_ACCESS_DENIED') { $verdict = 'denied'; continue }
        if ($line -match 'LLM registry still empty') { $verdict = 'denied'; continue }
        if ($line -match 'Gateway reachability changed:\s*true\s*.{1,3}\s*false') { $verdict = 'denied'; continue }
        if ($line -match 'Gateway connectivity diagnosis changed:.*reachable') { $verdict = 'healthy'; continue }
        if ($line -match 'Gateway reachability changed:\s*false\s*.{1,3}\s*true') { $verdict = 'healthy'; continue }
    }
    return $verdict
}

function Get-ExcludedPortRange {
    <#
      Parse `netsh int ipv4 show excludedportrange protocol=tcp`.

      Hyper-V, WSL2, Docker and the container networking stack reserve large
      blocks of the ephemeral range. A reserved block is invisible until a bind
      inside it fails with "access denied" — which is exactly the WinError 5
      users report when the runtime cannot claim a port. Parsing is separated
      from running netsh so it can be tested against captured output.
    #>
    param([string[]] $Lines = @())
    $ranges = @()
    foreach ($line in $Lines) {
        if ($null -eq $line) { continue }
        $match = [regex]::Match($line, '^\s*(\d{1,5})\s+(\d{1,5})\s*(\*?)\s*$')
        if (-not $match.Success) { continue }
        $start = [int] $match.Groups[1].Value
        $end = [int] $match.Groups[2].Value
        if ($start -lt 1 -or $end -lt $start -or $end -gt 65535) { continue }
        $ranges += [pscustomobject]@{
            Start        = $start
            End          = $end
            Administered = ($match.Groups[3].Value -eq '*')
        }
    }
    return $ranges
}

function Test-PortInRange {
    param(
        [int] $Port,
        [object[]] $Ranges = @()
    )
    foreach ($range in $Ranges) {
        if ($Port -ge $range.Start -and $Port -le $range.End) { return $true }
    }
    return $false
}

function Get-DynamicPortRange {
    <# Parse `netsh int ipv4 show dynamicport tcp` into start/number. #>
    param([string[]] $Lines = @())
    $start = $null
    $number = $null
    foreach ($line in $Lines) {
        if ($null -eq $line) { continue }
        $startMatch = [regex]::Match($line, '(?i)start\s*port\s*:\s*(\d+)')
        if ($startMatch.Success) { $start = [int] $startMatch.Groups[1].Value }
        $numberMatch = [regex]::Match($line, '(?i)number\s*of\s*ports\s*:\s*(\d+)')
        if ($numberMatch.Success) { $number = [int] $numberMatch.Groups[1].Value }
    }
    if ($null -eq $start -or $null -eq $number) { return $null }
    return [pscustomobject]@{ Start = $start; Number = $number; End = $start + $number - 1 }
}

function Get-DllImportTable {
    <#
      The DLL names a portable-executable file imports.

      Reads the PE import table with plain file IO — no mmap, no pinvoke — so it
      works the same on Windows PowerShell 5.1 and PowerShell 7. Module names come
      back upper-cased and deduplicated, which is all a dependency existence check
      needs.

      Returns $null when the file cannot be parsed (missing, truncated, not a PE,
      or a resource section too exotic for this reader) — callers degrade to a
      static dependency list rather than guessing.
    #>
    param([string] $Path)
    try {
        $bytes = [IO.File]::ReadAllBytes($Path)
    } catch {
        return $null
    }
    if ($null -eq $bytes -or $bytes.Length -lt 0x100) { return $null }
    if ($bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A) { return $null }  # 'MZ'
    $peOffset = [BitConverter]::ToInt32($bytes, 0x3C)
    if ($peOffset -le 0 -or ($peOffset + 4) -gt $bytes.Length) { return $null }
    if ($bytes[$peOffset] -ne 0x50 -or $bytes[$peOffset + 1] -ne 0x45) { return $null }  # 'PE'
    $machine = [BitConverter]::ToUInt16($bytes, $peOffset + 4)
    $is64 = ($machine -eq 0x8664)      # IMAGE_FILE_MACHINE_AMD64
    if (-not ($is64 -or $machine -eq 0x14C)) { return $null }  # reject non-x86 PE
    $optionalHeaderOffset = $peOffset + 24
    if (($optionalHeaderOffset + 2) -gt $bytes.Length) { return $null }
    $magic = [BitConverter]::ToUInt16($bytes, $optionalHeaderOffset)
    if ($is64 -and $magic -ne 0x20B) { return $null }  # PE32+ required on x64
    if (-not $is64 -and $magic -ne 0x10B) { return $null }
    # DataDirectory is at optional header + 96 (PE32) or +112 (PE32+);
    # import table is directory index 1.
    $importRvaOffset = $optionalHeaderOffset + $(if ($is64) { 112 } else { 96 }) + 8
    if (($importRvaOffset + 8) -gt $bytes.Length) { return $null }
    $importRva = [BitConverter]::ToUInt32($bytes, $importRvaOffset)
    $importSize = [BitConverter]::ToUInt32($bytes, $importRvaOffset + 4)
    if ($importRva -eq 0 -or $importSize -eq 0) { return $null }

    # Section table immediately follows the optional header.
    $sectionCount = [BitConverter]::ToUInt16($bytes, $peOffset + 6)
    $sectionTableOffset = $optionalHeaderOffset + [BitConverter]::ToUInt16($bytes, $peOffset + 20)
    if (($sectionTableOffset + 40 * $sectionCount) -gt $bytes.Length) { return $null }
    $sections = @()
    for ($i = 0; $i -lt $sectionCount; $i++) {
        $base = $sectionTableOffset + 40 * $i
        $sections += [pscustomobject]@{
            VirtualAddress = [BitConverter]::ToUInt32($bytes, $base + 12)
            VirtualSize    = [BitConverter]::ToUInt32($bytes, $base + 8)
            RawPointer     = [BitConverter]::ToUInt32($bytes, $base + 20)
            RawSize        = [BitConverter]::ToUInt32($bytes, $base + 16)
        }
    }
    $fileOffset = $null
    foreach ($section in $sections) {
        if ($importRva -ge $section.VirtualAddress -and
            $importRva -lt ($section.VirtualAddress + [math]::Max($section.VirtualSize, $section.RawSize))) {
            $fileOffset = $section.RawPointer + ($importRva - $section.VirtualAddress)
            break
        }
    }
    if ($null -eq $fileOffset -or $fileOffset -ge $bytes.Length) { return $null }

    $names = @{}
    $entrySize = 20  # IMAGE_IMPORT_DESCRIPTOR
    for ($i = 0; ; $i++) {
        $descriptor = $fileOffset + $entrySize * $i
        if (($descriptor + $entrySize) -gt $bytes.Length) { break }
        $nameRva = [BitConverter]::ToUInt32($bytes, $descriptor + 12)
        if ($nameRva -eq 0) { break }
        $nameOffset = $null
        foreach ($section in $sections) {
            if ($nameRva -ge $section.VirtualAddress -and
                $nameRva -lt ($section.VirtualAddress + [math]::Max($section.VirtualSize, $section.RawSize))) {
                $nameOffset = $section.RawPointer + ($nameRva - $section.VirtualAddress)
                break
            }
        }
        if ($null -eq $nameOffset -or $nameOffset -ge $bytes.Length) { continue }
        $name = New-Object System.Text.StringBuilder
        for ($j = 0; $nameOffset + $j -lt $bytes.Length; $j++) {
            $byte = $bytes[$nameOffset + $j]
            if ($byte -eq 0) { break }
            if ($byte -lt 0x20 -or $byte -gt 0x7E) { continue }  # ascii only
            [void] $name.Append([char] $byte)
        }
        if ($name.Length -gt 0) { $names[$name.ToString().ToUpperInvariant()] = $true }
    }
    return @($names.Keys)
}

function Get-PeArchitecture {
    <# 'x64' | 'x86' | $null for the machine type of a PE file. #>
    param([string] $Path)
    try {
        $bytes = [IO.File]::ReadAllBytes($Path)
    } catch {
        return $null
    }
    if ($null -eq $bytes -or $bytes.Length -lt 0x100) { return $null }
    if ($bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A) { return $null }
    $peOffset = [BitConverter]::ToInt32($bytes, 0x3C)
    if ($peOffset -le 0 -or ($peOffset + 6) -gt $bytes.Length) { return $null }
    if ($bytes[$peOffset] -ne 0x50 -or $bytes[$peOffset + 1] -ne 0x45) { return $null }
    $machine = [BitConverter]::ToUInt16($bytes, $peOffset + 4)
    if ($machine -eq 0x8664) { return 'x64' }
    if ($machine -eq 0x14C) { return 'x86' }
    return $null
}

function Resolve-DllSearchPath {
    <#
      The directories Windows searches for a module's dependencies, in order,
      for a pyd living inside the runtime's bundled Python.

      The pyd's own directory comes first (a DLL dropped beside _greenlet.pyd
      wins), then System32 (home of the VC++ redist on a 64-bit OS), then
      SysWOW64 (the 32-bit directory; harmless on x64, correct on x86 where
      the 32-bit pyd's System32 search hits SysWOW64's content), then the
      PATH entries. KnownDLLs and API sets resolve from System32 before all
      of this — which is why api-ms-win-crt-*.dll never needs checking here —
      so this list only has to be faithful for ordinary DLLs like vcruntime140.
    #>
    param(
        [string] $ModulePath,
        [string[]] $PathEntries = @()
    )
    $systemRoot = $env:SystemRoot
    if (-not $systemRoot) { $systemRoot = "$env:SystemDrive\Windows" }
    $directories = New-Object System.Collections.Generic.List[string]
    $directories.Add([IO.Path]::GetFullPath([IO.Path]::GetDirectoryName($ModulePath)))
    $directories.Add((Join-Path $systemRoot 'System32'))
    $directories.Add((Join-Path $systemRoot 'SysWOW64'))
    foreach ($entry in @($PathEntries)) {
        if ([string]::IsNullOrWhiteSpace($entry)) { continue }
        try { $directories.Add([IO.Path]::GetFullPath($entry)) } catch { continue }
    }
    # Deduplicate case-insensitively, order preserved.
    $seen = @{}
    $ordered = @()
    foreach ($directory in $directories) {
        $key = $directory.ToUpperInvariant()
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        $ordered += $directory
    }
    return $ordered
}

function Find-DependencyOnPath {
    <# Full path of $DllName in the first search directory that holds it, else $null. #>
    param(
        [string]          $DllName,
        [object[]]        $Directories = @()
    )
    foreach ($directory in @($Directories)) {
        $candidate = Join-Path $directory $DllName
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    return $null
}

function Get-SeverityRank {
    param([string] $Severity)
    switch ($Severity) {
        'fail' { return 0 }
        'warn' { return 1 }
        'info' { return 2 }
        'ok'   { return 3 }
        default { return 4 }
    }
}

# ═══════════════════════════════════════════════════════════════════════════
#  Finding model and console output
# ═══════════════════════════════════════════════════════════════════════════

function Add-Finding {
    param(
        [Parameter(Mandatory)] [string] $Id,
        [Parameter(Mandatory)] [ValidateSet('ok', 'info', 'warn', 'fail')] [string] $Severity,
        [Parameter(Mandatory)] [string] $Title,
        [string] $Detail = '',
        [object] $Evidence = $null,
        [string] $RootCause = '',
        [string] $Remedy = ''
    )
    $finding = [pscustomobject]@{
        Id        = $Id
        Severity  = $Severity
        Title     = $Title
        Detail    = $Detail
        Evidence  = $Evidence
        RootCause = $RootCause
        Remedy    = $Remedy
    }
    [void] $script:Findings.Add($finding)
    Write-FindingLine $finding
}

function Write-FindingLine {
    param([object] $Finding)
    $marker = '[ ]'
    $colour = 'Gray'
    switch ($Finding.Severity) {
        'ok'   { $marker = '[+]'; $colour = 'Green' }
        'info' { $marker = '[i]'; $colour = 'Gray' }
        'warn' { $marker = '[!]'; $colour = 'Yellow' }
        'fail' { $marker = '[X]'; $colour = 'Red' }
    }
    Write-Host ("  {0} {1}" -f $marker, $Finding.Title) -ForegroundColor $colour
    if ($Finding.Detail) {
        foreach ($line in ($Finding.Detail -split "`n")) {
            Write-Host ("      {0}" -f $line) -ForegroundColor DarkGray
        }
    }
}

function Write-Section {
    param([string] $Title)
    Write-Host ''
    Write-Host ("== {0} " -f $Title) -ForegroundColor Cyan -NoNewline
    Write-Host ('=' * [math]::Max(4, 66 - $Title.Length)) -ForegroundColor DarkCyan
}

function Invoke-Safely {
    <# Run a probe; never let one failing check abort the run. #>
    param(
        [Parameter(Mandatory)] [scriptblock] $Action,
        [string] $Context = 'check'
    )
    try {
        return & $Action
    } catch {
        Write-Verbose ("{0} failed: {1}" -f $Context, $_.Exception.Message)
        return $null
    }
}

function Get-CommandPath {
    param([string] $Name)
    $command = Get-Command -Name $Name -ErrorAction SilentlyContinue
    if ($null -eq $command) { return $null }
    if ($command.PSObject.Properties.Name -contains 'Source' -and $command.Source) { return $command.Source }
    return $command.Name
}

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# ═══════════════════════════════════════════════════════════════════════════
#  Native helpers — Restart Manager and the delete-share probe
# ═══════════════════════════════════════════════════════════════════════════

function Initialize-NativeHelper {
    if ('CairnlyDoctorNative' -as [type]) { return $true }
    $source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class CairnlyDoctorNative
{
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(string lpFileName, uint dwDesiredAccess,
        uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition,
        uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    // Open the file asking only for DELETE. That is precisely what a later
    // replace needs, so this returns the same error a real replace would while
    // leaving the file untouched. Mirrors _probe_windows_delete_share in
    // local_runtime/persistence/sql/rebuild.py.
    public static int ProbeDeleteShare(string path)
    {
        const uint DELETE = 0x00010000;
        const uint SHARE_READ_WRITE_DELETE = 0x00000001 | 0x00000002 | 0x00000004;
        const uint OPEN_EXISTING = 3;
        const uint FILE_ATTRIBUTE_NORMAL = 0x00000080;

        IntPtr handle = CreateFileW(path, DELETE, SHARE_READ_WRITE_DELETE, IntPtr.Zero,
            OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (handle == new IntPtr(-1))
        {
            return Marshal.GetLastWin32Error();
        }
        CloseHandle(handle);
        return 0;
    }

    private const int CCH_RM_MAX_APP_NAME = 255;
    private const int CCH_RM_MAX_SVC_NAME = 63;
    private const int RM_SESSION_KEY_LEN = 32;

    [StructLayout(LayoutKind.Sequential)]
    private struct RM_UNIQUE_PROCESS
    {
        public int dwProcessId;
        public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct RM_PROCESS_INFO
    {
        public RM_UNIQUE_PROCESS Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_APP_NAME + 1)]
        public string strAppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_SVC_NAME + 1)]
        public string strServiceShortName;
        public int ApplicationType;
        public uint AppStatus;
        public uint TSSessionId;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bRestartable;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmStartSession(out uint pSessionHandle, int dwSessionFlags,
        StringBuilder strSessionKey);

    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint pSessionHandle);

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmRegisterResources(uint pSessionHandle, uint nFiles,
        string[] rgsFilenames, uint nApplications, RM_UNIQUE_PROCESS[] rgApplications,
        uint nServices, string[] rgsServiceNames);

    [DllImport("rstrtmgr.dll")]
    private static extern int RmGetList(uint dwSessionHandle, out uint pnProcInfoNeeded,
        ref uint pnProcInfo, [In, Out] RM_PROCESS_INFO[] rgAffectedApps,
        ref uint lpdwRebootReasons);

    // The Restart Manager is how Windows Installer discovers which running
    // applications hold a file it must replace. It ships in the box, needs no
    // driver and no elevation, and answers the only question that matters:
    // which process is standing on this file right now.
    public static List<string> WhoIsLocking(string path)
    {
        var result = new List<string>();
        uint handle;
        var key = new StringBuilder(RM_SESSION_KEY_LEN + 1);
        int error = RmStartSession(out handle, 0, key);
        if (error != 0) { return result; }

        try
        {
            string[] resources = new string[] { path };
            error = RmRegisterResources(handle, (uint)resources.Length, resources,
                0, null, 0, null);
            if (error != 0) { return result; }

            uint needed = 0;
            uint count = 0;
            uint reasons = 0;
            error = RmGetList(handle, out needed, ref count, null, ref reasons);
            const int ERROR_MORE_DATA = 234;
            if (error == ERROR_MORE_DATA && needed > 0)
            {
                var infos = new RM_PROCESS_INFO[needed];
                count = needed;
                error = RmGetList(handle, out needed, ref count, infos, ref reasons);
                if (error == 0)
                {
                    for (int i = 0; i < count; i++)
                    {
                        int pid = infos[i].Process.dwProcessId;
                        string image = "";
                        try
                        {
                            using (var proc = Process.GetProcessById(pid))
                            {
                                image = proc.MainModule != null ? proc.MainModule.FileName : "";
                            }
                        }
                        catch { image = ""; }
                        result.Add(string.Format("{0}|{1}|{2}|{3}",
                            pid, infos[i].strAppName, image, infos[i].bRestartable));
                    }
                }
            }
        }
        finally
        {
            RmEndSession(handle);
        }
        return result;
    }
}
'@
    try {
        Add-Type -TypeDefinition $source -Language CSharp -ErrorAction Stop
        return $true
    } catch {
        Write-Verbose ("Native helper unavailable: {0}" -f $_.Exception.Message)
        return $false
    }
}

function Get-FileHolder {
    <#
      Which processes hold a file, best source first.

      Restart Manager is authoritative and always present. Sysinternals handle
      is consulted only when it already exists on the machine — this script
      never downloads a tool, because the machines that need it are usually the
      ones that cannot reach the internet.
    #>
    param([string] $Path)

    $holders = @()
    if (Initialize-NativeHelper) {
        $raw = Invoke-Safely -Context "restart manager for $Path" -Action {
            [CairnlyDoctorNative]::WhoIsLocking($Path)
        }
        foreach ($entry in @($raw)) {
            if ([string]::IsNullOrWhiteSpace($entry)) { continue }
            $parts = $entry -split '\|'
            $holders += [pscustomobject]@{
                Source      = 'RestartManager'
                ProcessId   = [int] $parts[0]
                Name        = $parts[1]
                ImagePath   = $parts[2]
                Restartable = ($parts.Count -gt 3 -and $parts[3] -eq 'True')
            }
        }
    }

    if ($holders.Count -eq 0) {
        $handleExe = Get-SysinternalsHandle
        if ($handleExe) {
            $output = Invoke-Safely -Context 'handle.exe' -Action {
                & $handleExe -nobanner -accepteula -u $Path 2>&1
            }
            foreach ($line in @($output)) {
                $match = [regex]::Match([string] $line, '^(?<name>.+?)\s+pid:\s*(?<pid>\d+)\s+type:\s*\S+\s+(?<user>\S+)?')
                if ($match.Success) {
                    $holders += [pscustomobject]@{
                        Source      = 'handle.exe'
                        ProcessId   = [int] $match.Groups['pid'].Value
                        Name        = $match.Groups['name'].Value.Trim()
                        ImagePath   = ''
                        Restartable = $false
                    }
                }
            }
        }
    }
    return $holders
}

function Get-SysinternalsHandle {
    foreach ($name in @('handle64.exe', 'handle.exe')) {
        $path = Get-CommandPath $name
        if ($path) { return $path }
    }
    $candidates = @(
        "$env:SystemRoot\System32\handle64.exe",
        "$env:SystemRoot\System32\handle.exe",
        "$env:ProgramFiles\Sysinternals\handle64.exe",
        "${env:ProgramFiles(x86)}\Sysinternals\handle64.exe",
        "$env:USERPROFILE\Sysinternals\handle64.exe",
        "$env:USERPROFILE\Downloads\Handle\handle64.exe"
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
    }
    return $null
}

function Test-FileReplaceable {
    <# $true when Windows would let the file be deleted or replaced right now. #>
    param([string] $Path)
    if (-not (Initialize-NativeHelper)) { return $null }
    $code = Invoke-Safely -Context "delete-share probe for $Path" -Action {
        [CairnlyDoctorNative]::ProbeDeleteShare($Path)
    }
    if ($null -eq $code) { return $null }
    return [pscustomobject]@{
        Replaceable = ($code -eq 0)
        ErrorCode   = $code
        Meaning     = (Get-Win32ErrorMeaning $code)
    }
}

function Get-Win32ErrorMeaning {
    param([int] $Code)
    switch ($Code) {
        0     { return 'ok' }
        2     { return 'ERROR_FILE_NOT_FOUND (2)' }
        3     { return 'ERROR_PATH_NOT_FOUND (3)' }
        5     { return 'ERROR_ACCESS_DENIED (5) - WinError 5' }
        32    { return 'ERROR_SHARING_VIOLATION (32) - another process holds it' }
        33    { return 'ERROR_LOCK_VIOLATION (33)' }
        default { return ("Win32 error {0}" -f $Code) }
    }
}

# ═══════════════════════════════════════════════════════════════════════════
#  1. Environment inventory
# ═══════════════════════════════════════════════════════════════════════════

function Get-CairnlyHome {
    param([object] $VariantInfo)
    if ($env:CAIRNLY_HOME) { return $env:CAIRNLY_HOME }
    return (Join-Path $env:USERPROFILE (".{0}" -f $VariantInfo.DataDir))
}

function Get-InstalledVariant {
    $selected = @()
    foreach ($info in $script:Variants) {
        if ($Variant -ne 'all' -and $info.Name -ne $Variant) { continue }
        $homePath = Get-CairnlyHome $info
        $userData = Join-Path $env:APPDATA $info.AppName
        $legacy = $null
        if ($info.LegacyUserData) { $legacy = Join-Path $env:APPDATA $info.LegacyUserData }
        $present = (Test-Path -LiteralPath $homePath) -or (Test-Path -LiteralPath $userData)
        if ($legacy -and (Test-Path -LiteralPath $legacy)) { $present = $true }
        $selected += [pscustomobject]@{
            Name           = $info.Name
            AppName        = $info.AppName
            CairnlyHome        = $homePath
            UserData       = $userData
            LegacyUserData = $legacy
            RuntimeRoot    = (Join-Path $homePath 'runtime')
            LogRoot        = (Join-Path $homePath 'logs')
            DesktopLogs    = (Join-Path $userData 'logs')
            Present        = $present
        }
    }
    return $selected
}

function Invoke-EnvironmentInventory {
    Write-Section 'Environment'

    $os = Invoke-Safely -Context 'os info' -Action { Get-CimInstance Win32_OperatingSystem }
    $computer = Invoke-Safely -Context 'computer info' -Action { Get-CimInstance Win32_ComputerSystem }
    $isAdmin = Test-IsAdministrator

    $script:Facts['os'] = if ($os) { "$($os.Caption) $($os.Version) build $($os.BuildNumber)" } else { 'unknown' }
    $script:Facts['architecture'] = $env:PROCESSOR_ARCHITECTURE
    $script:Facts['powershell'] = $PSVersionTable.PSVersion.ToString()
    $script:Facts['elevated'] = $isAdmin
    $script:Facts['user'] = "$env:USERDOMAIN\$env:USERNAME"
    $script:Facts['machine'] = $env:COMPUTERNAME
    if ($computer) { $script:Facts['domain'] = $computer.Domain }

    Add-Finding -Id 'env.host' -Severity 'info' -Title ("Windows: {0}" -f $script:Facts['os']) `
        -Detail ("PowerShell {0}; {1}; elevated: {2}" -f $script:Facts['powershell'], $script:Facts['architecture'], $isAdmin)

    if (-not $isAdmin) {
        Add-Finding -Id 'env.notadmin' -Severity 'info' `
            -Title 'Running without administrator rights' `
            -Detail "Reserved port ranges, firewall rules and antivirus settings can be read but not changed.`nRe-run from an elevated prompt if a fix needs it."
    }

    $variants = Get-InstalledVariant
    $script:Facts['variants'] = $variants
    $installed = @($variants | Where-Object { $_.Present })
    if ($installed.Count -eq 0) {
        Add-Finding -Id 'env.novariant' -Severity 'warn' -Title 'No Cairnly data directory found' `
            -Detail "Looked for ~\.cairnly, ~\.cairnly-beta, ~\.cairnly-dev and %APPDATA%\Cairnly*.`nEither Cairnly has never run for this user, or CAIRNLY_HOME points elsewhere." `
            -RootCause 'Cairnly has not been installed or has never completed first run for this Windows account.'
    } else {
        foreach ($item in $installed) {
            Add-Finding -Id ("env.variant.{0}" -f $item.Name) -Severity 'ok' `
                -Title ("Found {0} install" -f $item.AppName) `
                -Detail ("data: {0}`ndesktop: {1}" -f $item.CairnlyHome, $item.UserData)
        }
    }

    $overrides = @('CAIRNLY_HOME', 'CAIRNLY_RUNTIME_HOME', 'CAIRNLY_LOG_DIR', 'CAIRNLY_RUNTIME_CONFIG', 'CAIRNLY_VARIANT',
        'CAIRNLY_VARIANT_FILE', 'CAIRNLY_RUNTIME_URL', 'CAIRNLY_RUNTIME_INSTANCE', 'CAIRNLY_RUNTIME_PROFILE',
        'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'REQUESTS_CA_BUNDLE', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS')
    $set = @()
    foreach ($name in $overrides) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($value) { $set += ("{0}={1}" -f $name, $value) }
    }
    $script:Facts['environmentOverrides'] = $set
    if ($set.Count -gt 0) {
        Add-Finding -Id 'env.overrides' -Severity 'info' -Title ("{0} Cairnly/proxy environment override(s) set" -f $set.Count) `
            -Detail ($set -join "`n") `
            -RootCause 'An override can point Cairnly at a directory or proxy that no longer exists; check these first when behaviour differs between accounts.'
    }

    # Variants usually share one volume; report each volume once rather than
    # printing the same free-space line for every install.
    $seenVolumes = @{}
    foreach ($item in $installed) {
        $volume = [System.IO.Path]::GetPathRoot($item.CairnlyHome)
        if ($seenVolumes.ContainsKey($volume)) { continue }
        $seenVolumes[$volume] = $true
        $drive = Invoke-Safely -Context 'disk space' -Action {
            $root = [System.IO.Path]::GetPathRoot($item.CairnlyHome)
            Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='{0}'" -f $root.TrimEnd('\'))
        }
        if ($drive -and $drive.Size -gt 0) {
            $freeGb = [math]::Round($drive.FreeSpace / 1GB, 1)
            $freePct = [math]::Round(($drive.FreeSpace / $drive.Size) * 100, 1)
            if ($freeGb -lt 2) {
                Add-Finding -Id ("env.disk.{0}" -f $item.Name) -Severity 'fail' `
                    -Title ("Only {0} GB free on {1}" -f $freeGb, $drive.DeviceID) `
                    -Detail 'The runtime extracts a Python image and writes a SQLite database and JSONL chat segments. Under about 2 GB free, startup and migration fail in ways that look like corruption.' `
                    -RootCause 'Disk exhaustion on the volume holding the Cairnly data directory.' `
                    -Remedy 'Free space on that volume, then restart Cairnly.'
            } else {
                Add-Finding -Id ("env.disk.{0}" -f $item.Name) -Severity 'ok' `
                    -Title ("{0} GB free on {1} ({2}%)" -f $freeGb, $drive.DeviceID, $freePct)
            }
        }
    }

    # Long paths: the runtime nests versioned instance directories deeply.
    $longPaths = Invoke-Safely -Context 'long paths' -Action {
        (Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -Name 'LongPathsEnabled' -ErrorAction Stop).LongPathsEnabled
    }
    if ($null -ne $longPaths -and $longPaths -eq 0) {
        Add-Finding -Id 'env.longpaths' -Severity 'info' -Title 'Win32 long paths are disabled' `
            -Detail 'Cairnly nests runtime instance folders under the user profile. Deep node_modules or workspace trees can exceed 260 characters and surface as unrelated file errors.' `
            -RootCause 'MAX_PATH truncation on deep workspace or runtime paths.' `
            -Remedy 'Set HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled to 1 (needs administrator and a reboot).'
    }

    Invoke-InheritedEnvironmentCheck
    Invoke-ProcessInventory $installed
}

function Get-ServingDaemonPid {
    <#
      The daemons the desktop app is actually talking to, as a pid -> port map:
      a runtime lock names the port, /health answers 200 on it, and the body
      names the pid.

      Needed because a serving daemon is indistinguishable from a broken one to
      the two cheap tests. It is spawned detached, so it never has a live
      parent, and it holds its own database files for as long as it runs.
    #>
    param([object[]] $Installed)

    $serving = @{}
    foreach ($lock in @(Get-RuntimeLockInfo -Installed $Installed)) {
        if (-not $lock.Port) { continue }
        $result = Invoke-LocalHttp -Url ("http://127.0.0.1:{0}/health" -f $lock.Port)
        if (-not $result.Answered -or $result.StatusCode -ne 200) { continue }
        $servingPid = $lock.Pid
        try {
            $body = $result.Body | ConvertFrom-Json
            if ($body.PSObject.Properties.Name -contains 'pid') { $servingPid = [int] $body.pid }
        } catch {
            Write-Verbose ("unparsable /health body on port {0}" -f $lock.Port)
        }
        if ($servingPid) { $serving[[int] $servingPid] = $lock.Port }
    }
    return $serving
}

function Invoke-InheritedEnvironmentCheck {
    <#
      Report the network-relevant variables this process was handed.

      Worth its own finding because these are invisible everywhere else: they
      are not in the registry, not in the WinHTTP settings, and not in any
      Windows UI. A shell that exports one passes it to every process it
      starts - including, until this version, the desktop app that -Fix
      relaunched.
    #>
    $table = @{}
    # [Environment]::GetEnvironmentVariables() instead of Get-ChildItem Env:.
    # The Env: drive enumerates through a case-insensitive dictionary and throws
    # "An item with the same key has already been added" (ArgumentException) when
    # the raw process block carries two names differing only by case - e.g. a
    # POSIX-style parent (git-bash, MSYS2, some IDEs and CI agents) that exported
    # PATH alongside an inherited Path. GetEnvironmentVariables() copies the same
    # block into a collection that tolerates the collision (later entries win).
    foreach ($entry in ([Environment]::GetEnvironmentVariables('Process').GetEnumerator())) {
        $table[[string] $entry.Key] = [string] $entry.Value
    }
    $found = @(Select-InheritedNetworkVariable -Variables $table)

    if ($found.Count -eq 0) {
        Add-Finding -Id 'env.inherited' -Severity 'ok' `
            -Title 'No proxy or Cairnly overrides in this shell''s environment' `
            -Detail 'Checked HTTP(S)_PROXY, ALL_PROXY, NO_PROXY, CAIRNLY_*, NODE_*, ELECTRON_* and the CA-bundle variables.'
        return
    }

    $detail = (@($found) | ForEach-Object { "{0}={1}" -f $_.Name, (ConvertTo-RedactedText $_.Value) }) -join "`n"
    $proxies = @($found | Where-Object { $_.Name -match '(?i)^(https?_proxy|all_proxy)$' })
    $noProxy = @($found | Where-Object { $_.Name -match '(?i)^no_proxy$' } | Select-Object -First 1)

    if ($proxies.Count -gt 0 -and -not (Test-ProxyBypassesLoopback -NoProxy $(if ($noProxy) { $noProxy.Value } else { '' }))) {
        Add-Finding -Id 'env.inherited' -Severity 'fail' `
            -Title 'This shell exports a proxy that does not spare loopback' `
            -Detail $detail `
            -RootCause ('Every process started from this shell inherits these. Clients that honour them - the Python runtime, ' +
                        'Node and Electron - will send even their 127.0.0.1 traffic to the proxy, while a raw TCP test from ' +
                        'PowerShell ignores them entirely and looks healthy.') `
            -Remedy 'Set NO_PROXY to include 127.0.0.1, localhost and ::1, or start Cairnly from a shell that does not export these.'
        return
    }

    Add-Finding -Id 'env.inherited' -Severity 'info' `
        -Title ("{0} network-related variable(s) inherited by this script" -f $found.Count) `
        -Detail ("{0}`nAnything this script launches inherits these too." -f $detail)
}

function Invoke-ProcessInventory {
    param([object[]] $Installed)

    $all = Invoke-Safely -Context 'process list' -Action { Get-CimInstance Win32_Process }
    if ($null -eq $all) { return }

    # The pids the runtime locks name. Authoritative, and readable even when
    # the daemon itself runs above this script's integrity level and reports
    # neither a path nor a command line.
    $lockedPids = @()
    foreach ($lock in @(Get-RuntimeLockInfo -Installed $Installed)) {
        if ($lock.Pid) { $lockedPids += [int] $lock.Pid }
    }

    $cairnly = @()
    foreach ($process in $all) {
        $path = $process.ExecutablePath
        $commandLine = $process.CommandLine
        $isCairnly = $false
        # The image lives in a Cairnly install or data directory ...
        if ($path -and ($path -match '(?i)\\\.cairnly[a-z-]*\\' -or
                        $path -match '(?i)\\Cairnly( Dev| Beta)?\\' -or
                        $path -match '(?i)cairnly-local-runtime(-beta|-dev)?(\.exe)?$')) { $isCairnly = $true }
        # ... or the command line actually launches the runtime rather than
        # merely mentioning it: a grep for "local_runtime" is not a daemon.
        # Shells are excluded from command-line matching entirely — a terminal
        # that once typed the runtime's name is not the runtime.
        $isShell = @('bash.exe', 'sh.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe',
                     'conhost.exe', 'wsl.exe', 'git.exe', 'rg.exe', 'findstr.exe') -contains $process.Name
        if (-not $isCairnly -and -not $isShell -and $commandLine -and
            ($commandLine -match '(?i)-m\s+local_runtime\b' -or
             $commandLine -match '(?i)\bcairnly-local-runtime(-beta|-dev)?(\.exe)?\b' -or
             $commandLine -match '(?i)local_runtime[\./\\]__main__')) { $isCairnly = $true }
        # The app by image name too: a process running above this script's
        # integrity level reports no path and no command line, and matching
        # only on those made an elevated Cairnly invisible to the whole report.
        if (-not $isCairnly -and @($Installed | ForEach-Object { ("{0}.exe" -f $_.AppName) }) -contains $process.Name) {
            $isCairnly = $true
        }
        if (-not $isCairnly -and $lockedPids -contains [int] $process.ProcessId) { $isCairnly = $true }
        if (-not $isCairnly) { continue }
        $cairnly += [pscustomobject]@{
            ProcessId   = $process.ProcessId
            ParentId    = $process.ParentProcessId
            Name        = $process.Name
            Path        = $path
            CommandLine = (ConvertTo-RedactedText $commandLine)
            Started     = $process.CreationDate
        }
    }
    $script:Facts['cairnlyProcesses'] = $cairnly

    if ($cairnly.Count -eq 0) {
        Add-Finding -Id 'proc.none' -Severity 'info' -Title 'No Cairnly processes are running' `
            -Detail 'Diagnosis continues against the on-disk state. Start Cairnly first if you want the live picture.'
        return
    }

    $summary = ($cairnly | ForEach-Object { "pid {0,-6} {1}" -f $_.ProcessId, $_.Name }) -join "`n"
    Add-Finding -Id 'proc.running' -Severity 'info' -Title ("{0} Cairnly-related process(es) running" -f $cairnly.Count) -Detail $summary

    # Cairnly holding an administrator token is worth a finding of its own: it is
    # refused the network on affected machines, and an unelevated repair can
    # neither read nor stop it.
    $outOfReach = @($cairnly | Where-Object { -not $_.Path })
    if ($outOfReach.Count -gt 0 -and -not (Test-IsAdministrator)) {
        Add-Finding -Id 'proc.elevated' -Severity 'fail' `
            -Title ("{0} Cairnly process(es) are running with administrator rights" -f $outOfReach.Count) `
            -Detail ((($outOfReach | ForEach-Object { "pid {0} {1}" -f $_.ProcessId, $_.Name }) -join "`n") +
                     "`nTheir image path and command line are hidden from this script, which is how they became invisible to the other checks.") `
            -RootCause ('Cairnly was launched from an elevated prompt, so it holds an administrator token it has no use for. ' +
                        'On affected machines the packet filter refuses the elevated process every time, and an ' +
                        'unelevated repair cannot stop it to try again.') `
            -Remedy ('Quit Cairnly from its own window or tray and start it normally, or run this script with ' +
                     '-RestartUntilHealthy from an elevated prompt so it can stop them and hand the relaunch to Explorer.')
    }

    # A runtime whose parent is gone is the classic orphan: it keeps the port
    # and the database file, and the next desktop launch cannot take either.
    # Unless it is serving, in which case its parent is gone because the app
    # detached it on purpose and the app is using it right now.
    $runtimes = @($cairnly | Where-Object { $_.CommandLine -and $_.CommandLine -match '(?i)(local_runtime|cairnly-local-runtime)' })
    $livePids = @($all | ForEach-Object { $_.ProcessId })
    $serving = Get-ServingDaemonPid -Installed $Installed
    $script:Facts['servingDaemonPids'] = $serving

    $detached = @($runtimes | Where-Object {
        $livePids -notcontains $_.ParentId -and $serving.ContainsKey([int] $_.ProcessId)
    })
    if ($detached.Count -gt 0) {
        Add-Finding -Id 'proc.detached' -Severity 'info' `
            -Title ("{0} serving runtime daemon(s) detached from their launcher" -f $detached.Count) `
            -Detail ((($detached | ForEach-Object {
                "pid {0} serving port {1}" -f $_.ProcessId, $serving[[int] $_.ProcessId]
            }) -join "`n") + "`nExpected: the desktop app spawns the runtime with --print-port-and-detach, so the parent always exits.")
    }

    $orphans = @(Select-OrphanRuntime -Runtimes $runtimes -LivePids $livePids -ServingPids $serving)
    if ($orphans.Count -gt 0) {
        Add-Finding -Id 'proc.orphan' -Severity 'warn' `
            -Title ("{0} local runtime process(es) have no live parent" -f $orphans.Count) `
            -Detail (($orphans | ForEach-Object { "pid {0} started {1}" -f $_.ProcessId, $_.Started }) -join "`n") `
            -Evidence $orphans `
            -RootCause 'An orphaned runtime daemon holds the loopback port and the SQLite database, so a fresh desktop launch cannot bind or migrate.' `
            -Remedy 'Stop the orphaned daemons.'
    }
}

# ═══════════════════════════════════════════════════════════════════════════
#  2. Ping and latency
# ═══════════════════════════════════════════════════════════════════════════

function Measure-IcmpLatency {
    param([string] $TargetHost, [int] $Count)

    $times = @()
    $replies = Invoke-Safely -Context "ping $TargetHost" -Action {
        Test-Connection -ComputerName $TargetHost -Count $Count -ErrorAction SilentlyContinue
    }
    foreach ($reply in @($replies)) {
        if ($null -eq $reply) { continue }
        $value = $null
        # Windows PowerShell returns Win32_PingStatus; PowerShell 7 returns its own type.
        if ($reply.PSObject.Properties.Name -contains 'ResponseTime') { $value = $reply.ResponseTime }
        elseif ($reply.PSObject.Properties.Name -contains 'Latency') { $value = $reply.Latency }
        if ($null -ne $value) { $times += [int] $value }
    }
    return (Get-PingStatistic -ResponseTimes $times -Attempts $Count)
}

function Measure-TcpLatency {
    <#
      TCP handshake time to the service port.

      ICMP is blocked on most corporate networks, so a failed ping proves
      nothing. A completed TCP handshake to 443 is the measurement that
      actually predicts whether Cairnly can talk to the service.
    #>
    param([string] $TargetHost, [int] $Port, [int] $Count = 3, [int] $TimeoutMs = 4000)

    $times = @()
    $lastError = ''
    for ($attempt = 0; $attempt -lt $Count; $attempt++) {
        $client = New-Object System.Net.Sockets.TcpClient
        $watch = [System.Diagnostics.Stopwatch]::StartNew()
        try {
            $async = $client.BeginConnect($TargetHost, $Port, $null, $null)
            if ($async.AsyncWaitHandle.WaitOne($TimeoutMs, $false) -and $client.Connected) {
                $client.EndConnect($async)
                $watch.Stop()
                $times += [int] $watch.ElapsedMilliseconds
            } else {
                $lastError = 'timeout'
            }
        } catch {
            $lastError = $_.Exception.Message
        } finally {
            $watch.Stop()
            $client.Close()
        }
    }
    $stats = Get-PingStatistic -ResponseTimes $times -Attempts $Count
    return [pscustomobject]@{
        Stats     = $stats
        LastError = $lastError
    }
}

function Get-TlsIssuer {
    <#
      The certificate issuer a TLS handshake actually returns.

      A corporate inspection proxy re-signs traffic with its own CA. Python and
      Node do not always trust the Windows store, so Cairnly fails with certificate
      errors while a browser on the same machine works. Naming the issuer turns
      that into a five-second diagnosis.
    #>
    param([string] $TargetHost, [int] $Port = 443, [int] $TimeoutMs = 5000)

    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect($TargetHost, $Port, $null, $null)
        if (-not ($async.AsyncWaitHandle.WaitOne($TimeoutMs, $false) -and $client.Connected)) { return $null }
        $client.EndConnect($async)
        $callback = [System.Net.Security.RemoteCertificateValidationCallback] { param($a, $b, $c, $d) return $true }
        $ssl = New-Object System.Net.Security.SslStream($client.GetStream(), $false, $callback)
        try {
            $ssl.AuthenticateAsClient($TargetHost)
            $certificate = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($ssl.RemoteCertificate)
            return [pscustomobject]@{
                Subject   = $certificate.Subject
                Issuer    = $certificate.Issuer
                NotAfter  = $certificate.NotAfter
                Thumbprint = $certificate.Thumbprint
            }
        } finally {
            $ssl.Dispose()
        }
    } catch {
        return $null
    } finally {
        $client.Close()
    }
}

function Invoke-NetworkChecks {
    Write-Section 'Network reachability and latency'

    if ($SkipNetwork) {
        Add-Finding -Id 'net.skipped' -Severity 'info' -Title 'Network checks skipped (-SkipNetwork)'
        return
    }

    $adapters = Invoke-Safely -Context 'adapters' -Action {
        Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' }
    }
    if ($null -eq $adapters -or @($adapters).Count -eq 0) {
        Add-Finding -Id 'net.link' -Severity 'fail' -Title 'No network adapter is up' `
            -RootCause 'The machine has no network link at all.' `
            -Remedy 'Reconnect Wi-Fi or Ethernet, then re-run.'
        return
    }
    Add-Finding -Id 'net.link' -Severity 'ok' `
        -Title ("{0} adapter(s) up" -f @($adapters).Count) `
        -Detail ((@($adapters) | ForEach-Object { "{0} ({1})" -f $_.Name, $_.LinkSpeed }) -join "`n")

    # DNS first: a resolution failure explains every other failure below it.
    $dnsServers = Invoke-Safely -Context 'dns servers' -Action {
        (Get-DnsClientServerAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.ServerAddresses } | Select-Object -ExpandProperty ServerAddresses -Unique)
    }
    if ($dnsServers) {
        Add-Finding -Id 'net.dns.servers' -Severity 'info' -Title ("DNS servers: {0}" -f ($dnsServers -join ', '))
    }

    $results = @()
    foreach ($target in $script:ServiceTargets) {
        Write-Host ("  ... {0}" -f $target.Host) -ForegroundColor DarkGray

        $resolved = Invoke-Safely -Context "dns $($target.Host)" -Action {
            Resolve-DnsName -Name $target.Host -Type A -ErrorAction Stop |
                Where-Object { $_.IPAddress } | Select-Object -ExpandProperty IPAddress -First 3
        }
        $icmp = Measure-IcmpLatency -TargetHost $target.Host -Count $PingCount
        $tcp = Measure-TcpLatency -TargetHost $target.Host -Port $target.Port -Count 3

        $results += [pscustomobject]@{
            Name      = $target.Name
            Host      = $target.Host
            Port      = $target.Port
            Why       = $target.Why
            Addresses = @($resolved)
            Icmp      = $icmp
            Tcp       = $tcp.Stats
            TcpError  = $tcp.LastError
        }
    }
    $script:Facts['networkTargets'] = $results

    foreach ($result in $results) {
        $icmpText = 'no ICMP reply'
        if ($result.Icmp.Replies -gt 0) {
            $icmpText = ("ping min/avg/max {0}/{1}/{2} ms, jitter {3} ms, loss {4}%" -f `
                $result.Icmp.MinMs, $result.Icmp.AvgMs, $result.Icmp.MaxMs, $result.Icmp.JitterMs, $result.Icmp.LossPct)
        }
        $tcpText = ("tcp/{0} unreachable" -f $result.Port)
        if ($result.Tcp.Replies -gt 0) {
            $tcpText = ("tcp/{0} connect avg {1} ms" -f $result.Port, $result.Tcp.AvgMs)
        }
        $detail = ("{0}`n{1}`n{2}" -f $icmpText, $tcpText, $result.Why)

        if (@($result.Addresses).Count -eq 0) {
            Add-Finding -Id ("net.dns.{0}" -f $result.Name) -Severity 'fail' `
                -Title ("{0} does not resolve" -f $result.Host) -Detail $detail -Evidence $result `
                -RootCause 'DNS cannot resolve the service name: split-horizon DNS or a blocked resolver.' `
                -Remedy 'Point DNS at a resolver that can resolve the service host.'
            continue
        }

        if ($result.Tcp.Replies -eq 0) {
            Add-Finding -Id ("net.reach.{0}" -f $result.Name) -Severity 'fail' `
                -Title ("Cannot open tcp/{0} to {1}" -f $result.Port, $result.Host) `
                -Detail ("{0}`nlast error: {1}" -f $detail, $result.TcpError) -Evidence $result `
                -RootCause 'The service is unreachable on its TLS port: firewall or proxy-only egress.' `
                -Remedy 'Allow the host through the firewall, or configure the proxy Cairnly should use.'
            continue
        }

        $severity = 'ok'
        $verdict = ''
        if ($result.Icmp.Replies -gt 0) {
            if ($result.Icmp.LossPct -ge 20) {
                $severity = 'fail'
                $verdict = 'Heavy packet loss. Streaming responses will stall and reconnect.'
            } elseif ($result.Icmp.LossPct -gt 0) {
                $severity = 'warn'
                $verdict = 'Intermittent packet loss.'
            } elseif ($result.Icmp.AvgMs -gt 400) {
                $severity = 'warn'
                $verdict = 'Very high latency; expect slow first tokens.'
            } elseif ($null -ne $result.Icmp.JitterMs -and $result.Icmp.JitterMs -gt 100) {
                $severity = 'warn'
                $verdict = 'High jitter; token streaming will feel uneven.'
            }
        }
        if ($result.Tcp.AvgMs -gt 1500 -and $severity -eq 'ok') {
            $severity = 'warn'
            $verdict = 'TLS port answers slowly; a proxy may be in the path.'
        }
        $rootCause = ''
        if ($severity -ne 'ok') { $rootCause = ("Network quality to {0} is degraded." -f $result.Host) }

        Add-Finding -Id ("net.reach.{0}" -f $result.Name) -Severity $severity `
            -Title ("{0} reachable" -f $result.Host) `
            -Detail (($detail, $verdict | Where-Object { $_ }) -join "`n") -Evidence $result `
            -RootCause $rootCause
    }

    Invoke-ProxyChecks
    Invoke-TlsChecks
    Invoke-ClockCheck
}

function Invoke-ProxyChecks {
    $winHttp = Invoke-Safely -Context 'winhttp proxy' -Action { & netsh winhttp show proxy 2>&1 }
    $script:Facts['winHttpProxy'] = @($winHttp) -join "`n"

    $inet = Invoke-Safely -Context 'wininet proxy' -Action {
        Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
    }
    $proxyEnabled = $false
    $proxyServer = ''
    $autoConfig = ''
    if ($inet) {
        if ($inet.PSObject.Properties.Name -contains 'ProxyEnable') { $proxyEnabled = ($inet.ProxyEnable -eq 1) }
        if ($inet.PSObject.Properties.Name -contains 'ProxyServer') { $proxyServer = [string] $inet.ProxyServer }
        if ($inet.PSObject.Properties.Name -contains 'AutoConfigURL') { $autoConfig = [string] $inet.AutoConfigURL }
    }
    $script:Facts['userProxy'] = [pscustomobject]@{ Enabled = $proxyEnabled; Server = $proxyServer; AutoConfigUrl = $autoConfig }

    if ($proxyEnabled -or $autoConfig) {
        $envProxy = $env:HTTPS_PROXY
        if (-not $envProxy) { $envProxy = $env:HTTP_PROXY }
        $detail = ("system proxy: {0}`nPAC: {1}`nHTTPS_PROXY for Cairnly: {2}" -f `
            $(if ($proxyServer) { $proxyServer } else { '(none)' }),
            $(if ($autoConfig) { $autoConfig } else { '(none)' }),
            $(if ($envProxy) { $envProxy } else { '(not set)' }))
        if (-not $envProxy) {
            Add-Finding -Id 'net.proxy' -Severity 'warn' -Title 'A system proxy is configured but Cairnly has no proxy variables' `
                -Detail $detail `
                -RootCause 'Windows routes browsers through a proxy, but the runtime (Python/httpx) and Node clients read HTTPS_PROXY. Without it they try direct egress and time out while the browser works.' `
                -Remedy 'Set HTTPS_PROXY and NO_PROXY=127.0.0.1,localhost for the user, then restart Cairnly.'
        } else {
            Add-Finding -Id 'net.proxy' -Severity 'info' -Title 'Proxy configured for both Windows and Cairnly' -Detail $detail
        }

        $noProxy = $env:NO_PROXY
        if ($envProxy -and (-not $noProxy -or $noProxy -notmatch '127\.0\.0\.1')) {
            Add-Finding -Id 'net.proxy.loopback' -Severity 'fail' -Title 'Loopback is not excluded from the proxy' `
                -Detail ("NO_PROXY={0}" -f $(if ($noProxy) { $noProxy } else { '(not set)' })) `
                -RootCause 'Clients send requests for the local runtime on 127.0.0.1 through the corporate proxy, which refuses or blackholes them. The desktop then reports the runtime as unreachable while it is running normally.' `
                -Remedy 'Set NO_PROXY=127.0.0.1,localhost,::1 for the user account and restart Cairnly.'
        }
    } else {
        Add-Finding -Id 'net.proxy' -Severity 'ok' -Title 'No system proxy configured'
    }
}

function Invoke-TlsChecks {
    $target = $script:ServiceTargets | Where-Object { $_.Name -eq 'gateway' } | Select-Object -First 1
    if ($null -eq $target) { return }
    $certificate = Get-TlsIssuer -TargetHost $target.Host -Port $target.Port
    if ($null -eq $certificate) { return }
    $script:Facts['gatewayCertificate'] = $certificate

    $publicIssuers = @('DigiCert', 'Let''s Encrypt', 'GlobalSign', 'Sectigo', 'Amazon', 'GeoTrust',
        'Baltimore', 'Entrust', 'GoDaddy', 'ISRG', 'Google Trust')
    $isPublic = $false
    foreach ($issuer in $publicIssuers) {
        if ($certificate.Issuer -like ("*{0}*" -f $issuer)) { $isPublic = $true; break }
    }
    if ($isPublic) {
        Add-Finding -Id 'net.tls' -Severity 'ok' -Title 'TLS certificate comes from a public CA' `
            -Detail ("issuer: {0}" -f $certificate.Issuer)
    } else {
        Add-Finding -Id 'net.tls' -Severity 'warn' -Title 'TLS traffic is being re-signed by a private CA' `
            -Detail ("issuer: {0}`nexpires: {1}" -f $certificate.Issuer, $certificate.NotAfter) -Evidence $certificate `
            -RootCause 'A TLS inspection proxy sits in front of the gateway. Python (certifi) and Node do not read the Windows certificate store, so Cairnly fails certificate validation while browsers succeed.' `
            -Remedy 'Export the inspection CA and point REQUESTS_CA_BUNDLE / SSL_CERT_FILE / NODE_EXTRA_CA_CERTS at it, or exempt the Cairnly hosts from inspection.'
    }
}

function Invoke-ClockCheck {
    # Bearer sessions and TLS both fail on a skewed clock, with errors that
    # blame authentication rather than the clock.
    $status = Invoke-Safely -Context 'w32tm' -Action { & w32tm /query /status 2>&1 }
    $script:Facts['timeStatus'] = @($status) -join "`n"
    $offsetLine = @($status) | Where-Object { $_ -match '(?i)phase offset' } | Select-Object -First 1
    if ($offsetLine) {
        Add-Finding -Id 'env.clock' -Severity 'info' -Title 'System clock synchronisation' -Detail ([string] $offsetLine).Trim()
    }
}

# ═══════════════════════════════════════════════════════════════════════════
#  3. Ports
# ═══════════════════════════════════════════════════════════════════════════

function Get-RuntimeLockInfo {
    param([object[]] $Installed)

    $locks = @()
    foreach ($item in $Installed) {
        $instanceRoot = Join-Path $item.RuntimeRoot 'instances'
        if (-not (Test-Path -LiteralPath $instanceRoot)) { continue }
        $files = Invoke-Safely -Context 'lock discovery' -Action {
            Get-ChildItem -LiteralPath $instanceRoot -Recurse -Filter 'runtime.lock' -ErrorAction SilentlyContinue
        }
        foreach ($file in @($files)) {
            $payload = Invoke-Safely -Context ("read {0}" -f $file.FullName) -Action {
                Get-Content -LiteralPath $file.FullName -Raw -ErrorAction Stop | ConvertFrom-Json
            }
            if ($null -eq $payload) {
                $locks += [pscustomobject]@{
                    Variant = $item.Name; Path = $file.FullName; Pid = $null; Port = $null
                    Version = $null; DbPath = $null; StartedAt = $null; Readable = $false
                }
                continue
            }
            $locks += [pscustomobject]@{
                Variant   = $item.Name
                Path      = $file.FullName
                Pid       = $(if ($payload.PSObject.Properties.Name -contains 'pid') { [int] $payload.pid } else { $null })
                Port      = $(if ($payload.PSObject.Properties.Name -contains 'port') { [int] $payload.port } else { $null })
                Version   = $(if ($payload.PSObject.Properties.Name -contains 'version') { [string] $payload.version } else { $null })
                DbPath    = $(if ($payload.PSObject.Properties.Name -contains 'db_path') { [string] $payload.db_path } else { $null })
                StartedAt = $(if ($payload.PSObject.Properties.Name -contains 'started_at') { [string] $payload.started_at } else { $null })
                Readable  = $true
            }
        }
    }
    return $locks
}

function Invoke-PortChecks {
    Write-Section 'Ports Cairnly uses, and what blocks them'

    $installed = @($script:Facts['variants'] | Where-Object { $_.Present })
    $locks = @(Get-RuntimeLockInfo $installed)
    $script:Facts['runtimeLocks'] = $locks

    if ($locks.Count -eq 0) {
        Add-Finding -Id 'port.nolocks' -Severity 'info' -Title 'No runtime lock files found' `
            -Detail 'The runtime records its port in runtime.lock. Without one, only the fixed development ports can be checked.'
    }

    $connections = Invoke-Safely -Context 'tcp connections' -Action { Get-NetTCPConnection -ErrorAction SilentlyContinue }
    $processes = Invoke-Safely -Context 'process map' -Action { Get-CimInstance Win32_Process }
    $processById = @{}
    foreach ($process in @($processes)) { $processById[[int] $process.ProcessId] = $process }

    # Reserved ranges are the single most common Windows-only cause of a
    # runtime that cannot start: the bind fails with access denied even though
    # nothing is listening on the port.
    $excludedRaw = Invoke-Safely -Context 'excluded port ranges' -Action {
        & netsh int ipv4 show excludedportrange protocol=tcp 2>&1
    }
    $excluded = @(Get-ExcludedPortRange -Lines @($excludedRaw | ForEach-Object { [string] $_ }))
    $script:Facts['excludedPortRanges'] = $excluded
    $script:Facts['excludedPortRangesRaw'] = @($excludedRaw) -join "`n"

    $dynamicRaw = Invoke-Safely -Context 'dynamic port range' -Action {
        & netsh int ipv4 show dynamicport tcp 2>&1
    }
    $dynamic = Get-DynamicPortRange -Lines @($dynamicRaw | ForEach-Object { [string] $_ })
    $script:Facts['dynamicPortRange'] = $dynamic

    if ($excluded.Count -gt 0) {
        $totalExcluded = 0
        foreach ($range in $excluded) { $totalExcluded += ($range.End - $range.Start + 1) }
        $detail = (($excluded | ForEach-Object { "{0}-{1}{2}" -f $_.Start, $_.End, $(if ($_.Administered) { ' (administered)' } else { '' }) }) -join "`n")
        $severity = 'info'
        $rootCause = ''
        $remedy = ''
        if ($totalExcluded -gt 4000) {
            $severity = 'warn'
            $rootCause = 'Hyper-V, WSL2 or Docker has reserved a large block of the ephemeral port range. Binding inside a reserved block fails with access denied (WinError 5) even though no process is listening, which stops the runtime from starting on a random port.'
            $remedy = 'Restart the winnat service to release the reservations, or move the dynamic port range away from the reserved block.'
        }
        Add-Finding -Id 'port.excluded' -Severity $severity `
            -Title ("{0} reserved TCP port range(s), {1} ports total" -f $excluded.Count, $totalExcluded) `
            -Detail $detail -Evidence $excluded -RootCause $rootCause -Remedy $remedy
    } else {
        Add-Finding -Id 'port.excluded' -Severity 'ok' -Title 'No reserved TCP port ranges'
    }

    if ($dynamic) {
        Add-Finding -Id 'port.dynamic' -Severity 'info' `
            -Title ("Ephemeral TCP range {0}-{1}" -f $dynamic.Start, $dynamic.End) `
            -Detail 'The runtime asks the OS for a free port from this range on every start.'
    }

    $checks = @()
    foreach ($lock in $locks) {
        if ($null -eq $lock.Port) { continue }
        $checks += [pscustomobject]@{
            Port = $lock.Port
            Why  = ("Local runtime for variant '{0}' (pid {1}, version {2})" -f $lock.Variant, $lock.Pid, $lock.Version)
            Lock = $lock
        }
    }
    foreach ($known in $script:WellKnownPorts) {
        $checks += [pscustomobject]@{ Port = $known.Port; Why = $known.Why; Lock = $null }
    }

    foreach ($check in $checks) {
        $listeners = @($connections | Where-Object { $_.LocalPort -eq $check.Port -and $_.State -eq 'Listen' })
        $inExcluded = Test-PortInRange -Port $check.Port -Ranges $excluded

        if ($inExcluded) {
            Add-Finding -Id ("port.blocked.{0}" -f $check.Port) -Severity 'fail' `
                -Title ("Port {0} sits inside a reserved range" -f $check.Port) `
                -Detail ("{0}`nA bind here returns access denied regardless of what is listening." -f $check.Why) `
                -RootCause 'The port Cairnly wants is inside a Windows reserved (excluded) port range, so the bind fails with WinError 5.' `
                -Remedy 'Restart the winnat service, or reserve the port for Cairnly so Windows stops handing it to Hyper-V.'
            continue
        }

        if ($listeners.Count -eq 0) {
            $bindable = Test-PortBindable -Port $check.Port
            if ($bindable.CanBind) {
                Add-Finding -Id ("port.free.{0}" -f $check.Port) -Severity 'ok' `
                    -Title ("Port {0} is free and bindable" -f $check.Port) -Detail $check.Why
            } else {
                Add-Finding -Id ("port.bind.{0}" -f $check.Port) -Severity 'fail' `
                    -Title ("Port {0} cannot be bound: {1}" -f $check.Port, $bindable.Error) `
                    -Detail $check.Why `
                    -RootCause 'Windows refuses the bind even though nothing is listening: a reservation, a permission policy, or a filtering driver.' `
                    -Remedy 'Check reserved ranges and third-party network filters, then restart winnat.'
            }
            if ($null -ne $check.Lock) {
                Add-Finding -Id ("port.stale.{0}" -f $check.Port) -Severity 'warn' `
                    -Title ("A lock file claims port {0} but nothing is listening" -f $check.Port) `
                    -Detail ("{0}`n{1}" -f $check.Lock.Path, $check.Why) -Evidence $check.Lock `
                    -RootCause 'A stale runtime.lock survives a crash or a forced shutdown. Clients read it, try the dead port, and report the runtime as unreachable.' `
                    -Remedy 'Delete the stale lock file.'
            }
            continue
        }

        foreach ($listener in $listeners) {
            $owner = $processById[[int] $listener.OwningProcess]
            $ownerName = 'unknown'
            $ownerPath = ''
            if ($owner) { $ownerName = $owner.Name; $ownerPath = [string] $owner.ExecutablePath }
            $isCairnly = ($ownerPath -match '(?i)\\\.cairnly|cairnly-local-runtime|\\cairnly') -or ($owner -and $owner.CommandLine -match '(?i)local_runtime')
            $expectedPid = $null
            if ($null -ne $check.Lock) { $expectedPid = $check.Lock.Pid }

            if ($null -ne $expectedPid -and [int] $listener.OwningProcess -ne [int] $expectedPid) {
                Add-Finding -Id ("port.squatter.{0}" -f $check.Port) -Severity 'fail' `
                    -Title ("Port {0} is held by pid {1} ({2}), not the recorded runtime pid {3}" -f $check.Port, $listener.OwningProcess, $ownerName, $expectedPid) `
                    -Detail ("{0}`n{1}" -f $check.Why, $ownerPath) `
                    -Evidence ([pscustomobject]@{ Listener = $listener; Owner = $ownerName; Path = $ownerPath }) `
                    -RootCause 'Another process took the port the runtime recorded. Clients connect to it, get the wrong protocol, and report the runtime as broken.' `
                    -Remedy 'Stop the squatting process, or remove the stale lock so the runtime picks a new port.'
            } elseif ($isCairnly) {
                Add-Finding -Id ("port.ok.{0}" -f $check.Port) -Severity 'ok' `
                    -Title ("Port {0} listening, owned by Cairnly (pid {1})" -f $check.Port, $listener.OwningProcess) `
                    -Detail $check.Why
            } else {
                Add-Finding -Id ("port.other.{0}" -f $check.Port) -Severity 'warn' `
                    -Title ("Port {0} is in use by {1} (pid {2})" -f $check.Port, $ownerName, $listener.OwningProcess) `
                    -Detail ("{0}`n{1}" -f $check.Why, $ownerPath) `
                    -RootCause 'A non-Cairnly process occupies a port Cairnly expects, so Cairnly cannot start that component.' `
                    -Remedy 'Stop the other process or reconfigure it to use a different port.'
            }

            # Loopback-only is the contract: the runtime must never be exposed.
            if ($isCairnly -and $listener.LocalAddress -notin @('127.0.0.1', '::1')) {
                Add-Finding -Id ("port.exposed.{0}" -f $check.Port) -Severity 'warn' `
                    -Title ("Cairnly is listening on {0}, not loopback" -f $listener.LocalAddress) `
                    -Detail 'The local runtime is designed to bind 127.0.0.1 only.' `
                    -RootCause 'A runtime bound to a routable address is reachable from the network.' `
                    -Remedy 'Restart Cairnly; report this if it persists.'
            }
        }

        if ($null -ne $check.Lock) { Test-RuntimeHealthEndpoint -Lock $check.Lock }
    }

    Invoke-FirewallChecks
    Invoke-PortProxyCheck
}

function Test-PortBindable {
    param([int] $Port)
    $listener = $null
    try {
        $address = [System.Net.IPAddress]::Parse('127.0.0.1')
        $listener = New-Object System.Net.Sockets.TcpListener($address, $Port)
        $listener.Start()
        return [pscustomobject]@{ CanBind = $true; Error = '' }
    } catch {
        return [pscustomobject]@{ CanBind = $false; Error = $_.Exception.Message }
    } finally {
        if ($null -ne $listener) { Invoke-Safely -Context 'stop listener' -Action { $listener.Stop() } | Out-Null }
    }
}

function Invoke-LocalHttp {
    <#
      GET a loopback URL, returning the status code even when it is an error.

      /ready answering 503 is not a failure to answer: it carries the
      structured startup-failure code the desktop shows the user. Treating it
      as "no response" would throw away the most useful line in the report.
    #>
    param([string] $Url, [int] $TimeoutSec = 5)

    try {
        $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
        return [pscustomobject]@{ Answered = $true; StatusCode = [int] $response.StatusCode; Body = [string] $response.Content }
    } catch [System.Net.WebException] {
        $webResponse = $_.Exception.Response
        if ($null -ne $webResponse) {
            $status = 0
            try { $status = [int] $webResponse.StatusCode } catch { $status = 0 }
            $body = ''
            try {
                $reader = New-Object System.IO.StreamReader($webResponse.GetResponseStream())
                $body = $reader.ReadToEnd()
                $reader.Close()
            } catch { $body = '' }
            return [pscustomobject]@{ Answered = $true; StatusCode = $status; Body = $body }
        }
        return [pscustomobject]@{ Answered = $false; StatusCode = 0; Body = $_.Exception.Message }
    } catch {
        return [pscustomobject]@{ Answered = $false; StatusCode = 0; Body = $_.Exception.Message }
    }
}

function Test-RuntimeHealthEndpoint {
    <# /health answers 200 whenever the daemon owns its port; /ready adds wiring. #>
    param([object] $Lock)
    if ($null -eq $Lock.Port) { return }

    foreach ($endpoint in @('health', 'ready')) {
        $url = ("http://127.0.0.1:{0}/{1}" -f $Lock.Port, $endpoint)
        $result = Invoke-LocalHttp -Url $url
        $body = ConvertTo-RedactedText $result.Body

        if (-not $result.Answered) {
            $severity = 'warn'
            if ($endpoint -eq 'health') { $severity = 'fail' }
            Add-Finding -Id ("runtime.{0}.{1}" -f $endpoint, $Lock.Port) -Severity $severity `
                -Title ("Runtime /{0} did not answer on port {1}" -f $endpoint, $Lock.Port) `
                -Detail ("lock: {0}" -f $Lock.Path) `
                -RootCause 'The daemon recorded in the lock file is not serving. It crashed, was killed, or the port is now held by something else.' `
                -Remedy 'Read the runtime log for the startup error, then restart Cairnly.'
            continue
        }

        if ($result.StatusCode -eq 200) {
            Add-Finding -Id ("runtime.{0}.{1}" -f $endpoint, $Lock.Port) -Severity 'ok' `
                -Title ("Runtime /{0} responded 200 on port {1}" -f $endpoint, $Lock.Port) `
                -Detail $body
            continue
        }

        # A non-200 /ready is the runtime telling us exactly what went wrong.
        $cause = 'The runtime is serving but not ready.'
        $remedy = 'Read the code in the response body; it names the startup failure.'
        if ($body -match 'migration_failed_terminal') {
            $cause = 'Database migration failed terminally. The original database is preserved and the runtime refuses to continue.'
            $remedy = 'Use the in-app repair, or rebuild the database from the chat files. Do not delete the data directory.'
        } elseif ($body -match 'runtime_too_old_for_data') {
            $cause = 'The data directory was written by a newer runtime than the one installed.'
            $remedy = 'Update Cairnly to the newer version; downgrading cannot read this data.'
        } elseif ($body -match 'migration_failed') {
            $cause = 'Database migration failed. This is often a file lock rather than corruption.'
            $remedy = 'Resolve the file locks reported below, then restart Cairnly so migration retries.'
        }

        Add-Finding -Id ("runtime.{0}.{1}" -f $endpoint, $Lock.Port) -Severity 'fail' `
            -Title ("Runtime /{0} answered {1} on port {2}" -f $endpoint, $result.StatusCode, $Lock.Port) `
            -Detail $body -Evidence $result -RootCause $cause -Remedy $remedy
    }
}

# Daemon probe reasons consistent with this process's outbound flows being
# black-holed. Deliberately the same set as
# runtime/local_runtime/network/egress.py, including the exclusion of
# connection_refused: something answered, which points at a server or a
# firewall rather than a dead flow.
$script:PerProcessEgressReasons = @('timeout', 'connection_failed', 'network_unreachable', 'host_unreachable')

function Test-PerProcessEgressSignature {
    <#
      Whether the daemon's probes all failed without an answer while this
      script — a process started seconds ago, on the same machine, over the
      same link — reached the service hosts.

      Pure so -SelfTest can exercise it: the caller supplies both sides of the
      contrast rather than this function measuring either.
    #>
    param(
        [bool] $LinkUp,
        [hashtable] $DaemonReasons,
        [int] $FreshTargetsReached
    )
    if (-not $LinkUp) { return $false }
    # Without a reachable host of our own there is no contrast, only a machine
    # that cannot reach anything — a link or VPN problem, not this one.
    if ($FreshTargetsReached -lt 1) { return $false }
    # One failing probe is unremarkable; the claim is about unrelated targets
    # failing together.
    if ($null -eq $DaemonReasons -or $DaemonReasons.Count -lt 2) { return $false }
    foreach ($reason in $DaemonReasons.Values) {
        if ($script:PerProcessEgressReasons -notcontains $reason) { return $false }
    }
    return $true
}

function Get-DesktopMainProcess {
    <#
      The Electron main process for each installed desktop variant.

      Absence of --type= is not sufficient on its own: a helper child can carry
      no --type switch, and on 2026-09-08 two processes on one machine matched
      that test, so picking the first was a coin toss. The parent settles it —
      the main process is the one whose parent is not another process of the
      same image.
    #>
    param([object[]] $Processes)

    $desktop = @($Processes | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath -match '(?i)\\cairnly-desktop-client(-beta|-dev)?\\'
    })
    if ($desktop.Count -eq 0) { return @() }

    $byId = @{}
    foreach ($process in $desktop) { $byId[[int] $process.ProcessId] = $true }
    return @($desktop | Where-Object {
        $_.CommandLine -notmatch '--type=' -and -not $byId.ContainsKey([int] $_.ParentProcessId)
    })
}

function Invoke-FreshProcessEgressProbe {
    <#
      Start a brand new process from the Cairnly install and see whether it can
      reach the service hosts.

      This is the contrast that actually discriminates. On 2026-09-09 the
      running daemon failed every probe in 2-7ms - far too fast for a connect
      that crossed the VPN - while the very same python.exe, started by hand
      one second later, connected in 220ms. Same image, same directory, same
      signature: so the denial is not attached to the binary, it is attached to
      the process, and it is applied when the process is created.

      That distinction decides whether restarting the app is worth anything. If
      a new process can reach the network, the relaunched app will inherit a
      working socket. If it cannot, every relaunch is born denied and restarting
      is just three lost sessions - which is exactly what happened at 12:54.
    #>
    param([object[]] $Targets)

    $python = $null
    foreach ($process in @($script:Facts['cairnlyProcesses'])) {
        if ($process.Path -and $process.Path -match '(?i)\\python(w)?\.exe$') { $python = $process.Path; break }
    }
    if (-not $python) {
        foreach ($item in @($script:Facts['variants'] | Where-Object { $_.Present })) {
            if (-not (Test-Path -LiteralPath $item.RuntimeRoot)) { continue }
            $candidate = Invoke-Safely -Context 'runtime python discovery' -Action {
                Get-ChildItem -LiteralPath $item.RuntimeRoot -Recurse -Filter 'python.exe' -ErrorAction SilentlyContinue |
                    Sort-Object LastWriteTime -Descending | Select-Object -First 1
            }
            if ($candidate) { $python = $candidate.FullName; break }
        }
    }
    if (-not $python -or -not (Test-Path -LiteralPath $python)) { return $null }

    $hosts = @(@($Targets) | Select-Object -First 3 | ForEach-Object { $_.Host })
    if ($hosts.Count -eq 0) { return $null }

    $source = @'
import socket, sys, time
for target in sys.argv[1:]:
    started = time.time()
    try:
        connection = socket.create_connection((target, 443), timeout=3)
        connection.close()
        print("PROBE\t%s\tok\t%d" % (target, (time.time() - started) * 1000))
    except OSError:
        print("PROBE\t%s\tfail\t%d" % (target, (time.time() - started) * 1000))
'@
    $scriptPath = Join-Path $env:TEMP ("cairnly-doctor-probe-{0}.py" -f $PID)
    $output = $null
    try {
        Set-Content -LiteralPath $scriptPath -Value $source -Encoding ASCII -ErrorAction Stop
        $output = Invoke-Safely -Context 'fresh-process egress probe' -Action {
            & $python $scriptPath @hosts 2>&1
        }
    } finally {
        Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue
    }
    if ($null -eq $output) { return $null }

    $results = Select-FreshProbeResult -Lines @($output | ForEach-Object { [string] $_ })
    if ($results.Count -eq 0) { return $null }
    return [pscustomobject]@{ Python = $python; Results = $results }
}

function Invoke-EgressContrastCheck {
    <#
      The CorpLink failure of 2026-09-07 and 2026-09-08: the runtime daemon
      cannot reach anything while every freshly started process on the same
      machine reaches the same hosts in the same second. Restarting the daemon
      does not clear it — that was tried twice and the replacement failed
      identically — because the daemon inherits its egress from the desktop app
      that started it. Only a full app restart brings it back.

      The contrast is the entire diagnosis, and this script is already the fresh
      process: its own TCP handshakes ran moments ago in Invoke-NetworkChecks.
      So this is a comparison, not another probe.
    #>
    Write-Section 'Runtime egress contrast'

    if ($SkipNetwork) {
        Add-Finding -Id 'net.egress.skipped' -Severity 'info' `
            -Title 'Egress contrast skipped (-SkipNetwork)' `
            -Detail 'The comparison needs this script''s own reachability measurements.'
        return
    }

    $targets = @($script:Facts['networkTargets'])
    if ($targets.Count -eq 0) { return }
    $freshReached = @($targets | Where-Object { $_.Tcp -and $_.Tcp.Replies -gt 0 }).Count

    $locks = @($script:Facts['runtimeLocks'] | Where-Object { $_.Port })
    if ($locks.Count -eq 0) {
        Add-Finding -Id 'net.egress.nodaemon' -Severity 'info' `
            -Title 'No serving daemon to compare against' `
            -Detail 'Start Cairnly and re-run to compare the daemon''s reachability with this script''s.'
        return
    }

    foreach ($lock in $locks) {
        $result = Invoke-LocalHttp -Url ("http://127.0.0.1:{0}/health" -f $lock.Port)
        if (-not $result.Answered -or $result.StatusCode -ne 200) { continue }

        $observed = $null
        try { $observed = ($result.Body | ConvertFrom-Json).connectivity.observed } catch { $observed = $null }
        if ($null -eq $observed -or $null -eq $observed.reasons) { continue }

        $reasons = @{}
        foreach ($property in $observed.reasons.PSObject.Properties) {
            $reasons[$property.Name] = [string] $property.Value
        }

        if ($reasons.Count -eq 0) {
            Add-Finding -Id ("net.egress.{0}" -f $lock.Port) -Severity 'ok' `
                -Title ("Daemon on port {0} reaches the network" -f $lock.Port)
            continue
        }

        $detail = (($reasons.GetEnumerator() | Sort-Object Name |
            ForEach-Object { "{0}: {1}" -f $_.Name, $_.Value }) -join "`n")

        if (Test-PerProcessEgressSignature -LinkUp ($freshReached -gt 0) -DaemonReasons $reasons -FreshTargetsReached $freshReached) {
            # How fast the daemon failed is the strongest single piece of
            # evidence here. A connect that crosses a VPN and fails in single
            # -digit milliseconds was refused locally; it never left the machine.
            $fastest = $null
            if ($observed.latency_ms) {
                $values = @($observed.latency_ms.PSObject.Properties | ForEach-Object { [int] $_.Value })
                if ($values.Count -gt 0) { $fastest = ($values | Measure-Object -Minimum).Minimum }
            }
            $latencyNote = ''
            if ($null -ne $fastest -and $fastest -lt 50) {
                $latencyNote = ("`nits fastest failure took {0}ms - too fast to have left this machine, so the socket was refused locally" -f $fastest)
            }

            $probe = Invoke-FreshProcessEgressProbe -Targets $targets
            $script:Facts['freshProbe'] = $probe
            $probeNote = ''
            $denyWindow = $false
            if ($probe) {
                $denyWindow = Test-DenyWindowOpen -ProbeResults $probe.Results
                $probeText = (@($probe.Results) | ForEach-Object {
                    "  {0}: {1} in {2}ms" -f $_.Target, $(if ($_.Connected) { 'connected' } else { 'refused' }), $_.Ms
                }) -join "`n"
                if ($denyWindow) {
                    $probeNote = ("`na brand new process from the Cairnly install, started by this script, was refused too:`n{0}`nso the refusal follows the process tree this script is running in, not the machine" -f $probeText)
                } else {
                    $probeNote = ("`na brand new process from the Cairnly install, started by this script, reached the network:`n{0}" -f $probeText)
                }
            }

            $remedy = 'Fully restart the Cairnly desktop app, not just the daemon. Re-run with -Fix to do it from here, and expect to need more than one attempt.'
            if ($denyWindow) {
                $remedy = ('Processes this script starts are refused as well, so the refusal is not confined to the app. Run ' +
                           '"netsh wfp show netevents file=%TEMP%\wfp.xml" from an elevated prompt: it names the filter that dropped ' +
                           'the connection and the process it dropped it for, which is the one thing this script cannot see unelevated.')
            }

            Add-Finding -Id ("net.egress.perprocess.{0}" -f $lock.Port) -Severity 'fail' `
                -Title ("Daemon on port {0} cannot reach the network, but this script can" -f $lock.Port) `
                -Detail ("{0}`nthis script reached {1} of {2} service host(s) over TCP moments ago{3}{4}" -f $detail, $freshReached, $targets.Count, $latencyNote, $probeNote) `
                -Evidence ([pscustomobject]@{ Port = $lock.Port; Variant = $lock.Variant; Reasons = $reasons; DenyWindow = $denyWindow }) `
                -RootCause ('This process''s outbound flows are dead while the machine''s are not, and the failures are far too fast to be ' +
                            'network ones: something local refuses the socket. The verdict is applied when a process is created and lasts ' +
                            'for its lifetime, which is why the daemon cannot be repaired in place - it can only be replaced by a process ' +
                            'that was allowed at birth.') `
                -Remedy $remedy
            continue
        }

        if ($freshReached -eq 0) {
            Add-Finding -Id ("net.egress.machine.{0}" -f $lock.Port) -Severity 'info' `
                -Title ("Daemon on port {0} is failing, and so is this script" -f $lock.Port) `
                -Detail $detail `
                -RootCause 'Nothing on this machine can reach the service hosts, so the daemon is not the problem.' `
                -Remedy 'Restore the network connection and re-run. Restarting Cairnly will not help while the network is down.'
            continue
        }

        Add-Finding -Id ("net.egress.mixed.{0}" -f $lock.Port) -Severity 'warn' `
            -Title ("Daemon on port {0} reports probe failures" -f $lock.Port) `
            -Detail ("{0}`nthis script reached {1} of {2} service host(s)" -f $detail, $freshReached, $targets.Count) `
            -RootCause 'Some probes failed for a reason of their own — a refusal, DNS, TLS or a blocked socket — rather than the whole process being cut off.' `
            -Remedy 'Read the per-probe reasons above; each names its own cause.'
    }
}

function Invoke-DesktopLogScan {
    <#
      The desktop's own log names the failure the runtime can only call
      "connection_failed". Electron reports ERR_NETWORK_ACCESS_DENIED, which is
      an access denial on the socket rather than a route that goes nowhere -
      the difference between "the VPN is down" and "something on this machine
      is refusing this binary". Only this log carries it.
    #>
    Write-Section 'Desktop network errors'

    $scanned = 0
    foreach ($item in @($script:Facts['variants'] | Where-Object { $_.Present })) {
        $candidates = @(
            (Join-Path (Join-Path $item.LogRoot 'desktop') 'main.log'),
            (Join-Path $item.DesktopLogs 'main.log')
        )
        $log = @($candidates |
            Where-Object { Test-Path -LiteralPath $_ } |
            ForEach-Object { Get-Item -LiteralPath $_ } |
            Sort-Object LastWriteTime -Descending |
            Select-Object -First 1)
        if ($log.Count -eq 0) { continue }
        $scanned++

        $lines = @(Invoke-Safely -Context ("read {0}" -f $log[0].FullName) -Action {
            Get-Content -LiteralPath $log[0].FullName -Tail 4000 -ErrorAction Stop
        })
        if ($lines.Count -eq 0) { continue }

        $found = Select-DesktopNetworkError -Lines $lines
        if ($found.Codes.Count -eq 0) {
            Add-Finding -Id ("desktop.net.clean.{0}" -f $item.Name) -Severity 'ok' `
                -Title ("No network errors in the {0} desktop log this session" -f $item.Name)
            continue
        }

        $detail = (($found.Codes.GetEnumerator() | Sort-Object Name |
            ForEach-Object { "{0}: {1} time(s)" -f $_.Name, $_.Value }) -join "`n")
        if ($found.LastSeen) { $detail = "{0}`nlast at {1}" -f $detail, $found.LastSeen }
        $detail = "{0}`n{1}" -f $detail, $log[0].FullName

        if ($found.Codes.ContainsKey('ERR_NETWORK_ACCESS_DENIED')) {
            Add-Finding -Id ("desktop.net.denied.{0}" -f $item.Name) -Severity 'fail' `
                -Title ("The {0} desktop app was denied network access by the OS" -f $item.Name) `
                -Detail $detail `
                -RootCause ('ERR_NETWORK_ACCESS_DENIED is Chromium reporting WSAEACCES (10013), "an attempt was made to ' +
                            'access a socket in a way forbidden by its access permissions". That is a local packet filter ' +
                            'refusing this process, not a network fault: the connection never left the machine. Measured on ' +
                            '2026-09-09, the refusals came back in 2-9ms while a process started from the same directory one ' +
                            'second later connected in 210ms, so the verdict is applied per process, at creation.') `
                -Remedy ('Identify the filter, because restarting only reshuffles the dice: from an elevated prompt run ' +
                         '"netsh wfp show netevents file=%TEMP%\wfp.xml" and search it for the app''s path - the entry names ' +
                         'the filter and its provider. If that points at the endpoint security listed below, the durable fix ' +
                         'is a rule there for the app and the runtime, not another restart.')
            continue
        }

        Add-Finding -Id ("desktop.net.errors.{0}" -f $item.Name) -Severity 'warn' `
            -Title ("{0} network error kind(s) in the {1} desktop log this session" -f $found.Codes.Count, $item.Name) `
            -Detail $detail
    }

    if ($scanned -eq 0) {
        Add-Finding -Id 'desktop.net.nolog' -Severity 'info' -Title 'No desktop log found to scan'
    }
}

function Invoke-WfpDropCheck {
    <#
      Ask Windows which filter refused the app.

      Everything else in this script infers the denial - fast failures, a
      contrast against a fresh process, an access-denied error code. This is
      the only check that reads the verdict itself. On 2026-09-09 it named
      filter 190831 at layer 48 (ALE_AUTH_CONNECT_V4) as the source of 142
      dropped connections from cairnlybeta.exe and the runtime's python.exe, after
      four plausible theories about the cause had each been tested and failed.

      Needs elevation, and says exactly what to run when it does not have it.
    #>
    Write-Section 'Who refused the connection'

    $netEventsCommand = 'netsh wfp show netevents file=%TEMP%\wfp.xml'
    if (-not (Test-IsAdministrator)) {
        Add-Finding -Id 'wfp.notadmin' -Severity 'info' `
            -Title 'Cannot read the packet-filter verdicts without elevation' `
            -Detail ("From an elevated prompt:`n  {0}`n  netsh wfp show filters file=%TEMP%\wfpfilters.xml`nthen re-run this script with:`n  -WfpDump %TEMP%\wfp.xml -WfpFilterDump %TEMP%\wfpfilters.xml`nThe first says which filter refused the app; the second says which product owns it." -f $netEventsCommand)
        return
    }

    $dumpPath = Join-Path $env:TEMP ("cairnly-doctor-wfp-{0}.xml" -f $PID)
    $xml = $null
    try {
        $null = Invoke-Safely -Context 'wfp netevents dump' -Action {
            netsh wfp show netevents file="$dumpPath" 2>&1 | Out-Null
        }
        if (Test-Path -LiteralPath $dumpPath) {
            $xml = Get-Content -LiteralPath $dumpPath -Raw -ErrorAction SilentlyContinue
        }
    } finally {
        Remove-Item -LiteralPath $dumpPath -Force -ErrorAction SilentlyContinue
    }

    Add-WfpDropFinding -Xml $xml -Source 'collected by this script'
}

function Add-WfpDropFinding {
    <# Shared by the elevated collection and the -WfpDump path. #>
    param([string] $Xml, [string] $Source)

    if ([string]::IsNullOrWhiteSpace($Xml)) {
        Add-Finding -Id 'wfp.empty' -Severity 'info' -Title 'No packet-filter events to read'
        return
    }

    $drops = @(Select-WfpDrop -Xml $Xml)
    if ($drops.Count -eq 0) {
        Add-Finding -Id 'wfp.none' -Severity 'info' `
            -Title 'The packet-filter log holds no dropped connections' `
            -Detail $Source
        return
    }

    $summary = @(Select-CairnlyDropSummary -Drops $drops)
    if ($summary.Count -eq 0) {
        Add-Finding -Id 'wfp.clean' -Severity 'ok' `
            -Title ("No Cairnly connections were dropped by a packet filter ({0} drop(s) for other applications)" -f $drops.Count) `
            -Detail $Source
        return
    }

    foreach ($entry in $summary) {
        $detail = ("{0} dropped connection(s) from: {1}`nlayer(s): {2}`n{3}" -f
            $entry.Count, $entry.Apps, $entry.Layers, $Source)

        $filterXml = $script:Facts['wfpFilterXml']
        if (-not $filterXml -and (Test-IsAdministrator)) {
            $filterPath = Join-Path $env:TEMP ("cairnly-doctor-wfpfilters-{0}.xml" -f $PID)
            try {
                $null = Invoke-Safely -Context 'wfp filter lookup' -Action {
                    netsh wfp show filters file="$filterPath" 2>&1 | Out-Null
                }
                if (Test-Path -LiteralPath $filterPath) {
                    $filterXml = Get-Content -LiteralPath $filterPath -Raw -ErrorAction SilentlyContinue
                    $script:Facts['wfpFilterXml'] = $filterXml
                }
            } finally {
                Remove-Item -LiteralPath $filterPath -Force -ErrorAction SilentlyContinue
            }
        }

        $filterInfo = $null
        if ($filterXml) { $filterInfo = Select-WfpFilterInfo -Xml $filterXml -FilterId $entry.FilterId }

        $remedy = ('Identify the filter''s owner: from an elevated prompt run ' +
                   '"netsh wfp show filters file=%TEMP%\wfpfilters.xml" and pass it back with -WfpFilterDump.')
        if ($filterInfo) {
            $owner = ("`nfilter name: {0}`nprovider   : {1}`nlayer      : {2}`naction     : {3}" -f
                $filterInfo.Name, $filterInfo.Provider, $filterInfo.Layer, $filterInfo.Action)
            if ($filterInfo.Inferred) {
                $owner = ("{0}`n(owner read from neighbouring filter {1}: netsh does not enumerate {2} itself, and providers hold contiguous id blocks)" -f
                    $owner, $filterInfo.InferredFrom, $entry.FilterId)
            }
            $detail = "{0}{1}" -f $detail, $owner
            $remedy = Get-SecurityProductRemedy -ProviderName $filterInfo.Name
        }

        Add-Finding -Id ("wfp.drop.{0}" -f $entry.FilterId) -Severity 'fail' `
            -Title ("Packet filter {0} is dropping Cairnly's outbound connections" -f $entry.FilterId) `
            -Detail $detail `
            -Evidence $entry `
            -RootCause ('A Windows Filtering Platform filter is refusing this application''s connections at the ' +
                        'connect-authorisation layer. That is the WSAEACCES the app reports as ' +
                        'ERR_NETWORK_ACCESS_DENIED, and it is why the failures come back in single-digit ' +
                        'milliseconds: the connection is refused locally and never reaches the network. ' +
                        'The verdict is per process instance, not per executable. Measured on 2026-09-09: one ' +
                        'instance took 142 drops in 31 seconds, and its replacement two seconds later took none ' +
                        'in the following six minutes while holding established sessions from the same source ' +
                        'address to the same destination and port, from the same image on disk. So something ' +
                        'races at process creation and a launch either wins it or does not.') `
            -Remedy ("{0} Restarting is not a fix, it is a retry of the race: on the affected machine roughly half the launches came up working." -f $remedy)
    }
}

function Invoke-FirewallChecks {
    $profiles = Invoke-Safely -Context 'firewall profiles' -Action { Get-NetFirewallProfile -ErrorAction SilentlyContinue }
    if ($profiles) {
        $detail = (@($profiles) | ForEach-Object {
            "{0}: enabled={1} inbound={2} outbound={3}" -f $_.Name, $_.Enabled, $_.DefaultInboundAction, $_.DefaultOutboundAction
        }) -join "`n"
        $script:Facts['firewallProfiles'] = $detail

        $blockingOutbound = @($profiles | Where-Object { $_.DefaultOutboundAction -eq 'Block' })
        if ($blockingOutbound.Count -gt 0) {
            Add-Finding -Id 'fw.outbound' -Severity 'warn' -Title 'A firewall profile blocks outbound traffic by default' `
                -Detail $detail `
                -RootCause 'Outbound-block policy means Cairnly needs an explicit allow rule; without one, every hosted service looks unreachable.' `
                -Remedy 'Add an outbound allow rule for the Cairnly executable and the runtime launcher.'
        } else {
            Add-Finding -Id 'fw.outbound' -Severity 'ok' -Title 'Firewall allows outbound by default' -Detail $detail
        }
    }

    $rules = Invoke-Safely -Context 'firewall rules' -Action {
        Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue |
            Where-Object { $_.Program -and $_.Program -match '(?i)cairnly' }
    }
    $blocked = @()
    foreach ($filter in @($rules)) {
        $rule = Invoke-Safely -Context 'rule lookup' -Action { $filter | Get-NetFirewallRule -ErrorAction SilentlyContinue }
        foreach ($item in @($rule)) {
            if ($item.Action -eq 'Block' -and $item.Enabled -eq 'True') {
                $blocked += ("{0} [{1}] {2}" -f $item.DisplayName, $item.Direction, $filter.Program)
            }
        }
    }
    if ($blocked.Count -gt 0) {
        Add-Finding -Id 'fw.blockrule' -Severity 'fail' -Title ("{0} firewall rule(s) explicitly block Cairnly" -f $blocked.Count) `
            -Detail ($blocked -join "`n") -Evidence $blocked `
            -RootCause 'An enabled Block rule names a Cairnly executable, so its traffic never leaves the machine.' `
            -Remedy 'Disable or delete those block rules.'
    }
}

function Invoke-PortProxyCheck {
    $portProxy = Invoke-Safely -Context 'portproxy' -Action { & netsh interface portproxy show all 2>&1 }
    $text = (@($portProxy) -join "`n")
    $script:Facts['portProxy'] = $text
    if ($text -match '(?m)^\s*127\.0\.0\.1' -or $text -match '(?m)^\s*\*\s') {
        Add-Finding -Id 'port.portproxy' -Severity 'warn' -Title 'Loopback port-proxy entries exist' `
            -Detail $text `
            -RootCause 'A netsh portproxy rule intercepts loopback traffic, so a client connecting to the runtime port reaches something else.' `
            -Remedy 'Remove the portproxy entries that cover the Cairnly ports.'
    }
}

# ═══════════════════════════════════════════════════════════════════════════
#  4. Access denied (WinError 5) and locked resources
# ═══════════════════════════════════════════════════════════════════════════

function Invoke-AccessChecks {
    Write-Section 'Access denied, file locks and who holds them'

    $installed = @($script:Facts['variants'] | Where-Object { $_.Present })
    $targets = @()

    foreach ($item in $installed) {
        # The database and its SQLite sidecars: exactly what the runtime's own
        # rebuild path proves it can replace before touching anything.
        $dbCandidates = @()
        $rootDb = Join-Path $item.CairnlyHome 'cairnly.db'
        if (Test-Path -LiteralPath $rootDb) { $dbCandidates += $rootDb }
        $scoped = Invoke-Safely -Context 'scoped db discovery' -Action {
            Get-ChildItem -LiteralPath $item.CairnlyHome -Directory -ErrorAction SilentlyContinue |
                ForEach-Object { Join-Path $_.FullName 'cairnly.db' } |
                Where-Object { Test-Path -LiteralPath $_ }
        }
        foreach ($candidate in @($scoped)) { $dbCandidates += $candidate }

        foreach ($database in $dbCandidates) {
            foreach ($suffix in @('', '-wal', '-shm', '-journal')) {
                $path = $database + $suffix
                if (Test-Path -LiteralPath $path) {
                    $targets += [pscustomobject]@{ Path = $path; Kind = 'database'; Variant = $item.Name }
                }
            }
        }

        foreach ($lock in @($script:Facts['runtimeLocks'] | Where-Object { $_.Variant -eq $item.Name })) {
            $targets += [pscustomobject]@{ Path = $lock.Path; Kind = 'lock'; Variant = $item.Name }
        }

        foreach ($directory in @($item.CairnlyHome, $item.RuntimeRoot, $item.LogRoot, $item.UserData)) {
            if ($directory -and (Test-Path -LiteralPath $directory)) {
                $targets += [pscustomobject]@{ Path = $directory; Kind = 'directory'; Variant = $item.Name }
            }
        }
    }

    if ($targets.Count -eq 0) {
        Add-Finding -Id 'lock.none' -Severity 'info' -Title 'No Cairnly data files to inspect'
        return
    }

    $locked = @()
    foreach ($target in $targets) {
        if ($target.Kind -eq 'directory') {
            Test-DirectoryWritable $target
            continue
        }

        $probe = Test-FileReplaceable -Path $target.Path
        if ($null -eq $probe) { continue }
        if ($probe.Replaceable) {
            Write-Verbose ("replaceable: {0}" -f $target.Path)
            continue
        }

        $holders = @(Get-FileHolder -Path $target.Path)

        $holderText = 'no holder reported (the lock may be a filter driver such as antivirus or a backup agent)'
        if ($holders.Count -gt 0) {
            $holderText = (@($holders) | ForEach-Object {
                "pid {0} {1}{2}" -f $_.ProcessId, $_.Name, $(if ($_.ImagePath) { " ($($_.ImagePath))" } else { '' })
            }) -join "`n"
        }

        # The runtime that is serving holds its own database. That is what a
        # running daemon looks like, not a lock to break.
        $servingPids = $script:Facts['servingDaemonPids']
        if ($target.Kind -eq 'database' -and (Test-HolderIsServingDaemon -Holders $holders -ServingPids $servingPids)) {
            Add-Finding -Id ("lock.serving.{0}" -f [IO.Path]::GetFileName($target.Path)) -Severity 'ok' `
                -Title ("{0} is held open by the runtime that is serving" -f [IO.Path]::GetFileName($target.Path)) `
                -Detail ("{0}`nheld by:`n{1}`nA live daemon keeps its SQLite files open for as long as it runs; this blocks migration only when the holder is not the current runtime." -f $target.Path, $holderText)
            continue
        }

        $locked += [pscustomobject]@{ Target = $target; Probe = $probe; Holders = $holders }

        Add-Finding -Id ("lock.{0}" -f [IO.Path]::GetFileName($target.Path)) -Severity 'fail' `
            -Title ("{0} cannot be replaced: {1}" -f [IO.Path]::GetFileName($target.Path), $probe.Meaning) `
            -Detail ("{0}`nheld by:`n{1}" -f $target.Path, $holderText) `
            -Evidence ([pscustomobject]@{ Path = $target.Path; Error = $probe.ErrorCode; Holders = $holders }) `
            -RootCause $(if ($holders.Count -gt 0) {
                'Another process holds an open handle without sharing delete access, so the runtime cannot migrate or rebuild its database.'
            } else {
                'The file is locked by something the Restart Manager cannot attribute, typically antivirus real-time scanning or a cloud-sync agent.'
            }) `
            -Remedy 'Close the holding process, or exclude the Cairnly data folder from the scanner or sync client.'
    }
    $script:Facts['lockedFiles'] = $locked

    if ($locked.Count -eq 0) {
        Add-Finding -Id 'lock.clean' -Severity 'ok' -Title 'Every Cairnly data file can be replaced' `
            -Detail 'Probed with a DELETE-share open, the same test the runtime runs before a database rebuild.'
    }

    Invoke-SecuritySoftwareChecks
    Invoke-EventLogScan
    Invoke-RuntimeBinaryDependencyChecks
    Invoke-RuntimeImageCheck
}

function Invoke-RuntimeBinaryDependencyChecks {
    <#
      Can the runtime's Python load its compiled extensions at all?

      The first-install "Runtime cannot start" case this catches: the runtime
      daemon is alive (so /health is 200 and the process list looks normal)
      but its first alembic migration dies inside greenlet with
      "DLL load failed while importing _greenlet". The machine is missing the
      VC++ runtime that greenlet's C++ part links against — most often
      vcruntime140_1.dll, which python312.dll itself does not need. This check
      resolves the pyd's real import table and walks the same search order
      the loader uses, so it reports the same file the loader would miss.
    #>
    $installed = @($script:Facts['variants'] | Where-Object { $_.Present })
    if ($installed.Count -eq 0) { return }

    $pyds = @()
    foreach ($item in $installed) {
        $found_pyds = Invoke-Safely -Context ("greenlet pyd discovery under {0}" -f $item.RuntimeRoot) -Action {
            Get-ChildItem -LiteralPath $item.RuntimeRoot -Recurse -Filter '_greenlet*.pyd' -ErrorAction SilentlyContinue
        }
        foreach ($candidate in @($found_pyds)) { $pyds += $candidate }
    }
    $targets = @($pyds | Where-Object { $null -ne $_ })
    if ($targets.Count -eq 0) {
        Add-Finding -Id 'deps.greenlet.missing' -Severity 'warn' `
            -Title 'No _greenlet.pyd found in the installed runtime' `
            -Detail ("Searched under the runtime roots of: {0}" -f (($installed | ForEach-Object { $_.RuntimeRoot }) -join ', ')) `
            -RootCause 'The greenlet binary extension is absent from the packaged Python — either the runtime version predates the migration dependency, or antivirus quarantined the .pyd during extraction.' `
            -Remedy 'Run this script with -Fix to rebuild the runtime image, and check the antivirus quarantine. The in-app "Repair runtime" does not help here: it re-runs the warm-up (`runtime.exe --version`), which never imports greenlet, so the missing .pyd does not fail it and no restore is triggered.'
        return
    }

    $searchPathEntries = @($env:PATH -split ';')
    $missing = @{}
    $resolvedByPyd = @()
    foreach ($pyd in $targets) {
        $importNames = Get-DllImportTable -Path $pyd.FullName
        if ($null -eq $importNames) {
            # Static fallback: exact names, so the -contains test below holds.
            $importNames = $script:VcruntimeDlls | ForEach-Object { $_.ToUpperInvariant() }
        }
        $searchDirectories = Resolve-DllSearchPath -ModulePath $pyd.FullName -PathEntries $searchPathEntries

        $pydMissing = @()
        $pydFound = @{}
        foreach ($dll in $script:VcruntimeDlls) {
            $wanted = $dll.ToUpperInvariant()
            # With a readable import table, only flag DLLs the pyd actually
            # imports (an x86 pyd does not import vcruntime140_1.dll). With the
            # static fallback the whole known pair is checked.
            if (-not (@($importNames) -contains $wanted)) { continue }
            $resolved = Find-DependencyOnPath -DllName $wanted -Directories $searchDirectories
            if ($resolved) { $pydFound[$wanted] = $resolved } else { $pydMissing += $wanted.ToLowerInvariant() }
        }
        $resolvedByPyd += [pscustomobject]@{
            Pyd          = $pyd.FullName
            Architecture = (Get-PeArchitecture -Path $pyd.FullName)
            Imports      = @($importNames)
            Found        = $pydFound
            Missing      = @($pydMissing)
        }
        foreach ($name in $pydMissing) { $missing[$name] = $true }
    }
    $script:Facts['runtimeBinaryDependencies'] = [pscustomobject]@{
        Pyds              = @($resolvedByPyd)
        VcruntimeMissing  = @($missing.Keys)
    }

    if ($missing.Count -eq 0) {
        $first = $resolvedByPyd[0]
        $foundNames = (@($first.Found.Keys) | Sort-Object) -join ', '
        Add-Finding -Id 'deps.vcruntime' -Severity 'ok' `
            -Title ('greenlet dependencies resolve ({0})' -f $(if ($foundNames) { $foundNames } else { 'none imported' })) `
            -Detail ("pyd: {0}" -f $first.Pyd)
        return
    }

    $missingList = @($missing.Keys | Sort-Object)
    Add-Finding -Id 'deps.vcruntime' -Severity 'fail' `
        -Title ('VC++ runtime DLL missing: {0}' -f ($missingList -join ', ')) `
        -Detail (("pyd: {0}" -f $resolvedByPyd[0].Pyd)) `
        -Evidence ([pscustomobject]@{
            Missing = @($missingList)
            Pyds    = @($resolvedByPyd | ForEach-Object { $_.Pyd })
        }) `
        -RootCause 'The runtime''s greenlet extension links against the Visual C++ 2015-2022 runtime, which is not part of Windows. Without it the runtime starts, but the first database migration fails with "DLL load failed while importing _greenlet" and the desktop shows a migration-failed screen.' `
        -Remedy 'Install the Microsoft Visual C++ 2015-2022 Redistributable (x64) — winget install --id Microsoft.VCRedist.2015+.x64 -e --source winget — then restart Cairnly.'
}

# ── The unpacked runtime image ───────────────────────────────────────────────
#
# The packaged launcher unpacks a private Python into
# <runtime root>\versions\<version>\pyapp\<platform>\pyapp on first start, and
# PyApp treats the mere existence of that folder as "installed". If the unpack
# is interrupted (Cairnly closed, machine shut down) or an antivirus removes a file
# from it, the folder stays behind half-filled and every later start fails the
# same way:
#
#     DLL load failed while importing _sqlite3: The specified module could not be found.
#
# Neither self-repair path covers it. The app's warm-up probe is only
# `runtime.exe --version`, which imports cli.py and never reaches the database
# stack, so it passes on a broken image and `self restore` is never triggered;
# and the in-app "Repair runtime" restarts the daemon without touching the
# folder. The checks and the rebuild below are the two halves that close that
# gap, mirroring cairnly-restore-runtime.ps1 for the support path.

# What the image cannot start without. The first entry is the one this exists
# for: aiosqlite imports _sqlite3 on the way into local_runtime.main.
$script:RuntimeImageRequiredModules = @(
    'sqlite3',
    'greenlet._greenlet',
    'pydantic_core._pydantic_core'
)

# The runtime's own server module — the import that fails on a half-unpacked
# image, and the one a `--version` probe never reaches.
$script:RuntimeImageEntryModule = 'local_runtime.main'

# PyApp reads the install directory from this variable; the hyphens are part of
# the name (it is the uppercased project name).
$script:PyappInstallDirEnvKey = 'PYAPP_INSTALL_DIR_CAIRNLY-LOCAL-RUNTIME'

function Get-RuntimeImageDir {
    <#
      The unpacked image folder for one variant, as the launcher computes it:
      <runtime root>\versions\<version>\pyapp\<platform>\pyapp. Returns $null
      when no staged launcher names a version.

      Which version matters. A machine carries several after upgrades, and the
      one the app will start is NOT reliably the newest launcher on disk: on
      2026-10-27 a beta install at 26.1019.0-beta.24 had 26.1021.0-beta.52
      staged beside it, so "newest launcher" pointed at an image nothing was
      running. A user whose broken image is the active one would then get a
      clean report, or a rebuild of the wrong folder.

      The running daemon's runtime.lock records `pyapp_launcher`, which is the
      launcher it was started from — authoritative while the app is running.
      The registry's own `pyapp.dir`/instance record covers the window before
      the first daemon writes a lock. Modification time is only the last
      resort, for a machine that has never started this variant.
    #>
    param([object] $Variant)

    $versions = Join-Path $Variant.RuntimeRoot 'versions'
    if (-not (Test-Path -LiteralPath $versions)) { return $null }

    $launchers = @(Invoke-Safely -Context ("staged runtimes under {0}" -f $versions) -Action {
        Get-ChildItem -LiteralPath $versions -Directory -ErrorAction Stop | ForEach-Object {
            $version = $_
            Get-ChildItem (Join-Path $version.FullName 'packaged') -Recurse -Filter 'runtime.exe' -ErrorAction SilentlyContinue |
                Select-Object -First 1 |
                ForEach-Object {
                    [pscustomobject]@{
                        Version    = $version.Name
                        Platform   = $_.Directory.Name
                        Launcher   = $_.FullName
                        Modified   = $_.LastWriteTime
                        RuntimeDir = $version.FullName
                    }
                }
        }
    })
    if ($null -eq $launchers -or $launchers.Count -eq 0) { return $null }

    $active = Select-ActiveRuntimeLauncher -Variant $Variant -Launchers $launchers
    $chosen = $active.Launcher
    if ($null -eq $chosen) {
        $chosen = @($launchers | Sort-Object Modified -Descending) | Select-Object -First 1
    }
    $imageDir = Join-Path (Join-Path (Join-Path $chosen.RuntimeDir 'pyapp') $chosen.Platform) 'pyapp'
    return [pscustomobject]@{
        Version    = $chosen.Version
        Platform   = $chosen.Platform
        Launcher   = $chosen.Launcher
        ImageDir   = $imageDir
        PythonExe  = (Join-Path $imageDir 'python.exe')
        Source     = $active.Source
        All        = $launchers
    }
}

function Select-ActiveRuntimeLauncherFromInfo {
    <#
      The pure half of the version choice: match one recorded launcher path
      against the staged launchers. Separators and case are normalised because
      the same file is spelled both ways (WMI reports the file's own spelling,
      a CAIRNLY_HOME override keeps whatever the user typed).

      Returns {Launcher = <staged entry or $null>; Source = <where the path
      came from, for the report>}. A path that names nothing staged is not a
      target, however confidently it was recorded.
    #>
    param([string] $LauncherPath, [string] $Source, [object[]] $Launchers)

    $none = [pscustomobject]@{ Launcher = $null; Source = '' }
    if ([string]::IsNullOrWhiteSpace($LauncherPath)) { return $none }
    $wanted = ($LauncherPath -replace '\\', '/').TrimEnd('/')
    foreach ($candidate in @($Launchers)) {
        if ($null -eq $candidate) { continue }
        $actual = ([string] $candidate.Launcher) -replace '\\', '/'
        if ([string]::Equals($actual, $wanted, [StringComparison]::OrdinalIgnoreCase)) {
            return [pscustomobject]@{ Launcher = $candidate; Source = $Source }
        }
    }
    return $none
}

function Get-PyappDistributionCachePath {
    <#
      Where PyApp keeps its materialised copy of the embedded distribution.

      PyApp resolves this through ProjectDirs::from("", "", "pyapp"), which on
      Windows is %LOCALAPPDATA%\pyapp, then appends cache\distributions
      (app.rs: distributions_cache()). A restore writes the distribution there
      before unpacking it, so the approval prompt names this folder as changed
      too — it is per-user and shared by every variant, and it is NOT inside the
      Cairnly data directory, which is why the rebuild never reaches cairnly.db.

      LOCALAPPDATA is what ProjectDirs uses; the USERPROFILE fallback keeps the
      path printable on a stripped-down shell rather than returning empty.
    #>
    $localAppData = $env:LOCALAPPDATA
    if (-not $localAppData) { $localAppData = Join-Path $env:USERPROFILE 'AppData\Local' }
    return (Join-Path (Join-Path (Join-Path $localAppData 'pyapp') 'cache') 'distributions')
}

function Select-ActiveLauncherFromLocks {
    <#
      The launcher named by a runtime lock that belongs to a LIVE daemon.

      A lock file outlives the daemon that wrote it — it is only rewritten on
      the next start, so a killed or crashed runtime leaves its lock behind
      naming a pid that no longer exists. Trusting the file alone means a
      report can claim "selected by running daemon" for an image nothing is
      running, and then rebuild the wrong folder.

      So a lock counts only when its pid is alive; among the locks that do, the
      first one naming a staged launcher wins. Returns {Launcher; Source}, or
      the empty pair when no live daemon recorded a usable launcher.
    #>
    param(
        [object[]] $Locks = @(),
        [int[]]    $LivePids = @(),
        [object[]] $Launchers = @()
    )

    $none = [pscustomobject]@{ Launcher = $null; Source = '' }
    foreach ($lock in @($Locks)) {
        if ($null -eq $lock) { continue }
        if ($lock.PSObject.Properties.Name -notcontains 'Pid') { continue }
        if ($null -eq $lock.Pid) { continue }
        if ($LivePids -notcontains [int] $lock.Pid) { continue }
        if ($lock.PSObject.Properties.Name -notcontains 'Launcher') { continue }
        $found = Select-ActiveRuntimeLauncherFromInfo -LauncherPath ([string] $lock.Launcher) `
            -Source 'running daemon (runtime.lock)' -Launchers $Launchers
        if ($found.Launcher) { return $found }
    }
    return $none
}

function Get-RuntimeVersionDirFromInstallDir {
    <#
      ...\versions\<version>\pyapp\<platform>\pyapp  ->  ...\versions\<version>

      An instance record names its pyapp install dir, not the launcher; this is
      how that record is matched against the staged version folders.
    #>
    param([string] $InstallDir)

    if ([string]::IsNullOrWhiteSpace($InstallDir)) { return $null }
    $current = $InstallDir.TrimEnd('\', '/')
    for ($up = 0; $up -lt 3; $up++) {
        if ([string]::IsNullOrWhiteSpace($current)) { return $null }
        $current = Split-Path -Parent $current
    }
    return $current
}

function Select-ActiveRuntimeLauncher {
    <#
      The staged launcher the app would actually start for this variant, or
      {Launcher = $null; Source = ''} when nothing on disk says.

      Precedence, most authoritative first:

        runtime-lock  a daemon is running and recorded its own launcher
        registry      an instance record names its pyapp install dir
        newest        nothing has ever started; the newest staged launcher

      Both live sources name a path rather than a version, so they are matched
      against the staged launchers instead of trusted as a string: the file has
      to exist for a rebuild to act on it anyway.
    #>
    param([object] $Variant, [object[]] $Launchers)

    $none = [pscustomobject]@{ Launcher = $null; Source = '' }
    $list = @($Launchers)
    if ($list.Count -eq 0) { return $none }

    # 1. A running daemon records the launcher it was started from. Only a
    #    daemon whose pid is still alive: a lock left behind by a killed
    #    runtime names a dead pid and must outrank nothing.
    $lockRecords = @()
    foreach ($lock in @(Get-RuntimeLockInfo -Installed @($Variant))) {
        if (-not $lock.Path) { continue }
        $payload = Invoke-Safely -Context ("read pyapp_launcher from {0}" -f $lock.Path) -Action {
            Get-Content -LiteralPath $lock.Path -Raw -ErrorAction Stop | ConvertFrom-Json
        }
        if ($null -eq $payload) { continue }
        if ($payload.PSObject.Properties.Name -notcontains 'pyapp_launcher') { continue }
        $lockRecords += [pscustomobject]@{ Pid = $lock.Pid; Launcher = [string] $payload.pyapp_launcher }
    }
    if ($lockRecords.Count -gt 0) {
        $livePids = @(Invoke-Safely -Context 'live processes for the runtime image choice' -Action {
            Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { [int] $_.ProcessId }
        })
        $fromLock = Select-ActiveLauncherFromLocks -Locks $lockRecords -LivePids @($livePids) -Launchers $list
        if ($fromLock.Launcher) { return $fromLock }
    }

    # 2. The instance registry names the install dir for an instance that has
    #    not written a lock yet (the first start of a new client).
    $registry = Join-Path $Variant.RuntimeRoot 'registry\instances'
    if (Test-Path -LiteralPath $registry) {
        $records = Invoke-Safely -Context ("instance registry under {0}" -f $registry) -Action {
            Get-ChildItem -LiteralPath $registry -Filter '*.json' -ErrorAction SilentlyContinue |
                Sort-Object LastWriteTime -Descending |
                ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json }
        }
        foreach ($record in @($records)) {
            if ($null -eq $record) { continue }
            if ($record.PSObject.Properties.Name -notcontains 'pyapp') { continue }
            if ($null -eq $record.pyapp) { continue }
            if ($record.pyapp.PSObject.Properties.Name -notcontains 'installDir') { continue }
            $versionDir = Get-RuntimeVersionDirFromInstallDir -InstallDir ([string] $record.pyapp.installDir)
            if (-not $versionDir) { continue }
            foreach ($candidate in $list) {
                if ([string]::Equals(([string] $candidate.RuntimeDir).TrimEnd('\', '/'),
                                     $versionDir.TrimEnd('\', '/'),
                                     [StringComparison]::OrdinalIgnoreCase)) {
                    return [pscustomobject]@{ Launcher = $candidate; Source = 'instance registry' }
                }
            }
        }
    }

    return $none
}

function Get-RuntimeImageProbeSource {
    <#
      The probe run by the image's own python.exe. Kept as a string so the
      self-test can assert over it, and free of PowerShell so the image
      interpreter never parses anything it did not ship.
    #>
    param([string[]] $Required = $script:RuntimeImageRequiredModules, [string] $Entry = $script:RuntimeImageEntryModule)

    $required = ($Required | ForEach-Object { "'{0}'" -f $_ }) -join ', '
    return @"
import importlib, json, sys

REQUIRED = [$required]
BROKEN = (ImportError, OSError, SyntaxError, EOFError)

result = {'prefix': sys.prefix, 'failed': {}, 'entry': 'ok'}
for name in REQUIRED:
    try:
        importlib.import_module(name)
    except BaseException as exc:
        result['failed'][name] = '%s: %s' % (type(exc).__name__, exc)

try:
    importlib.import_module('$Entry')
except BaseException as exc:
    broken = isinstance(exc, BROKEN) or (isinstance(exc, ValueError) and 'marshal' in str(exc))
    result['entry'] = ('broken: ' if broken else 'inconclusive: ') + ('%s: %s' % (type(exc).__name__, exc))

print(json.dumps(result, ensure_ascii=True))
"@
}

function ConvertFrom-RuntimeImageProbe {
    <#
      Turn probe stdout into a verdict. Only a missing or truncated file counts
      as broken: an import that fails for another reason (a missing optional
      dependency, a settings error) must not send the repair down the wrong
      path or throw away a working image.
    #>
    param([string] $Stdout, [string] $Stderr = '', [int] $ExitCode = 0)

    $line = ''
    if ($Stdout) {
        $line = ($Stdout -split "`r?`n" | Where-Object { $_ -match '^\s*\{' } | Select-Object -Last 1)
    }
    if (-not $line) {
        $detail = (($Stderr -split "`r?`n") | Select-Object -Last 3) -join ' | '
        return [pscustomobject]@{
            State    = 'broken'
            Problems = @(("python.exe did not run (exit {0}): {1}" -f $ExitCode, $detail).Trim())
            Note     = $null
        }
    }

    $report = $null
    try { $report = $line | ConvertFrom-Json } catch { }
    if ($null -eq $report) {
        return [pscustomobject]@{ State = 'broken'; Problems = @('the probe did not return JSON'); Note = $null }
    }

    $problems = @()
    if ($report.failed) {
        foreach ($property in $report.failed.PSObject.Properties) {
            $problems += ("{0}: {1}" -f $property.Name, $property.Value)
        }
    }
    if ($report.entry -like 'broken:*') { $problems += ("{0}: {1}" -f $script:RuntimeImageEntryModule, $report.entry.Substring(7).Trim()) }

    $note = $null
    if ($report.entry -like 'inconclusive:*') { $note = ("{0} did not import: {1}" -f $script:RuntimeImageEntryModule, $report.entry.Substring(13).Trim()) }

    return [pscustomobject]@{
        State    = $(if ($problems.Count -gt 0) { 'broken' } else { 'healthy' })
        Problems = $problems
        Note     = $note
    }
}

function Invoke-RuntimeImageProbe {
    <#
      Run the probe with the image's own interpreter. -I and -B keep it off the
      user's site-packages and out of the image's __pycache__, so a diagnosis
      never writes into the tree it is judging.
    #>
    param([string] $PythonExe, [string] $Source, [int] $TimeoutSeconds = 300)

    $probePath = Join-Path $env:TEMP ("cairnly-image-probe-{0}.py" -f ([guid]::NewGuid().ToString('N').Substring(0, 8)))
    try {
        [IO.File]::WriteAllText($probePath, $Source, (New-Object Text.UTF8Encoding($false)))
        $out = [IO.Path]::GetTempFileName()
        $err = [IO.Path]::GetTempFileName()
        try {
            $process = Start-Process -FilePath $PythonExe -ArgumentList @('-I', '-B', ('"{0}"' -f $probePath)) `
                -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err `
                -WorkingDirectory $env:TEMP -ErrorAction Stop
            $null = $process.Handle
            if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
                try { $process.Kill() } catch { }
                return [pscustomobject]@{ State = 'broken'; Problems = @(("the probe timed out after {0}s" -f $TimeoutSeconds)); Note = $null }
            }
            return ConvertFrom-RuntimeImageProbe -Stdout ([IO.File]::ReadAllText($out)) `
                -Stderr ([IO.File]::ReadAllText($err)) -ExitCode $process.ExitCode
        } finally {
            Remove-Item -LiteralPath $out, $err -Force -ErrorAction SilentlyContinue
        }
    } catch {
        return [pscustomobject]@{ State = 'broken'; Problems = @($_.Exception.Message); Note = $null }
    } finally {
        Remove-Item -LiteralPath $probePath -Force -ErrorAction SilentlyContinue
    }
}

function Invoke-RuntimeImageCheck {
    <#
      Does each installed variant's unpacked runtime image still load the
      native modules the daemon needs? This is the check the app's own warm-up
      does not do, and the one whose failure mode is a runtime that exits
      before /health every single launch.
    #>
    $installed = @($script:Facts['variants'] | Where-Object { $_.Present })
    if ($installed.Count -eq 0) { return }

    $images = @()
    foreach ($item in $installed) {
        $image = Invoke-Safely -Context ("runtime image under {0}" -f $item.RuntimeRoot) -Action {
            Get-RuntimeImageDir -Variant $item
        }
        if ($null -eq $image) { continue }
        $image | Add-Member -NotePropertyName Variant -NotePropertyValue $item.Name -Force
        $images += $image
    }
    $script:Facts['runtimeImages'] = $images
    if ($images.Count -eq 0) { return }

    foreach ($image in $images) {
        $label = ("runtime.image.{0}" -f $image.Variant)
        # Naming how the version was chosen is what keeps a clean report
        # trustworthy: "newest" means nothing recorded which image is active,
        # so the target may not be the one the user is actually running.
        $selection = ("selected by {0}" -f $(if ($image.Source) { $image.Source } else { 'newest staged launcher (no running daemon recorded one)' }))
        if (-not (Test-Path -LiteralPath $image.PythonExe)) {
            Add-Finding -Id $label -Severity 'info' `
                -Title ("Runtime image {0} is not unpacked yet" -f $image.Version) `
                -Detail ("{0}`n{1}" -f $image.ImageDir, $selection) `
                -Evidence $image
            continue
        }

        $verdict = Invoke-RuntimeImageProbe -PythonExe $image.PythonExe -Source (Get-RuntimeImageProbeSource)
        if ($verdict.State -eq 'healthy') {
            $detail = ("{0}`n{1} native module(s) and {2} import`n{3}" -f $image.ImageDir, $script:RuntimeImageRequiredModules.Count, $script:RuntimeImageEntryModule, $selection)
            if ($verdict.Note) { $detail = ("{0}`nnote: {1}" -f $detail, $verdict.Note) }
            Add-Finding -Id $label -Severity 'ok' `
                -Title ("Runtime image {0} loads its native modules" -f $image.Version) `
                -Detail $detail
            continue
        }

        $image | Add-Member -NotePropertyName Problems -NotePropertyValue $verdict.Problems -Force
        Add-Finding -Id $label -Severity 'fail' `
            -Title ("Runtime image {0} is damaged: {1}" -f $image.Version, ($verdict.Problems -join '; ')) `
            -Detail ("{0}`n{1}`n{2}`nThe folder exists, so the launcher treats it as installed and reuses it;`nthe app''s --version warm-up never reaches these imports." -f $image.ImageDir, (($verdict.Problems | ForEach-Object { "  $_" }) -join "`n"), $selection) `
            -Evidence $image `
            -RootCause 'The unpacked runtime image is incomplete or has had files removed from it. The launcher decides "installed" from the folder existing, so every start reuses the damaged tree and the daemon exits during import — typically "DLL load failed while importing _sqlite3", which is what aiosqlite imports on the way into local_runtime.main. An interrupted unpack (Cairnly closed or killed, machine shut down) and an antivirus removing a file from the folder both produce this. The app cannot repair it on its own: its warm-up runs only --version, which does not import the database stack, and the in-app repair restarts the daemon without re-extracting.' `
            -Remedy 'Run this script with -Fix to rebuild the image from the packaged launcher. If it is damaged again straight after the rebuild, add an exclusion for the runtime folder in your antivirus.'
    }
}

function Test-DirectoryWritable {
    param([object] $Target)

    $probeFile = Join-Path $Target.Path (".cairnly-doctor-{0}.tmp" -f ([guid]::NewGuid().ToString('N').Substring(0, 8)))
    $writable = $false
    $failureMessage = ''
    try {
        [IO.File]::WriteAllText($probeFile, 'cairnly-doctor')
        $writable = $true
    } catch {
        $failureMessage = $_.Exception.Message
    } finally {
        Invoke-Safely -Context 'cleanup probe' -Action {
            if (Test-Path -LiteralPath $probeFile) { Remove-Item -LiteralPath $probeFile -Force }
        } | Out-Null
    }

    if ($writable) { return }

    $acl = Invoke-Safely -Context 'acl' -Action { Get-Acl -LiteralPath $Target.Path }
    $ownerText = ''
    if ($acl) { $ownerText = ("owner: {0}" -f $acl.Owner) }

    Add-Finding -Id ("acl.{0}" -f ($Target.Path -replace '[^A-Za-z0-9]', '_')) -Severity 'fail' `
        -Title ("Cannot write to {0}" -f $Target.Path) `
        -Detail ("{0}`n{1}" -f $failureMessage, $ownerText) `
        -Evidence ([pscustomobject]@{ Path = $Target.Path; Owner = $(if ($acl) { $acl.Owner } else { '' }) }) `
        -RootCause 'The Cairnly data directory is not writable by this account. It is usually owned by an administrator after Cairnly was once launched elevated, or a folder-protection policy denies writes.' `
        -Remedy 'Restore ownership and permissions for the current user, or add the folder to the protection policy allow list.'
}

function Invoke-SecuritySoftwareChecks {
    $products = Invoke-Safely -Context 'antivirus' -Action {
        Get-CimInstance -Namespace 'root/SecurityCenter2' -ClassName AntiVirusProduct -ErrorAction SilentlyContinue
    }
    if ($products) {
        $names = @($products | ForEach-Object { $_.displayName })
        $script:Facts['antivirus'] = $names
        Add-Finding -Id 'sec.av' -Severity 'info' -Title ("Antivirus registered: {0}" -f ($names -join ', ')) `
            -Detail 'Real-time scanning of the Cairnly data folder is a common source of sharing violations during database migration.'
    }

    $preference = Invoke-Safely -Context 'defender preferences' -Action { Get-MpPreference -ErrorAction SilentlyContinue }
    if ($null -eq $preference) { return }

    $exclusions = @()
    if ($preference.PSObject.Properties.Name -contains 'ExclusionPath' -and $preference.ExclusionPath) {
        $exclusions = @($preference.ExclusionPath)
    }
    $script:Facts['defenderExclusions'] = $exclusions

    $installed = @($script:Facts['variants'] | Where-Object { $_.Present })
    $unexcluded = @()
    foreach ($item in $installed) {
        $covered = $false
        foreach ($exclusion in $exclusions) {
            if ($item.CairnlyHome -like ("{0}*" -f $exclusion)) { $covered = $true; break }
        }
        if (-not $covered) { $unexcluded += $item.CairnlyHome }
    }
    if ($unexcluded.Count -gt 0) {
        Add-Finding -Id 'sec.exclusion' -Severity 'info' -Title 'Cairnly data folders are not excluded from Defender' `
            -Detail (($unexcluded -join "`n")) -Evidence $unexcluded `
            -RootCause 'Real-time scanning opens files Cairnly is writing. During migration or rebuild that surfaces as a sharing violation or WinError 5.' `
            -Remedy 'Add the Cairnly data folder as a Defender exclusion (needs administrator).'
    }

    if ($preference.PSObject.Properties.Name -contains 'EnableControlledFolderAccess' -and
        $preference.EnableControlledFolderAccess -eq 1) {
        Add-Finding -Id 'sec.cfa' -Severity 'warn' -Title 'Controlled Folder Access is enabled' `
            -Detail 'Ransomware protection blocks unrecognised applications from writing to protected folders, and reports it to the application as access denied.' `
            -RootCause 'Controlled Folder Access denies Cairnly write access to a protected location.' `
            -Remedy 'Add the Cairnly executable and the runtime launcher to the Controlled Folder Access allow list (needs administrator).'
    }

    if ($preference.PSObject.Properties.Name -contains 'AttackSurfaceReductionRules_Ids' -and
        $preference.AttackSurfaceReductionRules_Ids) {
        Add-Finding -Id 'sec.asr' -Severity 'info' `
            -Title ("{0} Attack Surface Reduction rule(s) active" -f @($preference.AttackSurfaceReductionRules_Ids).Count) `
            -Detail 'ASR rules can block a signed application from launching child processes. Cairnly starts a Python runtime and MCP servers as children.' `
            -RootCause 'An ASR rule blocking child-process creation stops the runtime or its MCP servers from launching.' `
            -Remedy 'Check the Defender operational log for ASR blocks naming Cairnly, then exclude it.'
    }

    # OneDrive and other sync clients turn the user profile into a reparse
    # point and keep handles open on everything inside it.
    foreach ($item in $installed) {
        $info = Invoke-Safely -Context 'reparse check' -Action { Get-Item -LiteralPath $item.CairnlyHome -Force }
        if ($info -and $info.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            Add-Finding -Id ("sec.reparse.{0}" -f $item.Name) -Severity 'warn' `
                -Title ("{0} is a reparse point" -f $item.CairnlyHome) `
                -Detail 'A redirected or synced folder holds open handles and can fail writes while the sync client is busy.' `
                -RootCause 'The Cairnly data directory is redirected into a cloud-synced location.' `
                -Remedy 'Move the Cairnly data directory out of the synced folder, or exclude it from sync.'
        }
    }
}

function Invoke-EventLogScan {
    # Event logs are where a blocked write or a killed process leaves the only
    # evidence, once the application has already reported a generic error.
    $since = (Get-Date).AddDays(-7)
    $entries = @()

    $application = Invoke-Safely -Context 'application log' -Action {
        Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $since; Level = 1, 2 } -MaxEvents 300 -ErrorAction SilentlyContinue
    }
    foreach ($event in @($application)) {
        if ($event.Message -and $event.Message -match '(?i)cairnly|local_runtime|electron') {
            $entries += [pscustomobject]@{
                Log = 'Application'; Time = $event.TimeCreated; Id = $event.Id
                Provider = $event.ProviderName; Message = (ConvertTo-RedactedText $event.Message)
            }
        }
    }

    $defender = Invoke-Safely -Context 'defender log' -Action {
        Get-WinEvent -FilterHashtable @{
            LogName   = 'Microsoft-Windows-Windows Defender/Operational'
            StartTime = $since
            Id        = 1121, 1122, 1123, 1124, 1006, 1007, 1116, 1117
        } -MaxEvents 100 -ErrorAction SilentlyContinue
    }
    foreach ($event in @($defender)) {
        $entries += [pscustomobject]@{
            Log = 'Defender'; Time = $event.TimeCreated; Id = $event.Id
            Provider = $event.ProviderName; Message = (ConvertTo-RedactedText $event.Message)
        }
    }
    $script:Facts['eventLog'] = $entries

    $defenderBlocks = @($entries | Where-Object { $_.Log -eq 'Defender' -and $_.Message -match '(?i)cairnly|local_runtime|python' })
    if ($defenderBlocks.Count -gt 0) {
        Add-Finding -Id 'evt.defender' -Severity 'fail' `
            -Title ("Defender logged {0} action(s) naming Cairnly" -f $defenderBlocks.Count) `
            -Detail ((@($defenderBlocks) | Select-Object -First 3 | ForEach-Object { "{0} id {1}: {2}" -f $_.Time, $_.Id, ($_.Message -split "`n")[0] }) -join "`n") `
            -Evidence $defenderBlocks `
            -RootCause 'Windows Defender blocked or quarantined a Cairnly component. Access denied and missing-file errors follow.' `
            -Remedy 'Restore the quarantined item and add an exclusion for the Cairnly install and data folders.'
    }

    $appErrors = @($entries | Where-Object { $_.Log -eq 'Application' })
    if ($appErrors.Count -gt 0) {
        Add-Finding -Id 'evt.application' -Severity 'info' `
            -Title ("{0} Cairnly-related application error(s) in the last 7 days" -f $appErrors.Count) `
            -Detail ((@($appErrors) | Select-Object -First 3 | ForEach-Object { "{0} {1}: {2}" -f $_.Time, $_.Provider, ($_.Message -split "`n")[0] }) -join "`n") `
            -Evidence $appErrors
    }
}

# ═══════════════════════════════════════════════════════════════════════════
#  5. Root-cause correlation
# ═══════════════════════════════════════════════════════════════════════════

function Resolve-RootCause {
    Write-Section 'Root causes'

    $problems = @($script:Findings | Where-Object { $_.Severity -eq 'fail' -or $_.Severity -eq 'warn' })
    if ($problems.Count -eq 0) {
        Write-Host '  Nothing failed. Cairnly has what it needs on this machine.' -ForegroundColor Green
        return @()
    }

    $causes = @()
    foreach ($finding in $problems) {
        if (-not $finding.RootCause) { continue }
        $causes += [pscustomobject]@{
            Severity  = $finding.Severity
            Rank      = (Get-SeverityRank $finding.Severity)
            Id        = $finding.Id
            Title     = $finding.Title
            RootCause = $finding.RootCause
            Remedy    = $finding.Remedy
        }
    }

    $ordered = @($causes | Sort-Object Rank, Id)
    $index = 1
    foreach ($cause in $ordered) {
        $colour = 'Yellow'
        if ($cause.Severity -eq 'fail') { $colour = 'Red' }
        Write-Host ("  {0}. {1}" -f $index, $cause.Title) -ForegroundColor $colour
        Write-Host ("     cause : {0}" -f $cause.RootCause) -ForegroundColor Gray
        if ($cause.Remedy) {
            Write-Host ("     remedy: {0}" -f $cause.Remedy) -ForegroundColor Gray
        }
        $index++
    }
    return $ordered
}

# ═══════════════════════════════════════════════════════════════════════════
#  6. Mitigation — never without permission
# ═══════════════════════════════════════════════════════════════════════════

function Request-Approval {
    param(
        [string] $Title,
        [string] $WhatItDoes,
        [string] $Reversible = 'yes',
        [switch] $RequiresAdmin
    )
    Write-Host ''
    Write-Host ("  FIX: {0}" -f $Title) -ForegroundColor Cyan
    foreach ($line in ($WhatItDoes -split "`n")) {
        Write-Host ("       {0}" -f $line) -ForegroundColor Gray
    }
    Write-Host ("       reversible: {0}" -f $Reversible) -ForegroundColor DarkGray
    if ($RequiresAdmin) {
        Write-Host '       requires administrator' -ForegroundColor DarkGray
        if (-not (Test-IsAdministrator)) {
            Write-Host '       skipped: re-run this script from an elevated prompt' -ForegroundColor Yellow
            return $false
        }
    }
    if ($Yes) {
        Write-Host '       approved by -Yes' -ForegroundColor DarkGray
        return $true
    }
    # No console (piped stdin, a scheduled task, CI): treat the absence of an
    # answer as "no" rather than crashing halfway through the fix list.
    try {
        $answer = Read-Host '       Apply this fix? [y/N]'
    } catch {
        Write-Host '       no console to ask on; declining. Re-run with -Yes to approve in advance.' -ForegroundColor Yellow
        return $false
    }
    return ($answer -match '^(y|yes)$')
}

function Register-Mitigation {
    param([string] $Title, [string] $Outcome, [string] $Detail = '')
    [void] $script:Mitigations.Add([pscustomobject]@{
        Title = $Title; Outcome = $Outcome; Detail = $Detail
    })
    $colour = 'Gray'
    if ($Outcome -eq 'applied') { $colour = 'Green' }
    if ($Outcome -eq 'failed') { $colour = 'Red' }
    Write-Host ("       -> {0} {1}" -f $Outcome, $Detail) -ForegroundColor $colour
}

function Invoke-Mitigations {
    Write-Section 'Mitigation'

    if (-not $Fix) {
        Write-Host '  Re-run with -Fix to apply the remedies above (each one asks first).' -ForegroundColor Gray
        return
    }

    # One list, executed here and asserted by -SelfTest. A repair that is
    # defined but missing from this list is dead code, and the damaged-image
    # rebuild is worth nothing to the user if it is never offered — the exact
    # gap this doctor exists to close. Keeping the list as the only call site
    # means "wired in" is structural rather than something a text match on
    # this file has to police.
    foreach ($name in $script:RepairSequence) {
        $repair = Get-Command -Name $name -CommandType Function -ErrorAction SilentlyContinue
        if ($null -eq $repair) {
            Register-Mitigation $name 'failed' 'the repair function is missing from this script'
            continue
        }
        & $name
    }
}

function Repair-StaleLock {
    $stale = @($script:Findings | Where-Object { $_.Id -like 'port.stale.*' -and $_.Evidence })
    foreach ($finding in $stale) {
        $lock = $finding.Evidence
        if (-not $lock.Path -or -not (Test-Path -LiteralPath $lock.Path)) { continue }
        $approved = Request-Approval -Title 'Remove the stale runtime lock' `
            -WhatItDoes ("Delete {0}.`nThe daemon it names is not serving, so clients keep dialling a dead port.`nCairnly writes a fresh lock on its next start." -f $lock.Path) `
            -Reversible 'the file is recreated automatically on next start'
        if (-not $approved) { Register-Mitigation 'Remove stale runtime lock' 'declined'; continue }
        try {
            Remove-Item -LiteralPath $lock.Path -Force -ErrorAction Stop
            Register-Mitigation 'Remove stale runtime lock' 'applied' $lock.Path
        } catch {
            Register-Mitigation 'Remove stale runtime lock' 'failed' $_.Exception.Message
        }
    }
}

function Stop-OrphanRuntime {
    $finding = @($script:Findings | Where-Object { $_.Id -eq 'proc.orphan' }) | Select-Object -First 1
    if ($null -eq $finding -or $null -eq $finding.Evidence) { return }
    foreach ($orphan in @($finding.Evidence)) {
        $approved = Request-Approval -Title ("Stop orphaned runtime pid {0}" -f $orphan.ProcessId) `
            -WhatItDoes ("Terminate pid {0} ({1}).`nIt has no live parent, so no window is attached to it, but it still holds the port and the database.`nUnsaved streaming output in that process is lost." -f $orphan.ProcessId, $orphan.Name) `
            -Reversible 'no; the process is terminated (Cairnly restarts it on next launch)'
        if (-not $approved) { Register-Mitigation ("Stop orphaned runtime {0}" -f $orphan.ProcessId) 'declined'; continue }
        try {
            Stop-Process -Id $orphan.ProcessId -Force -ErrorAction Stop
            Register-Mitigation ("Stop orphaned runtime {0}" -f $orphan.ProcessId) 'applied'
        } catch {
            Register-Mitigation ("Stop orphaned runtime {0}" -f $orphan.ProcessId) 'failed' $_.Exception.Message
        }
    }
}

function Restart-CairnlyDesktop {
    <#
      The remedy for net.egress.perprocess: a full restart of the desktop app.

      Restarting the daemon is the obvious smaller step and it does not work —
      the daemon comes back with the same dead egress because it inherits it
      from the app. Stop-OrphanRuntime above is the right tool for a daemon
      whose parent is already gone; this one is for a daemon whose parent is
      alive and is itself the problem.
    #>
    $findings = @($script:Findings | Where-Object { $_.Id -like 'net.egress.perprocess.*' })
    if ($findings.Count -eq 0) { return }

    $all = Invoke-Safely -Context 'process list for restart' -Action { Get-CimInstance Win32_Process }
    if ($null -eq $all) {
        Register-Mitigation 'Restart the Cairnly desktop app' 'failed' 'could not enumerate processes'
        return
    }

    $mains = @(Get-DesktopMainProcess -Processes $all)
    if ($mains.Count -eq 0) {
        Register-Mitigation 'Restart the Cairnly desktop app' 'failed' 'no running desktop process found to restart'
        return
    }

    foreach ($main in $mains) {
        $exe = $main.ExecutablePath
        $imageName = [IO.Path]::GetFileName($exe)

        $approved = Request-Approval -Title ("Restart {0}" -f [IO.Path]::GetFileNameWithoutExtension($exe)) `
            -WhatItDoes ("Stop every {0} process and every runtime daemon, then launch {1} again and wait up to {2}s for the new daemon to report whether it can reach the network.`nUp to {3} further attempt(s) if it cannot.`nThe daemon inherits its broken egress from the app, so restarting the daemon alone does not clear this.`nUnsent chat input and streaming output in the app are lost." -f $imageName, $exe, $RestartWaitSeconds, $RestartRetries) `
            -Reversible 'no; the app is terminated and relaunched'
        if (-not $approved) { Register-Mitigation 'Restart the Cairnly desktop app' 'declined'; continue }

        $attempt = 0
        while ($true) {
            $attempt++
            $killed = @()

            # Re-enumerated every attempt: the pids from the diagnosis are gone
            # by the second pass, and a retry must kill what is running now.
            $snapshot = @(Invoke-Safely -Context 'process list for restart' -Action { Get-CimInstance Win32_Process })
            # Every process of this image, not just the children: renderers, GPU and
            # utility processes all hold the single-instance lock.
            $family = @($snapshot | Where-Object { $_.ExecutablePath -eq $exe })
            # The daemons go too. A surviving daemon keeps its port and the app can
            # reattach to it, which would restore the exact state being cleared.
            $daemons = @($snapshot | Where-Object {
                $_.Name -eq 'python.exe' -and $_.ExecutablePath -match '(?i)\\\.cairnly[a-z-]*\\'
            })

            try {
                foreach ($process in @($family + $daemons)) {
                    $killed += [int] $process.ProcessId
                    Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
                }
                Start-Sleep -Seconds 6

                # Electron holds a single-instance lock. Launching while the old
                # process is still dying hands off to it and no window appears, so
                # the relaunch would silently do nothing.
                $remaining = @(Invoke-Safely -Context 'restart verification' -Action {
                    Get-CimInstance Win32_Process -Filter ("Name='{0}'" -f $imageName) -ErrorAction SilentlyContinue
                })
                if ($remaining.Count -gt 0) {
                    Register-Mitigation 'Restart the Cairnly desktop app' 'failed' `
                        ("{0} {1} process(es) still running; not relaunching" -f $remaining.Count, $imageName)
                    break
                }

                Start-Process -FilePath $exe -ErrorAction Stop
            } catch {
                Register-Mitigation 'Restart the Cairnly desktop app' 'failed' $_.Exception.Message
                break
            }

            Write-Host ("       relaunched; waiting up to {0}s for the new daemon's verdict" -f $RestartWaitSeconds) -ForegroundColor DarkGray
            $verdict = Wait-ForDaemonEgress -TimeoutSeconds $RestartWaitSeconds -ExcludePids $killed

            if ($null -eq $verdict) {
                Register-Mitigation 'Restart the Cairnly desktop app' 'applied' `
                    ("{0}; no daemon answered within {1}s, so its egress is unverified" -f $exe, $RestartWaitSeconds)
                break
            }
            if ($verdict.Healthy) {
                Register-Mitigation 'Restart the Cairnly desktop app' 'applied' `
                    ("egress restored: the daemon on port {0} reaches the network" -f $verdict.Port)
                break
            }
            if ($attempt -gt $RestartRetries) {
                Register-Mitigation 'Restart the Cairnly desktop app' 'failed' `
                    ("relaunched {0} time(s); the daemon on port {1} still cannot reach the network. Some launches come up working and some do not, with no pattern this script can see - identify the filter with an elevated 'netsh wfp show netevents' rather than restarting again." -f $attempt, $verdict.Port)
                break
            }

            # If processes this script starts are themselves refused, more
            # restarts from here will not help. Say so instead of spending
            # another two of the user's sessions finding out.
            $probe = Invoke-FreshProcessEgressProbe -Targets @($script:Facts['networkTargets'])
            if ($probe -and (Test-DenyWindowOpen -ProbeResults $probe.Results)) {
                Register-Mitigation 'Restart the Cairnly desktop app' 'failed' `
                    ("relaunched {0} time(s) and stopping there: processes this script starts are refused too, so the refusal follows this shell. Start Cairnly from the Start menu, or run this script from a fresh session." -f $attempt)
                break
            }

            if ($RestartBackoffSeconds -gt 0) {
                Write-Host ("       still dead after attempt {0} of {1}; waiting {2}s before the next" -f $attempt, ($RestartRetries + 1), $RestartBackoffSeconds) -ForegroundColor Yellow
                Start-Sleep -Seconds $RestartBackoffSeconds
            } else {
                Write-Host ("       still dead after attempt {0} of {1}; retrying" -f $attempt, ($RestartRetries + 1)) -ForegroundColor Yellow
            }
        }
    }
}

function Get-DaemonEgressVerdict {
    <#
      A serving daemon's own answer to "can you reach the network", read fresh
      from the lock files rather than from the diagnosis: after a restart the
      port, the pid and the lock have all changed.
    #>
    param([int[]] $ExcludePids = @())

    $installed = @($script:Facts['variants'] | Where-Object { $_.Present })
    foreach ($lock in @(Get-RuntimeLockInfo -Installed $installed)) {
        if (-not $lock.Port) { continue }
        $result = Invoke-LocalHttp -Url ("http://127.0.0.1:{0}/health" -f $lock.Port)
        if (-not $result.Answered -or $result.StatusCode -ne 200) { continue }

        $body = $null
        try { $body = $result.Body | ConvertFrom-Json } catch { continue }
        if ($null -eq $body) { continue }

        $daemonPid = 0
        if ($body.PSObject.Properties.Name -contains 'pid') { $daemonPid = [int] $body.pid }
        # The daemon we just killed can still own a lock file for a moment.
        if (@($ExcludePids) -contains $daemonPid) { continue }

        $reasons = @{}
        $observed = $null
        try { $observed = $body.connectivity.observed } catch { $observed = $null }
        if ($observed -and $observed.reasons) {
            foreach ($property in $observed.reasons.PSObject.Properties) {
                $reasons[$property.Name] = [string] $property.Value
            }
        }
        $gateway = $null
        if ($body.PSObject.Properties.Name -contains 'gateway_reachable') { $gateway = $body.gateway_reachable }

        return [pscustomobject]@{
            Port    = $lock.Port
            Pid     = $daemonPid
            Reasons = $reasons
            Healthy = (Test-DaemonEgressHealthy -Reasons $reasons -GatewayReachable $gateway)
        }
    }
    return $null
}

function Wait-ForDaemonEgress {
    <#
      Wait for the relaunched app to bring a daemon up, then say whether it can
      reach anything.

      "applied" is not "fixed". On 2026-09-09 three consecutive restarts came
      back with exactly the same dead egress and every one of them was reported
      as a success, because Start-Process had returned and nothing looked again.
    #>
    param([int] $TimeoutSeconds, [int[]] $ExcludePids = @())

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $last = $null
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 3
        $verdict = Get-DaemonEgressVerdict -ExcludePids $ExcludePids
        if ($null -eq $verdict) { continue }
        $last = $verdict
        if ($verdict.Healthy) { return $verdict }
    }
    return $last
}

function Repair-LockedFile {
    <#
      Holders are re-resolved here rather than reused from the diagnosis.

      By the time this runs, Stop-OrphanRuntime and Restart-CairnlyDesktop have
      usually closed the holder already, and killing a pid that no longer
      exists reported three failed mitigations per run for a problem that was
      solved two fixes earlier.
    #>
    $locked = @($script:Facts['lockedFiles'])
    foreach ($entry in $locked) {
        if ($null -eq $entry) { continue }
        $name = [IO.Path]::GetFileName($entry.Target.Path)

        $recheck = Test-FileReplaceable -Path $entry.Target.Path
        if ($recheck -and $recheck.Replaceable) {
            Register-Mitigation ("Close holder of {0}" -f $name) 'skipped' 'an earlier fix already released it'
            continue
        }

        $holders = @(Get-FileHolder -Path $entry.Target.Path)
        if ($holders.Count -eq 0) {
            Register-Mitigation ("Close holder of {0}" -f $name) 'skipped' `
                'still locked, but no holder can be attributed (filter driver)'
            continue
        }

        foreach ($holder in $holders) {
            $approved = Request-Approval -Title ("Close pid {0} ({1}) so {2} can be replaced" -f $holder.ProcessId, $holder.Name, [IO.Path]::GetFileName($entry.Target.Path)) `
                -WhatItDoes ("Terminate pid {0} ({1}).`nIt holds {2} without sharing delete access, which blocks database migration and rebuild.`nSave any work in that application first." -f $holder.ProcessId, $holder.Name, $entry.Target.Path) `
                -Reversible 'no; the process is terminated'
            if (-not $approved) { Register-Mitigation ("Close holder {0}" -f $holder.ProcessId) 'declined'; continue }
            try {
                Stop-Process -Id $holder.ProcessId -Force -ErrorAction Stop
                Start-Sleep -Milliseconds 400
                $probe = Test-FileReplaceable -Path $entry.Target.Path
                if ($probe -and $probe.Replaceable) {
                    Register-Mitigation ("Close holder {0}" -f $holder.ProcessId) 'applied' 'file is now replaceable'
                } else {
                    Register-Mitigation ("Close holder {0}" -f $holder.ProcessId) 'applied' 'process stopped, file still locked by something else'
                }
            } catch {
                Register-Mitigation ("Close holder {0}" -f $holder.ProcessId) 'failed' $_.Exception.Message
            }
        }
    }
}

function Repair-PortReservation {
    $blocked = @($script:Findings | Where-Object { $_.Id -like 'port.blocked.*' -or $_.Id -eq 'port.excluded' })
    $needsFix = @($blocked | Where-Object { $_.Severity -eq 'fail' -or $_.Severity -eq 'warn' })
    if ($needsFix.Count -eq 0) { return }

    $approved = Request-Approval -Title 'Release the reserved TCP port ranges' `
        -WhatItDoes ("Restart the Windows NAT service (net stop winnat; net start winnat).`nHyper-V, WSL2 and Docker reserve ephemeral port blocks through it; restarting releases them so Cairnly can bind again.`nRunning containers, WSL distributions and VM networking lose connectivity briefly and may need restarting.") `
        -Reversible 'the reservations are re-created as containers restart' `
        -RequiresAdmin
    if (-not $approved) { Register-Mitigation 'Release reserved port ranges' 'declined'; return }

    try {
        $stop = & net stop winnat 2>&1
        $start = & net start winnat 2>&1
        $after = @(Get-ExcludedPortRange -Lines @((& netsh int ipv4 show excludedportrange protocol=tcp 2>&1) | ForEach-Object { [string] $_ }))
        Register-Mitigation 'Release reserved port ranges' 'applied' ("{0} range(s) remain" -f $after.Count)
        Write-Verbose (@($stop) -join "`n")
        Write-Verbose (@($start) -join "`n")
    } catch {
        Register-Mitigation 'Release reserved port ranges' 'failed' $_.Exception.Message
    }
}

function Repair-DataDirectoryPermission {
    $denied = @($script:Findings | Where-Object { $_.Id -like 'acl.*' -and $_.Evidence })
    foreach ($finding in $denied) {
        $path = $finding.Evidence.Path
        if (-not $path -or -not (Test-Path -LiteralPath $path)) { continue }
        $account = "$env:USERDOMAIN\$env:USERNAME"
        $approved = Request-Approval -Title ("Give {0} full control of {1}" -f $account, $path) `
            -WhatItDoes ("Run: icacls `"{0}`" /grant `"{1}`":(OI)(CI)F /T`nThis restores write access to the Cairnly data folder for the signed-in user.`nIt widens permissions on that folder only." -f $path, $account) `
            -Reversible 'permissions can be reset, but the previous ACL is not saved automatically'
        if (-not $approved) { Register-Mitigation 'Repair data folder permissions' 'declined'; continue }
        try {
            $output = & icacls $path /grant ("{0}:(OI)(CI)F" -f $account) /T 2>&1
            Register-Mitigation 'Repair data folder permissions' 'applied' (@($output) | Select-Object -Last 1)
        } catch {
            Register-Mitigation 'Repair data folder permissions' 'failed' $_.Exception.Message
        }
    }
}

function Repair-MissingVcruntime {
    $finding = @($script:Findings | Where-Object { $_.Id -eq 'deps.vcruntime' -and $_.Severity -eq 'fail' }) | Select-Object -First 1
    if ($null -eq $finding -or $null -eq $finding.Evidence) { return }
    $missing = @($finding.Evidence.Missing)
    if ($missing.Count -eq 0) { return }

    $approved = Request-Approval -Title ("Install the Microsoft Visual C++ 2015-2022 Redistributable (x64)") `
        -WhatItDoes ("Run: winget install --id Microsoft.VCRedist.2015+.x64 -e --source winget`nThe runtime''s greenlet extension needs {0}, which is not part of Windows and is missing here.`nWithout it the runtime starts but the first database migration fails with`n`"DLL load failed while importing _greenlet`", shown as a migration-failed screen.`nInstalling the redistributable adds the DLLs to System32 for all users." -f ($missing -join ' and ')) `
        -Reversible 'yes: winget uninstall --id Microsoft.VCRedist.2015+.x64' `
        -RequiresAdmin
    if (-not $approved) { Register-Mitigation 'Install VC++ redistributable' 'declined'; return }

    $winget = Get-CommandPath 'winget'
    if (-not $winget) {
        Register-Mitigation 'Install VC++ redistributable' 'failed' `
            'winget is not available on this machine. Download https://aka.ms/vs/17/release/vc_redist.x64.exe and run it, then restart Cairnly.'
        return
    }

    try {
        # --silent keeps winget's interactive progress UI from taking over the
        # console; --accept-package-agreements --accept-source-agreements lets
        # an unattended -Yes run complete without a hidden prompt blocking it.
        $output = & $winget install --id Microsoft.VCRedist.2015+.x64 -e --source winget --silent `
            --accept-package-agreements --accept-source-agreements 2>&1
        $text = @($output) -join "`n"

        # Re-check rather than trusting the installer's exit code: an
        # "already installed" for an older build does not prove the missing
        # DLL landed. The redist installs to System32, which is on every
        # search path the loader uses.
        $systemRoot = $env:SystemRoot
        if (-not $systemRoot) { $systemRoot = "$env:SystemDrive\Windows" }
        $resolved = @()
        $stillMissing = @()
        foreach ($dll in $missing) {
            $candidate = Join-Path (Join-Path $systemRoot 'System32') $dll
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { $resolved += $candidate } else { $stillMissing += $dll }
        }

        if ($stillMissing.Count -eq 0) {
            Register-Mitigation 'Install VC++ redistributable' 'applied' ($resolved -join ', ')
        } else {
            Register-Mitigation 'Install VC++ redistributable' 'applied' `
                ("installer ran but {0} still not in System32; re-run with -Verbose to read the winget output" -f ($stillMissing -join ', '))
            Write-Verbose $text
        }
    } catch {
        Register-Mitigation 'Install VC++ redistributable' 'failed' $_.Exception.Message
    }
}

function Repair-RuntimeImage {
    <#
      Rebuild a damaged unpacked runtime image.

      This is the half the app does not do. PyApp decides "installed" from the
      folder existing, so restarting the daemon (the in-app repair) always
      reuses the damaged tree. `self restore` is the launcher's own "remove the
      installation and install it again" (self_cmd/restore.rs calls remove.rs,
      then distribution::ensure_ready), not a selective re-extract. What it
      touches:

        deletes   <runtime>\versions\<version>\pyapp\<platform>\pyapp
        writes    PyApp's per-user distribution cache,
                  %LOCALAPPDATA%\pyapp\cache\distributions\<distribution id>
        unpacks   that cache back into the folder it just deleted

      The distribution comes from the image embedded in runtime.exe, so nothing
      is downloaded. On retry, `self cache dist --remove` deletes that one
      cached file (distributions_cache()/distribution_id()), in case the cache
      copy is what was damaged.

      The unpack reaches into the same version folder the app is using, so this
      stops the app and every runtime first, runs the restore with the install
      directory the launcher would use, probes the result, and only then
      reports success. cairnly.db, chats and workspaces live beside the runtime
      folder, not inside it, and no step here names the data directory: the
      rebuild replaces the interpreter tree and the cached distribution only.
    #>
    $damaged = @($script:Findings | Where-Object { $_.Id -like 'runtime.image.*' -and $_.Severity -eq 'fail' -and $_.Evidence })
    if ($damaged.Count -eq 0) { return }

    foreach ($finding in $damaged) {
        $image = $finding.Evidence
        if (-not $image -or -not $image.Launcher) { continue }
        if (-not (Test-Path -LiteralPath $image.Launcher)) {
            Register-Mitigation 'Rebuild the runtime image' 'failed' `
                ("the packaged launcher is missing: {0}" -f $image.Launcher)
            continue
        }

        $approved = Request-Approval -Title ("Rebuild the runtime image for {0}" -f $image.Version) `
            -WhatItDoes ("Stop Cairnly and its runtime daemon, then run:`n  {0} self restore`nThis deletes the image folder and installs it again from the copy embedded in the launcher:`n  {1}`nIt also rewrites that distribution in PyApp's cache: {2}`nNo download happens. Your database, chats and workspaces are not touched — they live beside the runtime folder, not in it.`nIt writes several thousand files; with antivirus scanning this can take 5-20 minutes. Do not close this window." -f $image.Launcher, $image.ImageDir, (Get-PyappDistributionCachePath)) `
            -Reversible 'yes: the folder is re-created from the launcher on the next start'
        if (-not $approved) { Register-Mitigation 'Rebuild the runtime image' 'declined'; continue }

        if (-not (Stop-VariantProcesses -VariantName $image.Variant)) {
            Register-Mitigation 'Rebuild the runtime image' 'failed' `
                'Cairnly or its runtime is still running; quit Cairnly and run this again'
            continue
        }

        $started = Get-Date
        $code = Invoke-PyappSelf -Launcher $image.Launcher -InstallDir $image.ImageDir -Arguments @('self', 'restore')
        if ($code -ne 0) {
            # The cached copy of the embedded image can itself be damaged: drop
            # it so the retry writes it out again from runtime.exe.
            Write-Host ("       restore exited {0}; clearing the cached image and retrying" -f $code) -ForegroundColor Yellow
            Invoke-PyappSelf -Launcher $image.Launcher -InstallDir $image.ImageDir -Arguments @('self', 'cache', 'dist', '--remove') | Out-Null
            $code = Invoke-PyappSelf -Launcher $image.Launcher -InstallDir $image.ImageDir -Arguments @('self', 'restore')
        }
        $minutes = [math]::Round(((Get-Date) - $started).TotalMinutes, 1)

        if ($code -ne 0) {
            Register-Mitigation 'Rebuild the runtime image' 'failed' ("restore exited {0} after {1} min" -f $code, $minutes)
            continue
        }

        # Believe a probe, not an exit code.
        $verdict = Invoke-RuntimeImageProbe -PythonExe $image.PythonExe -Source (Get-RuntimeImageProbeSource)
        if ($verdict.State -eq 'healthy') {
            Register-Mitigation 'Rebuild the runtime image' 'applied' `
                ("{0} rebuilt in {1} min and loads its native modules" -f $image.Version, $minutes)
        } else {
            Register-Mitigation 'Rebuild the runtime image' 'failed' `
                ("rebuilt in {0} min but still damaged: {1}. If an antivirus removed files again, exclude {2} and rebuild." -f $minutes, ($verdict.Problems -join '; '), $image.ImageDir)
        }
    }
}

function Test-VariantProcess {
    <#
      Is this process one the image rebuild must stop before it can replace
      files? True for the variant's own app, and for any runtime, python or uv
      process whose executable lives under one of the variant's data folders.

      The folder test is anchored at the start of the path and requires the
      separator after it, so ~\.cairnly does not also match ~\.cairnly-beta: after
      ".cairnly" comes "-", not "\".

      Both separators are normalised because Windows reports the same path
      either way — WMI hands back the file's own spelling, and a path built
      from a launcher's or environment variable's value keeps whatever that
      value used. Matching only "\" left a daemon started through a
      forward-slash path running during the rebuild, and on Windows the unpack
      then cannot replace the interpreter that process still has mapped.
    #>
    param(
        [object] $Process,
        [string] $AppName,
        [string[]] $Roots
    )

    if ($Process.Name -eq ("{0}.exe" -f $AppName)) { return $true }
    if ($Process.Name -notmatch '^(python|pythonw|runtime|uv)\.exe$') { return $false }
    if (-not $Process.ExecutablePath) { return $false }

    $path = ([string] $Process.ExecutablePath) -replace '\\', '/'
    foreach ($root in @($Roots)) {
        if (-not $root) { continue }
        $normalized = ([string] $root).TrimEnd('\', '/') -replace '\\', '/'
        if (-not $normalized) { continue }
        if ($path -match ("(?i)^" + [regex]::Escape($normalized) + '/')) { return $true }
    }
    return $false
}

function Stop-VariantProcesses {
    <#
      Stop every process of one variant: the desktop app's whole family and any
      runtime, python or uv process started from that variant's data folder.

      Both halves matter. The app holds the launcher's files open, and a
      surviving daemon keeps its interpreter open — on Windows the unpack
      cannot replace files a running process still has mapped.

      Matched on the variant's real data directory, taken from the record the
      inventory already resolved, so a CAIRNLY_HOME override is honoured rather
      than assumed to be the default ~\.cairnly path.
    #>
    param([string] $VariantName)

    $info = @($script:Facts['variants'] | Where-Object { $_.Name -eq $VariantName }) | Select-Object -First 1
    if ($null -eq $info) { return $false }

    # The data folder, and the runtime folder that lives inside it.
    $roots = @($info.CairnlyHome, $info.RuntimeRoot) | Where-Object { $_ }
    $appName = $info.AppName

    $match = {
        param($candidate)
        Test-VariantProcess -Process $candidate -AppName $appName -Roots $roots
    }

    for ($round = 1; $round -le 3; $round++) {
        $snapshot = @(Invoke-Safely -Context 'process list for the image rebuild' -Action { Get-CimInstance Win32_Process })
        if ($null -eq $snapshot) { return $false }

        $targets = @($snapshot | Where-Object { & $match $_ })
        if ($targets.Count -eq 0) { return $true }

        foreach ($process in $targets) {
            try { Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop } catch { }
        }
        Start-Sleep -Seconds 3
    }

    $left = @(Invoke-Safely -Context 'process list for the image rebuild' -Action { Get-CimInstance Win32_Process })
    $still = @($left | Where-Object { & $match $_ })
    foreach ($process in $still) {
        Write-Host ("       still running: pid {0} {1}" -f $process.ProcessId, $process.Name) -ForegroundColor Yellow
    }
    return ($still.Count -eq 0)
}

function Invoke-PyappSelf {
    <#
      Run a PyApp `self` command against one image.

      The install directory goes in PYAPP_INSTALL_DIR_<PROJECT>, which PyApp
      reads instead of its default — without it the command would act on a
      path derived from the current user's default location rather than the
      folder this variant actually uses. Output streams to the console so the
      unpack is visible; the variable is process-scoped and cleared after.
    #>
    param([string] $Launcher, [string] $InstallDir, [string[]] $Arguments)

    [Environment]::SetEnvironmentVariable($script:PyappInstallDirEnvKey, $InstallDir, 'Process')
    try {
        $process = Start-Process -FilePath $Launcher -ArgumentList $Arguments -NoNewWindow -Wait -PassThru `
            -WorkingDirectory $env:TEMP -ErrorAction Stop
        return $process.ExitCode
    } catch {
        Write-Host ("       {0}" -f $_.Exception.Message) -ForegroundColor Red
        return -1
    } finally {
        [Environment]::SetEnvironmentVariable($script:PyappInstallDirEnvKey, $null, 'Process')
    }
}

function Add-DefenderExclusion {
    $finding = @($script:Findings | Where-Object { $_.Id -eq 'sec.exclusion' }) | Select-Object -First 1
    if ($null -eq $finding -or $null -eq $finding.Evidence) { return }
    # Only worth offering when a scanner is plausibly implicated.
    $lockFailures = @($script:Findings | Where-Object { $_.Id -like 'lock.*' -and $_.Severity -eq 'fail' })
    if ($lockFailures.Count -eq 0) { return }

    foreach ($path in @($finding.Evidence)) {
        $approved = Request-Approval -Title ("Exclude {0} from Defender real-time scanning" -f $path) `
            -WhatItDoes ("Run: Add-MpPreference -ExclusionPath `"{0}`"`nReal-time scanning opens files while Cairnly writes them, which produces the sharing violations found above.`nExcluding a folder reduces scanning coverage for it." -f $path) `
            -Reversible 'yes: Remove-MpPreference -ExclusionPath' `
            -RequiresAdmin
        if (-not $approved) { Register-Mitigation 'Add Defender exclusion' 'declined'; continue }
        try {
            Add-MpPreference -ExclusionPath $path -ErrorAction Stop
            Register-Mitigation 'Add Defender exclusion' 'applied' $path
        } catch {
            Register-Mitigation 'Add Defender exclusion' 'failed' $_.Exception.Message
        }
    }
}

function Add-ProxyBypass {
    $finding = @($script:Findings | Where-Object { $_.Id -eq 'net.proxy.loopback' }) | Select-Object -First 1
    if ($null -eq $finding) { return }
    $current = $env:NO_PROXY
    $desired = '127.0.0.1,localhost,::1'
    if ($current) { $desired = ("{0},{1}" -f $current, $desired) }

    $approved = Request-Approval -Title 'Exempt loopback from the proxy for this user' `
        -WhatItDoes ("Set the user environment variable NO_PROXY to:`n  {0}`nWithout it, clients send their local-runtime requests to the corporate proxy, which refuses them.`nTakes effect for applications started afterwards." -f $desired) `
        -Reversible 'yes: remove or restore the NO_PROXY user variable'
    if (-not $approved) { Register-Mitigation 'Set NO_PROXY for loopback' 'declined'; return }
    try {
        [Environment]::SetEnvironmentVariable('NO_PROXY', $desired, 'User')
        Register-Mitigation 'Set NO_PROXY for loopback' 'applied' $desired
    } catch {
        Register-Mitigation 'Set NO_PROXY for loopback' 'failed' $_.Exception.Message
    }
}

# ═══════════════════════════════════════════════════════════════════════════
#  7. Report and log bundle
# ═══════════════════════════════════════════════════════════════════════════

function Copy-LogTail {
    <# Copy the tail of a log, redacted and capped, into the bundle. #>
    param([string] $Source, [string] $Destination, [int] $MaxLines = 4000)
    try {
        $lines = Get-Content -LiteralPath $Source -Tail $MaxLines -ErrorAction Stop
        $text = ConvertTo-RedactedText (($lines) -join "`r`n")
        [IO.File]::WriteAllText($Destination, $text)
        return $true
    } catch {
        return $false
    }
}

function Save-DiagnosticBundle {
    param([object[]] $RootCauses)

    $failures = @($script:Findings | Where-Object { $_.Severity -eq 'fail' })
    $unresolved = @($failures)
    if (-not $CollectLogs -and $unresolved.Count -eq 0) {
        Write-Section 'Log bundle'
        Write-Host '  Nothing failed, so no bundle was written. Use -CollectLogs to force one.' -ForegroundColor Gray
        return $null
    }

    Write-Section 'Log bundle'

    $root = $OutputDirectory
    if (-not $root) {
        $root = Join-Path $env:TEMP ("cairnly-doctor-{0}" -f $script:StartedAt.ToString('yyyyMMdd-HHmmss'))
    }
    [void] (New-Item -ItemType Directory -Path $root -Force)
    $logsDir = Join-Path $root 'logs'
    [void] (New-Item -ItemType Directory -Path $logsDir -Force)

    # Report
    $reportPath = Join-Path $root 'report.txt'
    Write-Report -Path $reportPath -RootCauses $RootCauses
    [void] $script:Artifacts.Add($reportPath)

    if ($Json) {
        $jsonPath = Join-Path $root 'report.json'
        $payload = [ordered]@{
            generatedAt = $script:StartedAt.ToString('o')
            facts       = $script:Facts
            findings    = @($script:Findings)
            rootCauses  = @($RootCauses)
            mitigations = @($script:Mitigations)
        }
        $text = ConvertTo-RedactedText ($payload | ConvertTo-Json -Depth 8)
        [IO.File]::WriteAllText($jsonPath, $text)
        [void] $script:Artifacts.Add($jsonPath)
    }

    # Runtime and desktop logs
    $copied = 0
    foreach ($item in @($script:Facts['variants'] | Where-Object { $_.Present })) {
        foreach ($logRoot in @($item.LogRoot, $item.DesktopLogs)) {
            if (-not $logRoot -or -not (Test-Path -LiteralPath $logRoot)) { continue }
            $files = Invoke-Safely -Context 'log discovery' -Action {
                Get-ChildItem -LiteralPath $logRoot -Recurse -File -ErrorAction SilentlyContinue |
                    Where-Object { $_.Length -gt 0 } |
                    Sort-Object LastWriteTime -Descending | Select-Object -First 25
            }
            foreach ($file in @($files)) {
                $target = Join-Path $logsDir ("{0}-{1}-{2}" -f $item.Name, $file.Directory.Name, $file.Name)
                if (Copy-LogTail -Source $file.FullName -Destination $target) { $copied++ }
            }
        }
    }

    # Lock files, redacted: they carry the transport token.
    foreach ($lock in @($script:Facts['runtimeLocks'])) {
        if (-not $lock.Path -or -not (Test-Path -LiteralPath $lock.Path)) { continue }
        $target = Join-Path $logsDir ("{0}-{1}.lock.json" -f $lock.Variant, ([IO.Path]::GetFileName([IO.Path]::GetDirectoryName($lock.Path))))
        $content = Invoke-Safely -Context 'read lock' -Action { Get-Content -LiteralPath $lock.Path -Raw }
        if ($content) { [IO.File]::WriteAllText($target, (ConvertTo-RedactedText $content)); $copied++ }
    }

    # System state that explains the findings.
    $systemDir = Join-Path $root 'system'
    [void] (New-Item -ItemType Directory -Path $systemDir -Force)
    $commands = @(
        @{ File = 'ipconfig-all.txt';        Script = { & ipconfig /all 2>&1 } },
        @{ File = 'route-print.txt';         Script = { & route print 2>&1 } },
        @{ File = 'netstat-listen.txt';      Script = { Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Sort-Object LocalPort | Format-Table -AutoSize | Out-String -Width 200 } },
        @{ File = 'excluded-port-range.txt'; Script = { & netsh int ipv4 show excludedportrange protocol=tcp 2>&1 } },
        @{ File = 'dynamic-port-range.txt';  Script = { & netsh int ipv4 show dynamicport tcp 2>&1 } },
        @{ File = 'portproxy.txt';           Script = { & netsh interface portproxy show all 2>&1 } },
        @{ File = 'winhttp-proxy.txt';       Script = { & netsh winhttp show proxy 2>&1 } },
        @{ File = 'firewall-profiles.txt';   Script = { Get-NetFirewallProfile -ErrorAction SilentlyContinue | Format-List | Out-String } },
        @{ File = 'defender-preference.txt'; Script = { Get-MpPreference -ErrorAction SilentlyContinue | Format-List | Out-String } },
        @{ File = 'processes.txt';           Script = { Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath | Format-Table -AutoSize | Out-String -Width 240 } },
        @{ File = 'systeminfo.txt';          Script = { & systeminfo 2>&1 } }
    )
    foreach ($command in $commands) {
        $output = Invoke-Safely -Context $command.File -Action $command.Script
        if ($null -eq $output) { continue }
        $text = ConvertTo-RedactedText ((@($output) | ForEach-Object { [string] $_ }) -join "`r`n")
        [IO.File]::WriteAllText((Join-Path $systemDir $command.File), $text)
    }

    if (@($script:Facts['eventLog']).Count -gt 0) {
        $eventText = ConvertTo-RedactedText ((@($script:Facts['eventLog']) | ForEach-Object {
            "[{0}] {1} id {2} {3}`r`n{4}`r`n" -f $_.Time, $_.Log, $_.Id, $_.Provider, $_.Message
        }) -join "`r`n")
        [IO.File]::WriteAllText((Join-Path $systemDir 'event-log.txt'), $eventText)
    }

    $zipPath = ("{0}.zip" -f $root)
    $zipped = Invoke-Safely -Context 'compress bundle' -Action {
        if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
        # session.log is left out on purpose, and this is what makes the bundle work
        # when a launcher is driving: it holds that file open for writing for the whole
        # run (Stop-Transcript happens after this returns), and Compress-Archive opens
        # every source file to read it, so naming the transcript fails the entire
        # bundle on a sharing violation. It could only ever be a truncated transcript
        # here too, because the session ends after this point. The folder keeps it.
        #
        # Excluded by name rather than listing what to include: report.json and any
        # future artifact belong in the bundle, and a whitelist would drop them
        # silently the day someone adds one.
        $bundleItems = @(Get-ChildItem -Path (Join-Path $root '*') -Force -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -ne 'session.log' } |
            ForEach-Object { $_.FullName })
        Compress-Archive -Path $bundleItems -DestinationPath $zipPath -Force
        $zipPath
    }

    Write-Host ("  Report : {0}" -f $reportPath) -ForegroundColor Green
    Write-Host ("  Logs   : {0} file(s) copied, credentials redacted" -f $copied) -ForegroundColor Green
    if ($zipped) {
        Write-Host ("  Bundle : {0}" -f $zipPath) -ForegroundColor Green
        Write-Host '  Attach that zip to the support ticket.' -ForegroundColor Gray
    } else {
        Write-Host ("  Folder : {0} (zip failed; attach the folder)" -f $root) -ForegroundColor Yellow
    }
    return $zipPath
}

function Write-Report {
    param([string] $Path, [object[]] $RootCauses)

    $lines = New-Object System.Collections.ArrayList
    [void] $lines.Add('Cairnly Windows diagnostic report')
    [void] $lines.Add(('Generated {0}' -f $script:StartedAt.ToString('u')))
    [void] $lines.Add(('Machine   {0}   User {1}' -f $env:COMPUTERNAME, $env:USERNAME))
    [void] $lines.Add('')
    [void] $lines.Add('-- Environment ------------------------------------------------------')
    foreach ($key in $script:Facts.Keys) {
        $value = $script:Facts[$key]
        if ($value -is [string] -or $value -is [bool] -or $value -is [int]) {
            [void] $lines.Add(('{0,-24} {1}' -f $key, $value))
        }
    }
    [void] $lines.Add('')
    [void] $lines.Add('-- Findings ---------------------------------------------------------')
    foreach ($finding in $script:Findings) {
        [void] $lines.Add(('[{0}] {1}  ({2})' -f $finding.Severity.ToUpper(), $finding.Title, $finding.Id))
        if ($finding.Detail) {
            foreach ($line in ($finding.Detail -split "`n")) { [void] $lines.Add(('      ' + $line)) }
        }
        if ($finding.RootCause) { [void] $lines.Add(('      cause : ' + $finding.RootCause)) }
        if ($finding.Remedy) { [void] $lines.Add(('      remedy: ' + $finding.Remedy)) }
    }
    [void] $lines.Add('')
    [void] $lines.Add('-- Ranked root causes ------------------------------------------------')
    # Invoke-Main assigns the result of Resolve-RootCause, and PowerShell
    # unwraps an empty array result to $null there. The typed [object[]]
    # parameter keeps that null (it does not become a one-element array), so
    # plain @($RootCauses) stays null and .Count throws under StrictMode -
    # which is how every all-green run died before writing report.txt
    # (observed 2026-09-20). Guard the null explicitly.
    if ($null -eq $RootCauses -or @($RootCauses).Count -eq 0) {
        [void] $lines.Add('none')
    } else {
        $index = 1
        foreach ($cause in @($RootCauses)) {
            [void] $lines.Add(('{0}. [{1}] {2}' -f $index, $cause.Severity, $cause.Title))
            [void] $lines.Add(('   cause : ' + $cause.RootCause))
            if ($cause.Remedy) { [void] $lines.Add(('   remedy: ' + $cause.Remedy)) }
            $index++
        }
    }
    [void] $lines.Add('')
    [void] $lines.Add('-- Mitigations attempted ---------------------------------------------')
    if ($script:Mitigations.Count -eq 0) {
        [void] $lines.Add('none')
    } else {
        foreach ($mitigation in $script:Mitigations) {
            [void] $lines.Add(('{0,-10} {1} {2}' -f $mitigation.Outcome, $mitigation.Title, $mitigation.Detail))
        }
    }

    $text = ConvertTo-RedactedText (($lines -join "`r`n"))
    [IO.File]::WriteAllText($Path, $text)
}

# ═══════════════════════════════════════════════════════════════════════════
#  Self-test — pure helpers plus a few real binaries; no user data touched
# ═══════════════════════════════════════════════════════════════════════════

function Invoke-SelfTest {
    $failures = New-Object System.Collections.ArrayList
    # Assert-Equal is a nested function with a scope of its own, so the running
    # total lives in a hashtable: the read resolves to this scope's object and
    # the element assignment mutates that same object. Counting a plain $total
    # here would only ever touch a local copy.
    $tally = @{ Total = 0 }
    function Assert-Equal {
        param($Expected, $Actual, [string] $Name)
        $tally.Total = $tally.Total + 1
        $same = ($null -eq $Expected -and $null -eq $Actual) -or ("$Expected" -eq "$Actual")
        if ($same) {
            Write-Host ("  [+] {0}" -f $Name) -ForegroundColor Green
        } else {
            Write-Host ("  [X] {0}: expected '{1}', got '{2}'" -f $Name, $Expected, $Actual) -ForegroundColor Red
            [void] $failures.Add($Name)
        }
    }

    Write-Section 'Self-test'

    $stats = Get-PingStatistic -ResponseTimes @(10, 20, 30) -Attempts 4
    Assert-Equal 3 $stats.Replies 'ping statistics count replies'
    Assert-Equal 25.0 $stats.LossPct 'loss is measured against attempts, not replies'
    Assert-Equal 10 $stats.MinMs 'minimum round trip'
    Assert-Equal 30 $stats.MaxMs 'maximum round trip'
    Assert-Equal 20 $stats.AvgMs 'average round trip'
    Assert-Equal 10 $stats.JitterMs 'jitter is the mean consecutive delta'

    $empty = Get-PingStatistic -ResponseTimes @() -Attempts 5
    Assert-Equal 100 $empty.LossPct 'a target that never answers is 100 percent loss'
    Assert-Equal $null $empty.AvgMs 'no replies means no average'

    # Real netsh output, including the header rows that must not parse.
    $netsh = @(
        'Protocol tcp Port Exclusion Ranges',
        '',
        'Start Port    End Port',
        '----------    --------',
        '      1024        1123',
        '      1124        1223',
        '     50000       50059     *',
        '',
        '* - Administered port exclusions.'
    )
    $ranges = @(Get-ExcludedPortRange -Lines $netsh)
    Assert-Equal 3 $ranges.Count 'three exclusion ranges parsed'
    Assert-Equal 1024 $ranges[0].Start 'first range start'
    Assert-Equal 1123 $ranges[0].End 'first range end'
    Assert-Equal $true $ranges[2].Administered 'administered ranges are flagged'
    Assert-Equal $true (Test-PortInRange -Port 1100 -Ranges $ranges) 'a port inside a range is detected'
    Assert-Equal $false (Test-PortInRange -Port 54321 -Ranges $ranges) 'a port outside every range is free'

    $dynamic = Get-DynamicPortRange -Lines @(
        'Protocol tcp Dynamic Port Range',
        '---------------------------------',
        'Start Port      : 49152',
        'Number of Ports : 16384'
    )
    Assert-Equal 49152 $dynamic.Start 'dynamic range start'
    Assert-Equal 65535 $dynamic.End 'dynamic range end'

    $redacted = ConvertTo-RedactedText '{"pid": 42, "token": "abc123secret", "port": 54321}'
    Assert-Equal $true ($redacted -notmatch 'abc123secret') 'lock file tokens are redacted'
    Assert-Equal $true ($redacted -match '54321') 'non-secret fields survive redaction'
    $header = ConvertTo-RedactedText 'Authorization: Bearer eyJhbGciOi.payloadpayload.signature'
    Assert-Equal $true ($header -notmatch 'payloadpayload') 'bearer headers are redacted'
    $pat = ConvertTo-RedactedText 'using glpat-ABCDEFGHIJKLMNOP now'
    Assert-Equal $true ($pat -match 'redacted-gitlab-pat') 'GitLab PATs are redacted'
    Assert-Equal 'ok' (ConvertTo-RedactedText 'ok') 'ordinary text is untouched'

    Assert-Equal 0 (Get-SeverityRank 'fail') 'failures sort first'
    Assert-Equal 3 (Get-SeverityRank 'ok') 'successes sort last'

    # A clean run reports zero root causes, and PowerShell unwraps an empty
    # array result to $null at the assignment in Invoke-Main. The typed
    # [object[]] parameter keeps that $null (it does not become a one-element
    # array), so @($RootCauses) stays null and .Count throws under StrictMode.
    # Reproduced as a real crash on 2026-09-20: every all-green diagnose run
    # died at "== Log bundle" with PropertyNotFoundException before writing
    # report.txt, while any run with at least one warning survived.
    function Resolve-RootCauseForTest { return @() }
    $testCauses = Resolve-RootCauseForTest
    Assert-Equal $true ($null -eq $testCauses) 'a zero-root-cause run reaches Write-Report as null, not an empty array'
    $reportPath = Join-Path $env:TEMP ("cairnly-doctor-selftest-report-{0}.txt" -f [guid]::NewGuid().ToString('N'))
    try {
        $reported = $true
        try {
            Write-Report -Path $reportPath -RootCauses $testCauses
        } catch {
            $reported = $_.Exception.Message
        }
        Assert-Equal $true $reported 'Write-Report survives a null RootCauses from a clean run'
        Assert-Equal $true (Test-Path -LiteralPath $reportPath) 'the clean-run report is written'
        if (Test-Path -LiteralPath $reportPath) {
            $reportText = [IO.File]::ReadAllText($reportPath)
            Assert-Equal $true ($reportText -match 'Ranked root causes') 'the clean-run report has its sections'
            Assert-Equal $true ($reportText -match '(?m)^none\s*$') 'a clean run reports none, not a null iteration'
        }
    } finally {
        Invoke-Safely -Context 'self-test report cleanup' -Action {
            Remove-Item -LiteralPath $reportPath -Force -ErrorAction SilentlyContinue
        } | Out-Null
    }

    # PE import-table reader, exercised on real binaries: the host PowerShell
    # process itself (always a valid PE) and, when the OS kept its loader
    # handy, ntdll. Both import KERNEL32.DLL, and ntdll also gives the x64
    # reader a second, differently-laid-out image to walk.
    $selfPe = (Get-Process -Id $PID).Path
    $selfImports = Get-DllImportTable -Path $selfPe
    Assert-Equal $true ($null -ne $selfImports) 'import table parses on a real PE'
    Assert-Equal $true (@($selfImports) -contains 'KERNEL32.DLL') 'kernel32 shows up in a parsed import table'

    $ntdll = Join-Path $env:SystemRoot 'System32\ntdll.dll'
    if (Test-Path -LiteralPath $ntdll) {
        $ntdllImports = Get-DllImportTable -Path $ntdll
        Assert-Equal $true ($null -ne $ntdllImports) 'import table parses on ntdll'
    }

    Assert-Equal 'x64' (Get-PeArchitecture -Path $selfPe) 'architecture detection reads the host process as x64'
    Assert-Equal $null (Get-PeArchitecture -Path "$env:SystemRoot\System32\drivers\etc\hosts") 'non-PE input returns null architecture'

    $garbage = Join-Path $env:TEMP ("cairnly-doctor-selftest-{0}.bin" -f [guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::WriteAllBytes($garbage, [byte[]] (0x4D, 0x5A, 0x90, 0x00, 0x03) * 64)
        Assert-Equal $null (Get-DllImportTable -Path $garbage) 'truncated PE input returns null'
    } finally {
        Invoke-Safely -Context 'self-test cleanup' -Action { Remove-Item -LiteralPath $garbage -Force -ErrorAction SilentlyContinue } | Out-Null
    }

    $search = Resolve-DllSearchPath -ModulePath 'C:\fake\Cairnly\pyapp\win32-x64\pyapp\Lib\site-packages\greenlet\_greenlet.cp312-win_amd64.pyd' -PathEntries @('C:\tools', 'C:\tools')
    Assert-Equal 'C:\fake\Cairnly\pyapp\win32-x64\pyapp\Lib\site-packages\greenlet' $search[0] 'the module''s own directory is searched first'
    Assert-Equal 4 $search.Count 'deduplicated search path keeps four entries'
    Assert-Equal $true (@($search -contains 'C:\tools')) 'PATH entries are included'
    Assert-Equal $false (@($search -contains 'C:\TOOLS')) 'search path deduplication is case-insensitive'

    # The per-process egress signature: the daemon failing while this script,
    # started seconds earlier on the same link, succeeds.
    $stuck = @{ auth_reachable = 'connection_failed'; gateway_reachable = 'connection_failed'
                internet_reachable = 'connection_failed' }
    Assert-Equal $true (Test-PerProcessEgressSignature -LinkUp $true -DaemonReasons $stuck -FreshTargetsReached 5) `
        'a daemon failing while this script succeeds is the signature'
    Assert-Equal $false (Test-PerProcessEgressSignature -LinkUp $true -DaemonReasons $stuck -FreshTargetsReached 0) `
        'a machine that reaches nothing itself is a link problem, not this one'

    $mixed = @{ auth_reachable = 'timeout'; gateway_reachable = 'network_unreachable'
                internet_reachable = 'host_unreachable' }
    Assert-Equal $true (Test-PerProcessEgressSignature -LinkUp $true -DaemonReasons $mixed -FreshTargetsReached 5) `
        'probes need not fail identically, only without an answer'

    $refused = @{ auth_reachable = 'connection_refused'; gateway_reachable = 'connection_refused' }
    Assert-Equal $false (Test-PerProcessEgressSignature -LinkUp $true -DaemonReasons $refused -FreshTargetsReached 5) `
        'a refusal means something answered, so the flow is not black-holed'

    $blocked = @{ auth_reachable = 'socket_forbidden'; gateway_reachable = 'socket_forbidden' }
    Assert-Equal $false (Test-PerProcessEgressSignature -LinkUp $true -DaemonReasons $blocked -FreshTargetsReached 5) `
        'a blocked socket is the firewall defect and has its own remedy'

    $single = @{ gateway_reachable = 'connection_failed' }
    Assert-Equal $false (Test-PerProcessEgressSignature -LinkUp $true -DaemonReasons $single -FreshTargetsReached 5) `
        'one failing probe is too little evidence'

    # Picking the Electron main process. The second entry carries no --type=
    # switch either, which is why the parent test is what settles it.
    $exe = 'C:\Users\someone\AppData\Local\Programs\cairnly-desktop-client\CairnlyBeta.exe'
    $fakeProcesses = @(
        [pscustomobject]@{ ProcessId = 6960; ParentProcessId = 13048; Name = 'CairnlyBeta.exe'; ExecutablePath = $exe; CommandLine = ('"{0}"' -f $exe) }
        [pscustomobject]@{ ProcessId = 19576; ParentProcessId = 6960; Name = 'CairnlyBeta.exe'; ExecutablePath = $exe; CommandLine = ('"{0}" --helper' -f $exe) }
        [pscustomobject]@{ ProcessId = 8024; ParentProcessId = 6960; Name = 'CairnlyBeta.exe'; ExecutablePath = $exe; CommandLine = ('"{0}" --type=renderer' -f $exe) }
        [pscustomobject]@{ ProcessId = 4242; ParentProcessId = 1; Name = 'python.exe'; ExecutablePath = 'C:\Users\someone\.cairnly-beta\runtime\python.exe'; CommandLine = '-m local_runtime' }
    )
    $mains = @(Get-DesktopMainProcess -Processes $fakeProcesses)
    Assert-Equal 1 $mains.Count 'exactly one main process is identified'
    Assert-Equal 6960 $mains[0].ProcessId 'the main process is the one with no desktop parent'
    Assert-Equal 0 (@(Get-DesktopMainProcess -Processes @()).Count) 'no processes yields no main'

    # A daemon spawned with --print-port-and-detach never has a live parent.
    # Only one that is also not serving is an orphan.
    $daemonList = @(
        [pscustomobject]@{ ProcessId = 23356; ParentId = 23208; Name = 'python.exe' }
        [pscustomobject]@{ ProcessId = 7072;  ParentId = 6960;  Name = 'python.exe' }
    )
    # Neither parent is in the live list: 23356 is spared only because it serves.
    $found = @(Select-OrphanRuntime -Runtimes $daemonList -LivePids @(1944) -ServingPids @{ 23356 = 57466 })
    Assert-Equal 1 $found.Count 'a detached daemon that is serving is not an orphan'
    Assert-Equal 7072 $found[0].ProcessId 'the daemon that is neither parented nor serving is the orphan'
    Assert-Equal 0 (@(Select-OrphanRuntime -Runtimes $daemonList -LivePids @(23208, 6960) -ServingPids @{}).Count) `
        'a daemon whose parent is alive is never an orphan'

    # The live runtime holding its own SQLite files is not a lock to break.
    $ownHolder = @([pscustomobject]@{ ProcessId = 23356; Name = 'Python' })
    Assert-Equal $true (Test-HolderIsServingDaemon -Holders $ownHolder -ServingPids @{ 23356 = 57466 }) `
        'the serving daemon holding its own database is expected'
    Assert-Equal $false (Test-HolderIsServingDaemon -Holders $ownHolder -ServingPids @{}) `
        'a holder that is not serving is a real lock'
    Assert-Equal $false (Test-HolderIsServingDaemon -Holders @() -ServingPids @{ 23356 = 57466 }) `
        'no holder at all is not a serving daemon'
    Assert-Equal $false (Test-HolderIsServingDaemon -Holders (@($ownHolder) + @([pscustomobject]@{ ProcessId = 4242; Name = 'Backup' })) -ServingPids @{ 23356 = 57466 }) `
        'one foreign holder is enough to keep the finding'

    # "applied" is not "fixed": the restart counts only if the new daemon can
    # reach the network.
    Assert-Equal $true (Test-DaemonEgressHealthy -Reasons @{} -GatewayReachable $true) `
        'no probe reasons and a reachable gateway is healthy'
    Assert-Equal $false (Test-DaemonEgressHealthy -Reasons @{} -GatewayReachable $false) `
        'a daemon that has not reached the gateway is not healthy, however empty its reasons'
    Assert-Equal $false (Test-DaemonEgressHealthy -Reasons @{ gateway_reachable = 'connection_failed' } -GatewayReachable $false) `
        'a failing probe is not healthy'
    Assert-Equal $true (Test-DaemonEgressHealthy -Reasons @{} -GatewayReachable $null) `
        'a runtime too old to report gateway_reachable is judged on its reasons'

    # Chromium errors, scoped to the launch that is failing now.
    $desktopLog = @(
        '[2026-09-09 12:04:33.266] [info]  [main] configured app identity: {',
        '[2026-09-09 12:04:35.167] [error] Error: Error: net::ERR_NETWORK_ACCESS_DENIED',
        '[2026-09-09 12:11:00.081] [info]  [main] configured app identity: {',
        '[2026-09-09 12:11:01.961] [error] [updater] error Error: net::ERR_NETWORK_ACCESS_DENIED',
        '[2026-09-09 12:11:02.100] [error] [updater] error Error: net::ERR_CONNECTION_TIMED_OUT',
        '[2026-09-09 12:11:03.000] [info]  nothing to see here'
    )
    $scan = Select-DesktopNetworkError -Lines $desktopLog
    Assert-Equal 2 $scan.Codes.Count 'both error kinds in the current session are counted'
    Assert-Equal 1 $scan.Codes['ERR_NETWORK_ACCESS_DENIED'] 'errors from an earlier session are not counted'
    Assert-Equal '2026-09-09 12:11:02.100' $scan.LastSeen 'the last error carries its timestamp'
    Assert-Equal 0 (Select-DesktopNetworkError -Lines @('[2026-09-09 12:22:07.282] [info] clean')).Codes.Count `
        'a clean log reports no codes'

    # The spelling that silently does nothing.
    Assert-Equal $true (Test-DoubleDashSwitch -Arguments @('-File', '.\cairnly-doctor.ps1', '--fix')) `
        'a GNU-style switch is recognised so it can be warned about'
    Assert-Equal $false (Test-DoubleDashSwitch -Arguments @('-File', '.\cairnly-doctor.ps1', '-Fix', '-Yes')) `
        'the PowerShell spelling is not flagged'
    Assert-Equal $false (Test-DoubleDashSwitch -Arguments @('--')) 'a bare double dash is not a switch'

    # The fresh-process probe: same binary, one second old.
    $probeLines = @(
        "PROBE`tgateway.example.com`tok`t219",
        "PROBE`tregistry.example.com`tfail`t2",
        'Traceback (most recent call last):',
        ''
    )
    $probed = @(Select-FreshProbeResult -Lines $probeLines)
    Assert-Equal 2 $probed.Count 'only PROBE lines are parsed, noise is dropped'
    Assert-Equal $true $probed[0].Connected 'a connected target is recorded as such'
    Assert-Equal 219 $probed[0].Ms 'the connect time survives parsing'
    Assert-Equal $false $probed[1].Connected 'a refused target is recorded as such'

    Assert-Equal $false (Test-DenyWindowOpen -ProbeResults $probed) `
        'one target reached means a new process can still get out'
    $allRefused = @(Select-FreshProbeResult -Lines @("PROBE`ta`tfail`t2", "PROBE`tb`tfail`t3"))
    Assert-Equal $true (Test-DenyWindowOpen -ProbeResults $allRefused) `
        'every target refused for a brand new process is the deny window'
    Assert-Equal $false (Test-DenyWindowOpen -ProbeResults @()) `
        'no probe result is not evidence of a deny window'

    # Variables a shell hands down, which no Windows UI shows.
    $inherited = Select-InheritedNetworkVariable -Variables @{
        'HTTPS_PROXY' = 'http://proxy.corp:8080'
        'NO_PROXY'    = 'localhost,127.0.0.1'
        'CAIRNLY_HOME' = 'D:\cairnly'
        'PATH'        = 'C:\Windows'
        'USERNAME'    = 'someone'
    }
    Assert-Equal 3 $inherited.Count 'only the variables a client library acts on are collected'
    Assert-Equal 'CAIRNLY_HOME' $inherited[0].Name 'collected variables are sorted by name'
    Assert-Equal 0 (@(Select-InheritedNetworkVariable -Variables @{ 'PATH' = 'C:\Windows' }).Count) `
        'an ordinary environment reports nothing'

    Assert-Equal $true (Test-ProxyBypassesLoopback -NoProxy 'localhost,127.0.0.1') 'loopback spared by NO_PROXY'
    Assert-Equal $true (Test-ProxyBypassesLoopback -NoProxy '::1') 'the IPv6 loopback counts'
    Assert-Equal $false (Test-ProxyBypassesLoopback -NoProxy 'corp.internal') 'a NO_PROXY without loopback does not spare it'
    Assert-Equal $false (Test-ProxyBypassesLoopback -NoProxy '') 'an empty NO_PROXY spares nothing'

    # A netsh WFP net-events dump, shaped exactly like the real one: the
    # application is hex-encoded UTF-16 of an NT device path.
    $cairnlyPath = '\device\harddiskvolume3\users\someone\appdata\local\programs\cairnly-desktop-client\cairnlybeta.exe'
    $cairnlyHex = -join ([Text.Encoding]::Unicode.GetBytes($cairnlyPath + [char] 0) | ForEach-Object { $_.ToString('x2') })
    $otherHex = -join ([Text.Encoding]::Unicode.GetBytes('\device\harddiskvolume3\windows\system32\svchost.exe' + [char] 0) | ForEach-Object { $_.ToString('x2') })
    $wfpXml = @"
<netEvents>
  <item><header><timeStamp>2026-09-09T20:57:44.239Z</timeStamp><remoteAddrV4>8.130.76.124</remoteAddrV4><remotePort>443</remotePort><appId><data>$cairnlyHex</data></appId></header><type>FWPM_NET_EVENT_TYPE_CLASSIFY_DROP</type><classifyDrop><filterId>190831</filterId><layerId>48</layerId></classifyDrop></item>
  <item><header><timeStamp>2026-09-09T20:57:45.000Z</timeStamp><remoteAddrV4>8.130.28.239</remoteAddrV4><remotePort>443</remotePort><appId><data>$cairnlyHex</data></appId></header><type>FWPM_NET_EVENT_TYPE_CLASSIFY_DROP</type><classifyDrop><filterId>190831</filterId><layerId>48</layerId></classifyDrop></item>
  <item><header><timeStamp>2026-09-09T20:57:46.000Z</timeStamp><remoteAddrV4>1.2.3.4</remoteAddrV4><remotePort>443</remotePort><appId><data>$otherHex</data></appId></header><type>FWPM_NET_EVENT_TYPE_CLASSIFY_DROP</type><classifyDrop><filterId>794770</filterId><layerId>32</layerId></classifyDrop></item>
</netEvents>
"@
    $parsed = @(Select-WfpDrop -Xml $wfpXml)
    Assert-Equal 3 $parsed.Count 'every classify-drop event is parsed'
    Assert-Equal '190831' $parsed[0].FilterId 'the filter id survives parsing'
    Assert-Equal $true ($parsed[0].Application -like '*cairnlybeta.exe') 'the hex-encoded application path is decoded'
    Assert-Equal 0 (@(Select-WfpDrop -Xml 'not xml at all').Count) 'unparsable input yields no drops, not an error'

    $cairnlySummary = @(Select-CairnlyDropSummary -Drops $parsed)
    Assert-Equal 1 $cairnlySummary.Count 'drops are grouped onto the filter responsible'
    Assert-Equal '190831' $cairnlySummary[0].FilterId 'the responsible filter is identified'
    Assert-Equal 2 $cairnlySummary[0].Count 'only the Cairnly drops are counted'
    Assert-Equal 'cairnlybeta.exe' $cairnlySummary[0].Apps 'the affected executable is named'
    Assert-Equal 0 (@(Select-CairnlyDropSummary -Drops @()).Count) 'no drops means nothing to report'

    # The real shape: <wfpdiag><filters><item>, and the filter that dropped the
    # packet is often not the one netsh lists.
    $filterXml = @'
<wfpdiag><filters>
  <item><filterId>190832</filterId><displayData><name>ESET Security</name></displayData><providerKey>{078d858c-0000-0000-0000-000000000001}</providerKey><layerKey>FWPM_LAYER_ALE_AUTH_CONNECT_V4</layerKey><action><type>FWP_ACTION_CALLOUT_TERMINATING</type></action></item>
  <item><filterId>190834</filterId><displayData><name>ESET Security</name></displayData><providerKey>{078d858c-0000-0000-0000-000000000001}</providerKey><layerKey>FWPM_LAYER_ALE_AUTH_CONNECT_V6</layerKey><action><type>FWP_ACTION_CALLOUT_TERMINATING</type></action></item>
  <item><filterId>66919</filterId><displayData><name>Windows Firewall</name></displayData><providerKey>FWPM_PROVIDER_MPSSVC_WF</providerKey><layerKey>FWPM_LAYER_ALE_AUTH_CONNECT_V4</layerKey><action><type>FWP_ACTION_BLOCK</type></action></item>
  <item><filterId>66921</filterId><displayData><name>Some Other Product</name></displayData><providerKey>{99999999-0000-0000-0000-000000000009}</providerKey><layerKey>FWPM_LAYER_ALE_AUTH_CONNECT_V4</layerKey><action><type>FWP_ACTION_BLOCK</type></action></item>
</filters></wfpdiag>
'@
    $exact = Select-WfpFilterInfo -Xml $filterXml -FilterId '190832'
    Assert-Equal 'ESET Security' $exact.Name 'a filter present in the dump is read directly'
    Assert-Equal $false $exact.Inferred 'a direct reading is not marked inferred'

    $inferred = Select-WfpFilterInfo -Xml $filterXml -FilterId '190831'
    Assert-Equal 'ESET Security' $inferred.Name 'an unlisted filter takes its owner from its id block'
    Assert-Equal $true $inferred.Inferred 'and says that it did so'
    Assert-Equal '190832' $inferred.InferredFrom 'naming the neighbour it read'
    Assert-Equal '190831' $inferred.FilterId 'while still reporting the filter that was asked about'

    Assert-Equal $null (Select-WfpFilterInfo -Xml $filterXml -FilterId '900000') `
        'an id with no neighbours resolves to nothing'
    Assert-Equal $null (Select-WfpFilterInfo -Xml $filterXml -FilterId '66920') `
        'neighbours that disagree on the owner are not guessed between'
    Assert-Equal 'ESET Security' (Select-WfpFilterInfo -Xml $filterXml -FilterId '190831' -NeighbourWindow 4).Name `
        'a tight window still finds the adjacent sibling'

    Assert-Equal $true ((Get-SecurityProductRemedy -ProviderName 'ESET Security') -match 'python.exe') `
        'a security product remedy names both executables'
    Assert-Equal $true ((Get-SecurityProductRemedy -ProviderName 'ESET Security') -match 'belongs to ESET Security') `
        'the product name is substituted into the remedy, not left as a placeholder'
    Assert-Equal $false ((Get-SecurityProductRemedy -ProviderName 'ESET Security') -match '\{0\}') `
        'no format placeholder survives into the remedy text'

    # Finding Cairnly's processes without ExecutablePath, which Windows blanks for
    # a process running above this script's integrity level.
    $variants = @(
        [pscustomobject]@{ AppName = 'CairnlyBeta' }
        [pscustomobject]@{ AppName = 'Cairnly' }
    )
    $procs = @(
        [pscustomobject]@{ ProcessId = 16304; Name = 'CairnlyBeta.exe'; ExecutablePath = '' }
        [pscustomobject]@{ ProcessId = 2384;  Name = 'CairnlyBeta.exe'; ExecutablePath = 'C:\p\CairnlyBeta.exe' }
        [pscustomobject]@{ ProcessId = 999;   Name = 'notepad.exe'; ExecutablePath = 'C:\w\notepad.exe' }
    )
    $found = @(Get-CairnlyAppProcess -Processes $procs -Installed $variants)
    Assert-Equal 2 $found.Count 'the app is found by image name, elevated or not'
    Assert-Equal $true (Test-ProcessOutOfReach -Process $procs[0]) 'a blank image path means the process is out of reach'
    Assert-Equal $false (Test-ProcessOutOfReach -Process $procs[1]) 'a readable process is in reach'

    # The app has its own verdict, separate from the runtime's.
    $denied = @(
        '[2026-09-09 14:41:36.000] [info]  [main] configured app identity: {',
        '[2026-09-09 14:41:38.000] [error] Error: Error: net::ERR_NETWORK_ACCESS_DENIED',
        '[2026-09-09 14:42:56.827] [warn]  metadata retry 5: LLM registry still empty after retry budget'
    )
    Assert-Equal 'denied' (Test-DesktopSessionHealthy -Lines $denied) 'a refused app session is recognised'

    $ok = @(
        '[2026-09-09 13:48:44.000] [info]  [main] configured app identity: {',
        '[2026-09-09 13:48:46.795] [info]  [updater] update available { version: 1 }',
        '[2026-09-09 13:49:20.986] [warn]  Gateway connectivity diagnosis changed: checking -> reachable'
    )
    Assert-Equal 'healthy' (Test-DesktopSessionHealthy -Lines $ok) 'a healthy app session is recognised'

    $stale = @(
        '[2026-09-09 12:04:33.000] [info]  [main] configured app identity: {',
        '[2026-09-09 12:04:35.000] [error] Error: Error: net::ERR_NETWORK_ACCESS_DENIED',
        '[2026-09-09 13:48:44.000] [info]  [main] configured app identity: {',
        '[2026-09-09 13:49:20.986] [warn]  Gateway connectivity diagnosis changed: checking -> reachable'
    )
    Assert-Equal 'healthy' (Test-DesktopSessionHealthy -Lines $stale) 'a refusal in an earlier session is not held against this one'
    Assert-Equal 'unknown' (Test-DesktopSessionHealthy -Lines @('[2026-09-09 14:00:00.000] [info] nothing relevant')) `
        'a log with no verdict yet says so'
    Assert-Equal $true ((Get-SecurityProductRemedy -ProviderName 'FWPM_PROVIDER_MPSSVC_WF') -match '(?i)windows firewall') `
        'a Windows Firewall filter is a Windows Firewall remedy'

    # The unpacked runtime image: the probe verdict is what decides whether a
    # rebuild is offered, so it must never call a working image broken.
    $healthyJson = '{"prefix": "C:\\\\x", "failed": {}, "entry": "ok"}'
    $healthy = ConvertFrom-RuntimeImageProbe -Stdout $healthyJson
    Assert-Equal 'healthy' $healthy.State 'an image whose imports all load is healthy'
    Assert-Equal 0 $healthy.Problems.Count 'a healthy image reports no problems'

    # The failure this exists for, quoted from a real machine.
    $sqliteJson = '{"prefix": "C:\\\\x", "failed": {"sqlite3": "ImportError: DLL load failed while importing _sqlite3: The specified module could not be found."}, "entry": "broken: ImportError: DLL load failed while importing _sqlite3: The specified module could not be found."}'
    $sqlite = ConvertFrom-RuntimeImageProbe -Stdout $sqliteJson
    Assert-Equal 'broken' $sqlite.State 'a missing sqlite3 extension makes the image broken'
    Assert-Equal $true (($sqlite.Problems -join ' ') -match '_sqlite3') 'the problem names the module that failed'

    # An unrelated import error in the entry module is reported, not acted on:
    # rebuilding would not fix it and would destroy a working image.
    $inconclusiveJson = '{"prefix": "C:\\\\x", "failed": {}, "entry": "inconclusive: RuntimeError: no settings"}'
    $inconclusive = ConvertFrom-RuntimeImageProbe -Stdout $inconclusiveJson
    Assert-Equal 'healthy' $inconclusive.State 'a non-file import failure does not condemn the image'
    Assert-Equal $true ($inconclusive.Note -match 'no settings') 'but it is still reported as a note'

    Assert-Equal 'broken' (ConvertFrom-RuntimeImageProbe -Stdout '' -Stderr 'no such file' -ExitCode 2).State `
        'an interpreter that cannot run at all is broken'
    Assert-Equal 'broken' (ConvertFrom-RuntimeImageProbe -Stdout 'Traceback (most recent call last):').State `
        'output without JSON is broken, not silently healthy'
    Assert-Equal 'broken' (ConvertFrom-RuntimeImageProbe -Stdout 'not json').State `
        'malformed JSON is broken rather than an exception'
    # A log line that merely starts with a brace before the real payload must
    # not be mistaken for it.
    $noisy = ConvertFrom-RuntimeImageProbe -Stdout ("{noise}`n" + $healthyJson)
    Assert-Equal 'healthy' $noisy.State 'the last JSON line is the payload'

    $probeSource = Get-RuntimeImageProbeSource -Required @('sqlite3') -Entry 'local_runtime.main'
    Assert-Equal $true ($probeSource -match "REQUIRED = \['sqlite3'\]") 'the probe carries the required modules'
    Assert-Equal $true ($probeSource -match "importlib.import_module\('local_runtime.main'\)") 'the probe imports the entry module'
    Assert-Equal $true ($probeSource -match "'marshal' in str\(exc\)") 'a truncated bytecode file counts as broken'
    Assert-Equal $false ($probeSource -match '\$') 'no PowerShell variable survives into the probe'

    # Which processes a rebuild must stop. Killing the wrong variant's daemon
    # is the one mistake here that costs a user data, so the folder test is
    # anchored and separator-terminated: ~\.cairnly must not match ~\.cairnly-beta.
    $prodRoots = @('C:\Users\someone\.cairnly', 'C:\Users\someone\.cairnly\runtime')
    $shared = 'C:\Users\someone\.cairnly\runtime\versions\26.1\pyapp\win32-x64\pyapp\python.exe'
    Assert-Equal $true (Test-VariantProcess -AppName 'Cairnly' -Roots $prodRoots `
        -Process ([pscustomobject]@{ Name = 'Cairnly.exe'; ExecutablePath = 'C:\Users\someone\AppData\Local\Programs\cairnly-desktop-client\Cairnly.exe' })) `
        'the variant''s own app is stopped'
    Assert-Equal $true (Test-VariantProcess -AppName 'Cairnly' -Roots $prodRoots `
        -Process ([pscustomobject]@{ Name = 'python.exe'; ExecutablePath = $shared })) `
        'a runtime under the variant''s data folder is stopped'
    Assert-Equal $false (Test-VariantProcess -AppName 'Cairnly' -Roots $prodRoots `
        -Process ([pscustomobject]@{ Name = 'python.exe'; ExecutablePath = 'C:\Users\someone\.cairnly-beta\runtime\pyapp\python.exe' })) `
        'the beta runtime is not touched by a prod rebuild'
    Assert-Equal $false (Test-VariantProcess -AppName 'Cairnly' -Roots $prodRoots `
        -Process ([pscustomobject]@{ Name = 'python.exe'; ExecutablePath = 'C:\Users\someone\.cairnly-old\runtime\pyapp\python.exe' })) `
        'a sibling folder sharing the prefix is not touched'
    Assert-Equal $false (Test-VariantProcess -AppName 'Cairnly' -Roots $prodRoots `
        -Process ([pscustomobject]@{ Name = 'python.exe'; ExecutablePath = 'C:\Python312\python.exe' })) `
        'an unrelated python is not touched'
    Assert-Equal $false (Test-VariantProcess -AppName 'Cairnly' -Roots $prodRoots `
        -Process ([pscustomobject]@{ Name = 'CairnlyBeta.exe'; ExecutablePath = 'C:\p\CairnlyBeta.exe' })) `
        'another variant''s app is not touched'
    Assert-Equal $false (Test-VariantProcess -AppName 'Cairnly' -Roots $prodRoots `
        -Process ([pscustomobject]@{ Name = 'python.exe'; ExecutablePath = '' })) `
        'a process whose path cannot be read is left alone'
    # Windows reports the same path with either separator.
    Assert-Equal $true (Test-VariantProcess -AppName 'Cairnly' -Roots $prodRoots `
        -Process ([pscustomobject]@{ Name = 'runtime.exe'; ExecutablePath = 'C:/Users/someone/.cairnly/runtime/x/runtime.exe' })) `
        'a forward-slash path under the folder still matches'
    # ... and a root written with forward slashes must match a backslash path,
    # because a CAIRNLY_HOME override can carry either spelling into -Fix.
    Assert-Equal $true (Test-VariantProcess -AppName 'Cairnly' -Roots @('C:/Users/someone/.cairnly') `
        -Process ([pscustomobject]@{ Name = 'python.exe'; ExecutablePath = $shared })) `
        'a forward-slash root matches a backslash path'
    # The prefix rule survives normalisation: .cairnly cannot claim .cairnly-beta.
    Assert-Equal $false (Test-VariantProcess -AppName 'Cairnly' -Roots @('C:/Users/someone/.cairnly') `
        -Process ([pscustomobject]@{ Name = 'python.exe'; ExecutablePath = 'C:\Users\someone\.cairnly-beta\runtime\pyapp\python.exe' })) `
        'normalising separators does not weaken the sibling-folder guard'

    # The rebuild repairs the image the app actually starts, which is not
    # always the newest launcher on disk. On 2026-10-27 a beta install at
    # 26.1019.0-beta.24 had 26.1021.0-beta.52 staged beside it; picking the
    # newest would have checked, and rebuilt, an image nothing was running.
    $staged = @(
        [pscustomobject]@{ Version = '26.1019.0-beta.24'; Platform = 'win32-x64'
                           Launcher = 'C:\u\.cairnly-beta\runtime\versions\26.1019.0-beta.24\packaged\win32-x64\runtime.exe'
                           Modified = [datetime]'2026-10-19T17:09:06'; RuntimeDir = 'C:\u\.cairnly-beta\runtime\versions\26.1019.0-beta.24' }
        [pscustomobject]@{ Version = '26.1021.0-beta.52'; Platform = 'win32-x64'
                           Launcher = 'C:\u\.cairnly-beta\runtime\versions\26.1021.0-beta.52\packaged\win32-x64\runtime.exe'
                           Modified = [datetime]'2026-10-22T16:27:26'; RuntimeDir = 'C:\u\.cairnly-beta\runtime\versions\26.1021.0-beta.52' }
    )
    $picked = Select-ActiveRuntimeLauncherFromInfo -LauncherPath $staged[0].Launcher -Source 'running daemon (runtime.lock)' -Launchers $staged
    Assert-Equal '26.1019.0-beta.24' $picked.Launcher.Version 'the running daemon''s image wins over the newest staged launcher'
    Assert-Equal 'running daemon (runtime.lock)' $picked.Source 'and the report says where the choice came from'
    # A recorded launcher that is no longer on disk is not a target.
    $gone = Select-ActiveRuntimeLauncherFromInfo -LauncherPath 'C:\u\.cairnly-beta\runtime\versions\26.900\packaged\win32-x64\runtime.exe' -Source 'x' -Launchers $staged
    Assert-Equal $null $gone.Launcher 'a recorded launcher that is not staged is ignored'
    # Separator and case differences are the same file.
    $same = Select-ActiveRuntimeLauncherFromInfo `
        -LauncherPath 'c:/U/.cairnly-beta/runtime/versions/26.1021.0-beta.52/packaged/win32-x64/RUNTIME.EXE' -Source 'x' -Launchers $staged
    Assert-Equal '26.1021.0-beta.52' $same.Launcher.Version 'the match ignores separator and case differences'
    # The registry's installDir is the image, not the launcher: three levels up.
    Assert-Equal 'C:\u\.cairnly-beta\runtime\versions\26.1021.0-beta.52' `
        (Get-RuntimeVersionDirFromInstallDir 'C:\u\.cairnly-beta\runtime\versions\26.1021.0-beta.52\pyapp\win32-x64\pyapp') `
        'an instance record''s install dir resolves to its version folder'

    # A lock outlives the daemon that wrote it. On 2026-10-27 a beta lock named
    # pid 8168, which was gone, while 26.1021.0-beta.52 was the newest staged
    # launcher: the stale lock still chose 26.1019.0-beta.24 and the report
    # called it a "running daemon". A dead daemon proves nothing about which
    # image starts next, so its lock must not outrank the other sources.
    $liveLocks = @([pscustomobject]@{ Pid = 900; Launcher = $staged[0].Launcher })
    $deadLocks = @([pscustomobject]@{ Pid = 8168; Launcher = $staged[0].Launcher })
    $alive = Select-ActiveLauncherFromLocks -Locks $liveLocks -LivePids @(900, 1234) -Launchers $staged
    Assert-Equal '26.1019.0-beta.24' $alive.Launcher.Version 'a live daemon''s lock chooses its image'
    $stale = Select-ActiveLauncherFromLocks -Locks $deadLocks -LivePids @(900, 1234) -Launchers $staged
    Assert-Equal $null $stale.Launcher 'a lock left by a dead daemon chooses nothing'
    # Several locks: the live one wins even when a stale one is read first.
    $mixed = Select-ActiveLauncherFromLocks -Locks @($deadLocks[0], [pscustomobject]@{ Pid = 900; Launcher = $staged[1].Launcher }) `
        -LivePids @(900) -Launchers $staged
    Assert-Equal '26.1021.0-beta.52' $mixed.Launcher.Version 'a stale lock earlier in the list does not shadow a live one'

    # Every repair -Fix offers must exist, or the user is told which one is
    # broken instead of the run dying with a command-not-found halfway through.
    $missingRepairs = @($script:RepairSequence | Where-Object {
        $null -eq (Get-Command -Name $_ -CommandType Function -ErrorAction SilentlyContinue)
    })
    Assert-Equal 0 $missingRepairs.Count ('every repair in the sequence is a function of this script' + $(if ($missingRepairs.Count -gt 0) { ' (' + ($missingRepairs -join ', ') + ')' } else { '' }))
    Assert-Equal 1 (@($script:RepairSequence | Where-Object { $_ -eq 'Repair-RuntimeImage' }).Count) `
        'the damaged-image rebuild is offered by -Fix'

    # The rebuild rewrites PyApp's per-user distribution cache as well as the
    # image folder, so the approval prompt has to name it. Derived from the same
    # LOCALAPPDATA PyApp's ProjectDirs uses, and never from the Cairnly data folder.
    $cachePath = Get-PyappDistributionCachePath
    Assert-Equal $true ($cachePath -like '*\pyapp\cache\distributions') `
        'the distribution cache path is where PyApp materialises its copy'
    Assert-Equal $false ($cachePath -like '*.cairnly*') `
        'the distribution cache is outside the Cairnly data folder'

    Write-Host ''
    if ($failures.Count -eq 0) {
        Write-Host ("  All {0} self-tests passed." -f $tally.Total) -ForegroundColor Green
        return 0
    }
    Write-Host ("  {0} of {1} self-test(s) failed." -f $failures.Count, $tally.Total) -ForegroundColor Red
    return 1
}

# ═══════════════════════════════════════════════════════════════════════════
#  Entry point
# ═══════════════════════════════════════════════════════════════════════════

function Resolve-DesktopExecutable {
    <#
      Where the desktop app lives, whether or not it is running.

      The running process is the reliable answer and the installed path is the
      fallback, because the whole point of the restart mode is to work when the
      app is not running - including when a previous attempt left it stopped.
    #>
    param([object[]] $Installed)

    $processes = Invoke-Safely -Context 'process list for launch' -Action { Get-CimInstance Win32_Process }
    foreach ($main in @(Get-DesktopMainProcess -Processes @($processes))) {
        if ($main.ExecutablePath) { return $main.ExecutablePath }
    }

    foreach ($item in @($Installed)) {
        $programs = Join-Path $env:LOCALAPPDATA 'Programs'
        if (-not (Test-Path -LiteralPath $programs)) { continue }
        $candidates = Invoke-Safely -Context 'desktop executable discovery' -Action {
            Get-ChildItem -LiteralPath $programs -Directory -Filter 'cairnly-desktop-client*' -ErrorAction SilentlyContinue |
                ForEach-Object { Join-Path $_.FullName ("{0}.exe" -f $item.AppName) } |
                Where-Object { Test-Path -LiteralPath $_ }
        }
        foreach ($candidate in @($candidates)) { return $candidate }
    }
    return $null
}

function Start-DesktopAsUser {
    <#
      Launch the app without handing it this script's administrator token.

      Start-Process from an elevated shell produces an elevated Cairnly, and an
      elevated Cairnly was refused the network on every single attempt on
      2026-09-09 while unelevated launches from the same machine mostly
      succeeded. It is also unkillable by the unelevated run that comes next,
      so one elevated launch poisons every later repair attempt.

      Explorer already runs as the ordinary user, so asking it to open the
      executable produces a process with the user's own token. This is only
      about elevation: it does not affect the per-process verdict, which was
      tested separately and is unrelated to who launches the app.
    #>
    param([string] $Path)

    # Belt and braces with the set-once at the top of the script: this is the
    # one place the restart mode launches the app, and Cairnly must never attach to
    # the diagnostics console (see the note at $env:ELECTRON_NO_ATTACH_CONSOLE).
    $env:ELECTRON_NO_ATTACH_CONSOLE = '1'

    if (-not (Test-IsAdministrator)) {
        Start-Process -FilePath $Path -ErrorAction Stop
        return 'direct'
    }

    $shell = Join-Path $env:WINDIR 'explorer.exe'
    if (Test-Path -LiteralPath $shell) {
        try {
            Start-Process -FilePath $shell -ArgumentList ('"{0}"' -f $Path) -ErrorAction Stop
            $imageName = [IO.Path]::GetFileName($Path)
            $deadline = (Get-Date).AddSeconds(20)
            while ((Get-Date) -lt $deadline) {
                Start-Sleep -Seconds 2
                $running = @(Invoke-Safely -Context 'de-elevated launch check' -Action {
                    Get-CimInstance Win32_Process -Filter ("Name='{0}'" -f $imageName) -ErrorAction SilentlyContinue
                })
                if ($running.Count -gt 0) { return 'explorer' }
            }
        } catch {
            Write-Verbose ("explorer launch failed: {0}" -f $_.Exception.Message)
        }
    }

    # No Explorer to delegate to. Say so rather than quietly producing the
    # elevated process this function exists to avoid.
    return 'refused'
}

function Invoke-RestartUntilHealthy {
    <#
      Restart the app until its runtime can reach the network, or give up and
      say why.

      This exists because the mitigation in -Fix only fires when a daemon is
      alive and reporting failures, and the situation people actually hit is
      broader than that: the app half-started, the daemon gone, or the app not
      running at all. The loop is the one that was run by hand repeatedly on
      2026-09-09, and it is a retry of a race rather than a repair - which is
      why it verifies every attempt and stops claiming success it cannot see.
    #>
    Write-Section 'Restart until healthy'

    $installed = @($script:Facts['variants'] | Where-Object { $_.Present })
    $exe = Resolve-DesktopExecutable -Installed $installed
    if (-not $exe) {
        Add-Finding -Id 'restart.noexe' -Severity 'fail' -Title 'Cannot find the desktop executable to launch'
        return 1
    }
    Write-Host ("  app: {0}" -f $exe) -ForegroundColor Gray
    if (Test-IsAdministrator) {
        Write-Host '  running elevated; the relaunch will be handed to Explorer so Cairnly does not inherit administrator' -ForegroundColor DarkGray
    }

    $imageName = [IO.Path]::GetFileName($exe)
    $logPath = $null
    foreach ($item in $installed) {
        $candidate = Join-Path (Join-Path $item.LogRoot 'desktop') 'main.log'
        if (Test-Path -LiteralPath $candidate) { $logPath = $candidate; break }
    }

    $attempts = $RestartRetries + 1
    for ($attempt = 1; $attempt -le $attempts; $attempt++) {
        Write-Host ''
        Write-Host ("  attempt {0} of {1}" -f $attempt, $attempts) -ForegroundColor Cyan

        $snapshot = @(Invoke-Safely -Context 'process list for restart' -Action { Get-CimInstance Win32_Process })
        $locks = @(Get-RuntimeLockInfo -Installed $installed)
        $lockPids = @($locks | Where-Object { $_.Pid } | ForEach-Object { [int] $_.Pid })

        # The app by image name, and the daemon by the pid its lock records.
        # Both stay readable when the target is elevated and this script is not;
        # ExecutablePath and CommandLine do not.
        $targets = @()
        $targets += @(Get-CairnlyAppProcess -Processes $snapshot -Installed $installed)
        $targets += @($snapshot | Where-Object {
            ($lockPids -contains [int] $_.ProcessId) -or
            ($_.ExecutablePath -match '(?i)\\\.cairnly[a-z-]*\\' -and $_.Name -match '(?i)^(python|pythonw|runtime)\.exe$')
        })
        $targets = @($targets | Sort-Object -Property ProcessId -Unique)

        $killed = @()
        $unreachable = @()
        foreach ($process in $targets) {
            try {
                Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop
                $killed += [int] $process.ProcessId
            } catch {
                # A process that has already exited is not out of reach. The
                # Electron main takes its children with it, so this list is
                # stale by the time it is walked, and counting those as
                # refusals reported an elevated Cairnly that did not exist.
                if (-not (Get-Process -Id $process.ProcessId -ErrorAction SilentlyContinue)) {
                    $killed += [int] $process.ProcessId
                    continue
                }
                $unreachable += [pscustomobject]@{ ProcessId = [int] $process.ProcessId; Name = [string] $process.Name }
            }
        }
        Write-Host ("    stopped {0} process(es)" -f $killed.Count) -ForegroundColor DarkGray

        if ($unreachable.Count -gt 0) {
            $listing = (@($unreachable) | ForEach-Object { "pid {0} {1}" -f $_.ProcessId, $_.Name }) -join ', '
            Write-Host ("    cannot stop {0}: {1}" -f $unreachable.Count, $listing) -ForegroundColor Red
            Add-Finding -Id 'restart.elevated' -Severity 'fail' `
                -Title 'Cairnly is running with administrator rights and this script cannot stop it' `
                -Detail ("{0}`nA process at higher integrity than this script cannot be terminated by it, and Windows hides its command line, which is why it also looks invisible to the other checks." -f $listing) `
                -RootCause ('Cairnly was started from an elevated prompt, so it holds an administrator token. On this machine an ' +
                            'elevated Cairnly is refused the network on every attempt, and an unelevated repair cannot clear it ' +
                            'because it cannot stop the processes.') `
                -Remedy ('Quit Cairnly from its own window or tray, then run this again unelevated. Or run this script once ' +
                         'from an elevated prompt: it will stop the elevated processes and hand the relaunch to Explorer ' +
                         'so the new Cairnly runs as you rather than as administrator.')
            return 1
        }

        Start-Sleep -Seconds 8
        $remaining = @(Invoke-Safely -Context 'restart verification' -Action {
            Get-CimInstance Win32_Process -Filter ("Name='{0}'" -f $imageName) -ErrorAction SilentlyContinue
        })
        if ($remaining.Count -gt 0) {
            Write-Host ("    {0} {1} process(es) will not die; not relaunching" -f $remaining.Count, $imageName) -ForegroundColor Red
            continue
        }

        $launchedBy = 'direct'
        try {
            $launchedBy = Start-DesktopAsUser -Path $exe
        } catch {
            Write-Host ("    launch failed: {0}" -f $_.Exception.Message) -ForegroundColor Red
            continue
        }
        if ($launchedBy -eq 'refused') {
            Add-Finding -Id 'restart.noexplorer' -Severity 'fail' `
                -Title 'Refused to launch Cairnly with administrator rights' `
                -Detail 'This script is elevated and Explorer is not available to launch Cairnly as you instead.' `
                -Remedy 'Start Cairnly normally from the Start menu, or re-run this script from an ordinary prompt.'
            return 1
        }
        Write-Host ("    relaunched ({0}); waiting up to {1}s for the verdict" -f $launchedBy, $RestartWaitSeconds) -ForegroundColor DarkGray

        # Both halves have to pass. The filter judges the app and the runtime
        # separately, so a reachable daemon behind a refused app is a Cairnly that
        # opens and cannot load a model.
        $verdict = Wait-ForDaemonEgress -TimeoutSeconds $RestartWaitSeconds -ExcludePids $killed
        $appVerdict = 'unknown'
        if ($logPath) {
            $lines = @(Invoke-Safely -Context 'desktop log read' -Action {
                Get-Content -LiteralPath $logPath -Tail 400 -ErrorAction Stop
            })
            $appVerdict = Test-DesktopSessionHealthy -Lines $lines
        }

        $daemonOk = ($null -ne $verdict -and $verdict.Healthy)
        Write-Host ("    runtime: {0}    app: {1}" -f `
            $(if ($null -eq $verdict) { 'no answer' } elseif ($verdict.Healthy) { 'reaches the network' } else { 'refused' }), `
            $appVerdict) -ForegroundColor DarkGray

        if ($daemonOk -and $appVerdict -ne 'denied') {
            Write-Host ("    HEALTHY - runtime on port {0}, and the app reports no denial" -f $verdict.Port) -ForegroundColor Green
            Add-Finding -Id 'restart.healthy' -Severity 'ok' `
                -Title ("Cairnly is running, its runtime reaches the network and the app is not refused (attempt {0} of {1})" -f $attempt, $attempts) `
                -Detail ("port {0}; app log verdict: {1}" -f $verdict.Port, $appVerdict)
            return 0
        }

        if ($daemonOk -and $appVerdict -eq 'denied') {
            Write-Host '    runtime is fine but the app itself was refused; retrying' -ForegroundColor Yellow
        }

        if ($attempt -lt $attempts -and $RestartBackoffSeconds -gt 0) {
            Write-Host ("    waiting {0}s before the next attempt" -f $RestartBackoffSeconds) -ForegroundColor DarkGray
            Start-Sleep -Seconds $RestartBackoffSeconds
        }
    }

    Add-Finding -Id 'restart.exhausted' -Severity 'fail' `
        -Title ("Cairnly still cannot reach the network after {0} restart(s)" -f $attempts) `
        -RootCause ('Each launch is judged independently by a packet filter, so restarting is a retry of that ' +
                    'decision rather than a repair. Losing it several times in a row is expected.') `
        -Remedy ('Run this script without -RestartUntilHealthy for the full diagnosis, elevated if possible, to name ' +
                 'the filter and the product that owns it. The durable fix is an allow rule in that product for the ' +
                 'desktop executable and the runtime''s python.exe.')
    return 1
}

function Invoke-Main {
    Write-Host ''
    Write-Host '  Cairnly Windows doctor' -ForegroundColor White
    Write-Host '  Offline diagnostics for the desktop app and its local runtime.' -ForegroundColor DarkGray

    if (Test-DoubleDashSwitch -Arguments (@([Environment]::GetCommandLineArgs()) + @($script:RawInvocation -split '\s+'))) {
        Write-Host ''
        Write-Host '  Note: PowerShell ignores GNU-style switches such as "--fix" without an error.' -ForegroundColor Yellow
        Write-Host '  Use -Fix (single dash). This run applies whatever the parameters below say.' -ForegroundColor Yellow
    }

    Invoke-EnvironmentInventory
    if ($RestartUntilHealthy) {
        # A deliberate short path: no diagnosis, no bundle, just the loop and
        # its verdict. People reach for this when the app is broken now.
        return (Invoke-RestartUntilHealthy)
    }
    Invoke-NetworkChecks
    Invoke-PortChecks
    # After the ports: the contrast reads the daemon's own /health, reached
    # through the lock files discovered there.
    Invoke-EgressContrastCheck
    # After the contrast: the desktop log says whether the app was refused or
    # merely unanswered, which the daemon's own probe reasons cannot.
    Invoke-DesktopLogScan
    # And the filtering platform says who did the refusing.
    if ($WfpFilterDump) {
        $script:Facts['wfpFilterXml'] = Invoke-Safely -Context ("read {0}" -f $WfpFilterDump) -Action {
            Get-Content -LiteralPath $WfpFilterDump -Raw -ErrorAction Stop
        }
    }
    if ($WfpDump) {
        Write-Section 'Who refused the connection'
        $supplied = Invoke-Safely -Context ("read {0}" -f $WfpDump) -Action {
            Get-Content -LiteralPath $WfpDump -Raw -ErrorAction Stop
        }
        Add-WfpDropFinding -Xml $supplied -Source ("from {0}" -f $WfpDump)
    } else {
        Invoke-WfpDropCheck
    }
    Invoke-AccessChecks

    $rootCauses = Resolve-RootCause
    Invoke-Mitigations

    # Re-check whether the fixes actually resolved anything, rather than
    # claiming success because a command exited zero.
    $applied = @($script:Mitigations | Where-Object { $_.Outcome -eq 'applied' })
    $unfixed = @($script:Mitigations | Where-Object { $_.Outcome -eq 'failed' })
    if ($applied.Count -gt 0 -or $unfixed.Count -gt 0) {
        Write-Section 'After mitigation'
        if ($applied.Count -gt 0) {
            Write-Host ("  {0} fix(es) applied." -f $applied.Count) -ForegroundColor Green
            foreach ($fix in $applied) { Write-Host ("    {0}: {1}" -f $fix.Title, $fix.Detail) -ForegroundColor DarkGray }
        }
        if ($unfixed.Count -gt 0) {
            Write-Host ("  {0} fix(es) did not resolve their finding:" -f $unfixed.Count) -ForegroundColor Yellow
            foreach ($fix in $unfixed) { Write-Host ("    {0}: {1}" -f $fix.Title, $fix.Detail) -ForegroundColor Yellow }
        }
        Write-Host '  Re-run this script to confirm the state you are left with.' -ForegroundColor Gray
    }

    $bundle = Save-DiagnosticBundle -RootCauses $rootCauses

    Write-Section 'Summary'
    $counts = @{ ok = 0; info = 0; warn = 0; fail = 0 }
    foreach ($finding in $script:Findings) { $counts[$finding.Severity] = $counts[$finding.Severity] + 1 }
    Write-Host ("  {0} ok, {1} info, {2} warning(s), {3} failure(s)" -f $counts.ok, $counts.info, $counts.warn, $counts.fail)

    if ($counts.fail -gt 0) {
        if ($bundle) {
            Write-Host ("  Unresolved problems remain. Upload {0}" -f $bundle) -ForegroundColor Yellow
        }
        return 1
    }
    if ($counts.warn -gt 0) { return 0 }
    return 0
}

if ($SelfTest) {
    exit (Invoke-SelfTest)
}

exit (Invoke-Main)
