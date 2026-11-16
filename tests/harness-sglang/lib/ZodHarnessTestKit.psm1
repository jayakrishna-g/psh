<#
.SYNOPSIS
    Shared helpers for the Zod harness / SGLang fault-injection test suite.

.DESCRIPTION
    The suite tests Zod's own agentic harness against the failure modes of
    open-weight models served by SGLang. The system under test is the harness,
    not the model: a model misbehaving is an input to survive, never a defect.

    This module is the Windows-side kit. It locates a Python interpreter, locates
    the repository's runtime source, and invokes the fault-injection probe
    (`lib/zod_harness_probe.py`) which drives Zod's *real* harness modules:

      * `local_runtime.gateway.llm.StreamingOpenAIChatModel` -- model layer
      * a real `pydantic_ai.Agent` with typed tools        -- refusal path
      * `local_runtime.llm.retry_transport`                -- retry policy

    Only PowerShell and a Python interpreter are required. No GPU, no weights,
    no running SGLang server, and no network egress.

.NOTES
    Every case is a separate `*.Tests.ps1` file and runs on its own:

        Invoke-Pester -Path .\cases\A01_TruncatedSseStream.Tests.ps1
#>

Set-StrictMode -Version Latest

$script:HarnessSglangRoot = Split-Path -Parent $PSScriptRoot

# ---------------------------------------------------------------------------
# Python discovery.
# ---------------------------------------------------------------------------

function Get-ZodTestPython {
    <#
    .SYNOPSIS
        Resolve the Python interpreter used to drive the probe.
    .DESCRIPTION
        Honours `ZOD_TEST_PYTHON` first, then falls back to the repo virtualenv,
        then the interpreter on PATH. Returns $null when nothing usable is
        found, so cases can skip rather than fail on a missing prerequisite.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param()

    if ($env:ZOD_TEST_PYTHON -and (Test-Path -LiteralPath $env:ZOD_TEST_PYTHON)) {
        return (Resolve-Path -LiteralPath $env:ZOD_TEST_PYTHON).Path
    }

    foreach ($candidate in @(
            (Join-Path $script:HarnessSglangRoot '..\..\..\.venv\Scripts\python.exe'),
            (Join-Path $script:HarnessSglangRoot '..\..\.venv\Scripts\python.exe'),
            (Join-Path $script:HarnessSglangRoot '..\..\..\.venv\bin\python')
        )) {
        if (Test-Path -LiteralPath $candidate) {
            return (Resolve-Path -LiteralPath $candidate).Path
        }
    }

    foreach ($name in @('python', 'python3')) {
        $found = Get-Command $name -ErrorAction SilentlyContinue
        if ($found) { return $found.Source }
    }
    return $null
}

function Get-ZodRuntimeSource {
    <#
    .SYNOPSIS
        Path to the repository's `apps/runtime` source tree.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param()

    return (Resolve-Path -LiteralPath (Join-Path $script:HarnessSglangRoot '..\..\runtime')).Path
}

function Get-ZodProbePath {
    <#
    .SYNOPSIS
        Path to the fault-injection probe.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param()
    return (Join-Path $PSScriptRoot 'zod_harness_probe.py')
}

# ---------------------------------------------------------------------------
# Prerequisite checks.
# ---------------------------------------------------------------------------

function Test-ZodHarnessPrerequisites {
    <#
    .SYNOPSIS
        Check whether the probe can run here; returns a reason when it cannot.
    .DESCRIPTION
        Returns an object with `Ready`, `Python`, and `Reason`. Cases call this
        and emit a skip when it is not ready, so the suite degrades honestly on a
        machine without the runtime dependencies.
    #>
    [CmdletBinding()]
    param()

    $python = Get-ZodTestPython
    if (-not $python) {
        return [pscustomobject]@{
            Ready  = $false
            Python = $null
            Reason = 'No Python interpreter found. Set ZOD_TEST_PYTHON or provision the repo venv.'
        }
    }

    $source = Get-ZodRuntimeSource
    if (-not (Test-Path -LiteralPath $source)) {
        return [pscustomobject]@{
            Ready  = $false
            Python = $python
            Reason = "Runtime source not found at $source"
        }
    }

    # Import the packages the probe depends on. Bounded: import only.
    $check = & $python -c "import httpx, pydantic_ai, openai; print('ok')" 2>&1
    if ($LASTEXITCODE -ne 0 -or -not ($check -match 'ok')) {
        return [pscustomobject]@{
            Ready  = $false
            Python = $python
            Reason = "Probe dependencies unavailable: $(($check | Select-Object -Last 1))"
        }
    }

    return [pscustomobject]@{ Ready = $true; Python = $python; Reason = $null }
}

function Get-ZodTestPrerequisites {
    <#
    .SYNOPSIS
        Cached prerequisite check, for use inside `Describe` bodies.
    .DESCRIPTION
        Case files need the readiness decision and its reason at `It`-parameter
        evaluation time, from inside a script block. A cached function call is
        visible there under both Pester and the bundled framework, whereas a
        plain variable defined at the top of a case file is not. The probe
        dependency check is a subprocess, so it runs once per session.
    #>
    [CmdletBinding()]
    param()

    if (-not (Test-Path -Path variable:global:ZodTestPrereq -ErrorAction SilentlyContinue) `
        -or -not $global:ZodTestPrereq) {
        $global:ZodTestPrereq = Test-ZodHarnessPrerequisites
    }
    return $global:ZodTestPrereq
}

function Invoke-ZodTruncationSweep {
    <#
    .SYNOPSIS
        Run the byte-offset truncation sweep, optionally over named windows.
    .PARAMETER Windows
        Offsets or `lo-hi` ranges. Omit for the exhaustive sweep (slow).
    #>
    [CmdletBinding()]
    param(
        [string[]]$Windows
    )

    $params = @{ Mode = 'sweep'; Scenario = 'truncate_sweep' }
    if ($Windows -and $Windows.Count -gt 0) { $params['TruncateOffsets'] = $Windows }
    return Invoke-ZodHarnessProbe @params
}

function Get-ZodSweepWindows {
    <#
    .SYNOPSIS
        Truncation-offset windows for a normal run.
    .DESCRIPTION
        The untruncated emission is ~700 bytes. Sweeping every offset is the
        exhaustive run and takes minutes, so a normal run covers the whole
        emission with representative windows: the SSE prefix, the tool-call
        frame, and the tail (including offsets past the end, which cut nothing).
        Set `ZOD_HARNESS_FULL_SWEEP=1` to return no windows, meaning "all
        offsets".
    #>
    [CmdletBinding()]
    [OutputType([string[]])]
    param()

    if ($env:ZOD_HARNESS_FULL_SWEEP -eq '1') { return @() }
    return @('0-40', '150-260', '300-400', '600-716')
}

# ---------------------------------------------------------------------------
# Probe invocation.
# ---------------------------------------------------------------------------

function Invoke-ZodHarnessProbe {
    <#
    .SYNOPSIS
        Run one probe scenario and return its verdict as a PowerShell object.
    .PARAMETER Mode
        `model` (StreamingOpenAIChatModel), `agent` (real Agent + tools),
        `transport` (retry transport), `sweep` (byte-offset truncation sweep),
        `egress` (shared HTTP pool reconnect), `cancel` (cancellation
        propagation), or `concurrent` (two isolated tenants).
    .PARAMETER Scenario
        Scenario name from the probe's catalogue, e.g. `truncate_mid_args`.
    .PARAMETER SchemaLevel
        `flat`, `nested`, or `recursive`.
    .PARAMETER MaxTurns
        Upper bound on agent turns for multi-turn scenarios.
    .PARAMETER TruncateOffsets
        Byte offsets or `lo-hi` ranges for `sweep` mode.
    .PARAMETER StallSeconds
        Server stall before the first frame, for `cancel`.
    .PARAMETER CancelAfterSeconds
        When to cancel the in-flight request, for `cancel`.
    .EXAMPLE
        Invoke-ZodHarnessProbe -Mode model -Scenario truncate_mid_args
    .EXAMPLE
        Invoke-ZodHarnessProbe -Mode sweep -Scenario truncate_sweep -TruncateOffsets '0-40'
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [ValidateSet('model', 'agent', 'transport', 'sweep', 'egress', 'cancel', 'concurrent')]
        [string]$Mode,
        [Parameter(Mandatory)][string]$Scenario,
        [ValidateSet('flat', 'nested', 'recursive')][string]$SchemaLevel = 'flat',
        [int]$MaxTurns = 1,
        [string[]]$TruncateOffsets,
        [double]$StallSeconds = 8.0,
        [double]$CancelAfterSeconds = 1.0
    )

    $python = Get-ZodTestPython
    if (-not $python) { throw 'No Python interpreter available for the harness probe.' }

    $probe = Get-ZodProbePath
    $source = Get-ZodRuntimeSource

    $arguments = @(
        $probe
        '--mode', $Mode
        '--scenario', $Scenario
        '--schema-level', $SchemaLevel
        '--max-turns', $MaxTurns
    )
    if ($TruncateOffsets) { $arguments += @('--truncate-offsets') + $TruncateOffsets }
    if ($Mode -eq 'cancel') {
        $arguments += @('--stall-seconds', $StallSeconds,
            '--cancel-after-seconds', $CancelAfterSeconds)
    }

    # The probe puts the repository's runtime source ahead of any installed copy
    # itself; PYTHONPATH here covers transitive imports (zod_sdk et al.).
    $previous = $env:PYTHONPATH
    $env:PYTHONPATH = $source
    try {
        $stdout = & $python @arguments 2>&1
        $exit = $LASTEXITCODE
    }
    finally {
        $env:PYTHONPATH = $previous
    }

    $joined = ($stdout | Out-String)
    $line = ($joined -split "`r?`n" | Where-Object { $_ -like 'ZOD_PROBE_JSON=*' } |
        Select-Object -Last 1)

    if (-not $line) {
        throw "Probe produced no verdict for scenario '$Scenario' (exit $exit). Output:`n$joined"
    }

    $json = $line.Substring('ZOD_PROBE_JSON='.Length)
    return $json | ConvertFrom-Json
}

# ---------------------------------------------------------------------------
# Assertion helpers shared by cases.
# ---------------------------------------------------------------------------

function Get-ZodToolCallCount {
    <#
    .SYNOPSIS
        Count tool calls in a probe verdict, optionally by tool name.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][object]$Result,
        [string]$ToolName
    )

    $calls = @($Result.tool_calls)
    if ($ToolName) { $calls = @($calls | Where-Object { $_.name -eq $ToolName }) }
    return $calls.Count
}

function Test-ZodSilentProceeded {
    <#
    .SYNOPSIS
        Whether a verdict shows malformed model output reaching execution.
    .DESCRIPTION
        This is the plan's Silent Corruption Rate (SCR), per run. A harness that
        raises on malformed output is acceptable; a harness that *executes* it is
        not. Returns $true when a call whose raw arguments did not parse, or
        violated the schema, was nonetheless executed rather than refused.
    #>
    [CmdletBinding()]
    [OutputType([bool])]
    param(
        [Parameter(Mandatory)][object]$Result
    )

    $ledger = $Result.ledger
    if (-not $ledger) { return $false }

    foreach ($entry in @($ledger.entries)) {
        foreach ($call in @($Result.tool_calls)) {
            if ($call.call_id -ne $entry.call_id) { continue }
            if (-not $call.args_valid_json) { return $true }
            if ($call.schema_ok -eq $false) { return $true }
        }
    }
    return $false
}

function Get-ZodTextAscii {
    <#
    .SYNOPSIS
        Encode a string to a space-separated code-point list.
    .DESCRIPTION
        Assertions about text must not depend on how PowerShell decoded a native
        process's output. Comparing code points keeps the comparison ASCII end to
        end, so a non-ASCII assertion tests the harness rather than the console
        code page.
    #>
    [CmdletBinding()]
    [OutputType([string])]
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$Text
    )

    $points = foreach ($ch in $Text.ToCharArray()) { [int][char]$ch }
    return ($points -join ' ')
}

function Compare-ZodTextCodepoints {
    <#
    .SYNOPSIS
        Compare two text values by code point, bypassing console encoding.
    .PARAMETER Result
        A probe verdict carrying `<field>_codepoints` and `expected_text_codepoints`.
    .PARAMETER Field
        Which text field to compare, e.g. `text`.
    #>
    [CmdletBinding()]
    [OutputType([bool])]
    param(
        [Parameter(Mandatory)][object]$Result,
        [string]$Field = 'text'
    )

    $actual = @($Result."${Field}_codepoints")
    $expected = @($Result.expected_text_codepoints)
    if ($expected.Count -eq 0) { return $false }
    if ($actual.Count -ne $expected.Count) { return $false }
    for ($i = 0; $i -lt $expected.Count; $i++) {
        if ([int]$actual[$i] -ne [int]$expected[$i]) { return $false }
    }
    return $true
}

function Get-ZodDuplicateSideEffects {
    <#
    .SYNOPSIS
        Number of duplicate side effects within a single turn (DSER).
    .DESCRIPTION
        A repeated args_hash under a new call_id means a non-idempotent tool was
        executed twice for what the model considered one action. Zero is the only
        acceptable value for the retry-safety cases.

        Note that this counts across the whole run. For a multi-turn scenario the
        scripted server re-emits the same frames each turn, so the same arguments
        legitimately recur -- that is the model asking again (a loop, C1), not a
        transport replay. Cases that care about the distinction assert on
        `colliding_call_ids` (same id, repeated) instead.
    #>
    [CmdletBinding()]
    [OutputType([int])]
    param(
        [Parameter(Mandatory)][object]$Result
    )

    $ledger = $Result.ledger
    if (-not $ledger -or -not $ledger.duplicate_args_hashes) { return 0 }
    return @($ledger.duplicate_args_hashes).Count
}

function Get-ZodReplayedCalls {
    <#
    .SYNOPSIS
        Count of call_ids executed more than once in a run.
    .DESCRIPTION
        A repeated call_id means the harness produced two executions under one
        identity. Within a turn that is a transport-level replay (the DSER
        violation). Across turns it can be the scripted model asking again, which
        is why cases pair this with the turn count.
    #>
    [CmdletBinding()]
    [OutputType([int])]
    param(
        [Parameter(Mandatory)][object]$Result
    )

    $ledger = $Result.ledger
    if (-not $ledger -or -not $ledger.colliding_call_ids) { return 0 }
    return @($ledger.colliding_call_ids).Count
}

function New-ZodSkippedDescribe {
    <#
    .SYNOPSIS
        Emit a Describe block that records a skipped case with its reason.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Reason
    )

    Describe $Name {
        It 'is skipped on this machine' -Skip:$true {
            # Reported as skipped, not passed: a missing prerequisite must never
            # read as coverage.
        } -Because $Reason
    }
}

Export-ModuleMember -Function @(
    'Get-ZodTestPython'
    'Get-ZodRuntimeSource'
    'Get-ZodProbePath'
    'Test-ZodHarnessPrerequisites'
    'Get-ZodTestPrerequisites'
    'Get-ZodSweepWindows'
    'Invoke-ZodHarnessProbe'
    'Invoke-ZodTruncationSweep'
    'Get-ZodToolCallCount'
    'Test-ZodSilentProceeded'
    'Get-ZodTextAscii'
    'Compare-ZodTextCodepoints'
    'Get-ZodDuplicateSideEffects'
    'Get-ZodReplayedCalls'
    'New-ZodSkippedDescribe'
)
