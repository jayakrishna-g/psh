<#
.SYNOPSIS
    Minimal Describe/It/Should test framework for the harness suite.

.DESCRIPTION
    The suite is a Pester suite: every case file is a `*.Tests.ps1` with
    `Describe` / `It` / `Should`, and runs under `Invoke-Pester -Path <file>`
    wherever Pester is installed.

    Windows CI workers and clean Windows machines frequently have no Pester and
    no PowerShellGet to install one. Rather than make the whole suite unusable
    there, this module supplies just enough of the Pester surface to run the
    same case files unmodified, and reports results in the same shape. When
    Pester *is* present this module defines nothing and stays out of the way.

    Recognised here: `Describe`, `Context`, `It` (with `-Skip` / `-Because`),
    and `Should` with the operators the cases use. Not recognised: mocking,
    test drives, tags, `BeforeAll`/`AfterEach` and the rest of real Pester --
    cases in this suite are written to avoid needing them.
#>

Set-StrictMode -Version Latest

# The runner executes each case file in its own scope, so the framework's state
# cannot live in a module-level `$script:` variable that the functions reference:
# `$script:` inside a module function resolves against the *caller's* script
# scope at run time. A single process-wide state object avoids that entirely.
$global:CairnlyTestState = [pscustomobject]@{
    Pester      = [bool](Get-Command -Name Invoke-Pester -ErrorAction SilentlyContinue)
    Results     = New-Object System.Collections.ArrayList
    Describe    = New-Object System.Collections.ArrayList
    CurrentTest = $null
}

function Test-CairnlyPesterAvailable {
    <#
    .SYNOPSIS
        Whether real Pester is driving this run.
    #>
    [CmdletBinding()]
    [OutputType([bool])]
    param()
    return [bool]$global:CairnlyTestState.Pester
}

function Get-CairnlyTestResults {
    <#
    .SYNOPSIS
        The results collected by the fallback runner.
    #>
    [CmdletBinding()]
    param()
    return $global:CairnlyTestState.Results
}

function Reset-CairnlyTestResults {
    <#
    .SYNOPSIS
        Clear collected results before a run.
    #>
    [CmdletBinding()]
    param()
    $global:CairnlyTestState.Results.Clear()
    $global:CairnlyTestState.Describe.Clear()
    $global:CairnlyTestState.CurrentTest = $null
}

if (-not $global:CairnlyTestState.Pester) {

    function BeforeAll {
        <#
        .SYNOPSIS
            Run setup once before the tests in this file (fallback implementation).
        .DESCRIPTION
            Pester defers this script block until the enclosing block's tests are
            about to run. Because the fallback executes a case file top to bottom
            and runs each `It` inline, executing the block immediately gives the
            same ordering for the shape this suite uses.
        #>
        [CmdletBinding()]
        param(
            [Parameter(Mandatory, Position = 0)][scriptblock]$ScriptBlock
        )

        & $ScriptBlock
    }

    function AfterAll {
        <#
        .SYNOPSIS
            Run teardown after the tests in this file (fallback implementation).
        #>
        [CmdletBinding()]
        param(
            [Parameter(Mandatory, Position = 0)][scriptblock]$ScriptBlock
        )

        & $ScriptBlock
    }

    function Describe {
        <#
        .SYNOPSIS
            Group tests under a name (fallback implementation).
        #>
        [CmdletBinding()]
        param(
            [Parameter(Mandatory, Position = 0)][string]$Name,
            [Parameter(Position = 1)][scriptblock]$Fixture,
            [string[]]$Tag
        )

        if (-not $Fixture) {
            throw "Describe '$Name' was called without a script block."
        }

        [void]$global:CairnlyTestState.Describe.Add($Name)
        try {
            & $Fixture
        }
        finally {
            if ($global:CairnlyTestState.Describe.Count -gt 0) {
                $global:CairnlyTestState.Describe.RemoveAt($global:CairnlyTestState.Describe.Count - 1)
            }
        }
    }

    function Context {
        <#
        .SYNOPSIS
            Nested grouping; behaves like Describe here.
        #>
        [CmdletBinding()]
        param(
            [Parameter(Mandatory, Position = 0)][string]$Name,
            [Parameter(Position = 1)][scriptblock]$Fixture
        )
        Describe -Name $Name -Fixture $Fixture
    }

    function It {
        <#
        .SYNOPSIS
            A single test case (fallback implementation).
        #>
        [CmdletBinding()]
        param(
            [Parameter(Mandatory, Position = 0)][string]$Name,
            [switch]$Skip,
            [string]$Because,
            [Parameter(Mandatory, Position = 1)][scriptblock]$Test
        )

        $describe = if ($global:CairnlyTestState.Describe.Count -gt 0) {
            $global:CairnlyTestState.Describe -join ' / '
        }
        else { '(top level)' }

        if ($Skip) {
            [void]$global:CairnlyTestState.Results.Add([pscustomobject]@{
                    Describe = $describe; Name = $Name; Result = 'Skipped'
                    Message  = ("skipped" + $(if ($Because) { ": $Because" } else { "" }))
                    Error    = $null
                })
            return
        }

        $previous = $global:CairnlyTestState.CurrentTest
        $global:CairnlyTestState.CurrentTest = $Name
        try {
            & $Test
            [void]$global:CairnlyTestState.Results.Add([pscustomobject]@{
                    Describe = $describe; Name = $Name; Result = 'Passed'
                    Message = ''; Error = $null
                })
        }
        catch {
            [void]$global:CairnlyTestState.Results.Add([pscustomobject]@{
                    Describe = $describe; Name = $Name; Result = 'Failed'
                    Message = $_.Exception.Message
                    Error   = $_
                })
        }
        finally {
            $global:CairnlyTestState.CurrentTest = $previous
        }
    }

    function Should {
        <#
        .SYNOPSIS
            Assertion (fallback implementation).

        .DESCRIPTION
            Value comes from the pipeline or `-ActualValue`; the expectation is
            the positional argument after the operator switch.
        #>
        [CmdletBinding()]
        param(
            [Parameter(ValueFromPipeline)][object]$ActualValue,
            [Parameter(Position = 0)][object]$ExpectedValue,
            [switch]$Be,
            [switch]$BeExactly,
            [switch]$BeGreaterThan,
            [switch]$BeGreaterOrEqual,
            [switch]$BeLessThan,
            [switch]$BeLessOrEqual,
            [switch]$BeNullOrEmpty,
            [switch]$BeTrue,
            [switch]$BeFalse,
            [switch]$BeOfType,
            [switch]$Match,
            [switch]$MatchExactly,
            [switch]$Contain,
            [switch]$HaveCount,
            [switch]$BeIn,
            [switch]$Throw,
            [switch]$NotThrow,
            [switch]$Not,
            [string]$Because
        )

        begin { $collected = New-Object System.Collections.ArrayList }

        process { [void]$collected.Add($ActualValue) }

        end {
            # Pester collects pipeline input; one value stays scalar, several
            # become an array (so `@(1,2,3) | Should -HaveCount 3` works).
            $actual = if ($collected.Count -eq 0) { $null }
            elseif ($collected.Count -eq 1) { $collected[0] }
            else { $collected.ToArray() }

            $suffix = if ($Because) { " (because $Because)" } else { '' }
            $negate = [bool]$Not

            $pass = $true
            $description = ''

            if ($BeExactly) {
                $pass = ($actual -ceq $ExpectedValue)
                $description = "expected exactly [$ExpectedValue], got [$actual]"
            }
            elseif ($Be) {
                # Pester's -Be is loose equality; -BeExactly is the strict form.
                $pass = ($actual -eq $ExpectedValue)
                $description = "expected [$ExpectedValue], got [$actual]"
            }
            elseif ($BeGreaterThan) {
                $pass = ($actual -gt $ExpectedValue)
                $description = "expected > $ExpectedValue, got [$actual]"
            }
            elseif ($BeGreaterOrEqual) {
                $pass = ($actual -ge $ExpectedValue)
                $description = "expected >= $ExpectedValue, got [$actual]"
            }
            elseif ($BeLessThan) {
                $pass = ($actual -lt $ExpectedValue)
                $description = "expected < $ExpectedValue, got [$actual]"
            }
            elseif ($BeLessOrEqual) {
                $pass = ($actual -le $ExpectedValue)
                $description = "expected <= $ExpectedValue, got [$actual]"
            }
            elseif ($BeNullOrEmpty) {
                $pass = [string]::IsNullOrEmpty([string]$actual)
                $description = "expected null or empty, got [$actual]"
            }
            elseif ($BeTrue) {
                $pass = ($actual -eq $true)
                $description = "expected `$true, got [$actual]"
            }
            elseif ($BeFalse) {
                $pass = ($actual -eq $false)
                $description = "expected `$false, got [$actual]"
            }
            elseif ($BeOfType) {
                $pass = ($actual -is $ExpectedValue)
                $description = "expected type $ExpectedValue, got $(if ($null -eq $actual) { 'null' } else { $actual.GetType().FullName })"
            }
            elseif ($Match -or $MatchExactly) {
                $pass = ([string]$actual -match [string]$ExpectedValue)
                $description = "expected to match /$ExpectedValue/, got [$actual]"
            }
            elseif ($Contain) {
                $pass = @($actual) -contains $ExpectedValue
                $description = "expected to contain [$ExpectedValue], got [$actual]"
            }
            elseif ($HaveCount) {
                $pass = (@($actual).Count -eq [int]$ExpectedValue)
                $description = "expected count $ExpectedValue, got $(@($actual).Count)"
            }
            elseif ($BeIn) {
                $pass = @($ExpectedValue) -contains $actual
                $description = "expected [$actual] to be one of [$($ExpectedValue -join ', ')]"
            }
            elseif ($Throw) {
                if ($actual -is [scriptblock]) {
                    try { & $actual; $pass = $false }
                    catch { $pass = $true }
                }
                else { $pass = $false }
                $description = 'expected the script block to throw'
            }
            elseif ($NotThrow) {
                if ($actual -is [scriptblock]) {
                    try { & $actual; $pass = $true }
                    catch { $pass = $false }
                }
                else { $pass = $true }
                $description = 'expected the script block not to throw'
            }
            else {
                $pass = $false
                $description = 'no assertion operator given'
            }

            if ($negate) { $pass = -not $pass }

            if (-not $pass) {
                $prefix = if ($negate) { 'NOT ' } else { '' }
                throw "Expected $prefix$description$suffix"
            }
        }
    }

    function Invoke-Pester {
        <#
        .SYNOPSIS
            Minimal stand-in for `Invoke-Pester -Path` in the fallback runner.
        .DESCRIPTION
            Runs one case file (or every `*.Tests.ps1` under a directory) and
            returns a summary object. Only the subset of Pester's parameters the
            suite uses is accepted; anything else fails loudly rather than being
            silently ignored.
        #>
        [CmdletBinding()]
        param(
            [Parameter(Mandatory)][string]$Path,
            [switch]$PassThru,
            [switch]$Show
        )

        Reset-CairnlyTestResults

        $files = @()
        if (Test-Path -LiteralPath $Path -PathType Container) {
            $files = Get-ChildItem -LiteralPath $Path -Filter '*.Tests.ps1' -Recurse |
                Sort-Object FullName | Select-Object -ExpandProperty FullName
        }
        else {
            $files = @((Resolve-Path -LiteralPath $Path).Path)
        }

        foreach ($file in $files) {
            try {
                & $file
            }
            catch {
                [void]$global:CairnlyTestState.Results.Add([pscustomobject]@{
                        Describe = (Split-Path -Leaf $file)
                        Name     = '(case file)'
                        Result   = 'Failed'
                        Message  = "the case file threw: $($_.Exception.Message)"
                        Error    = $_
                    })
            }
        }

        $results = @($global:CairnlyTestState.Results)
        $summary = [pscustomobject]@{
            Path    = $Path
            Files   = $files.Count
            Total   = $results.Count
            Passed  = @($results | Where-Object Result -eq 'Passed').Count
            Failed  = @($results | Where-Object Result -eq 'Failed').Count
            Skipped = @($results | Where-Object Result -eq 'Skipped').Count
            Results = $results
            Framework = 'cairnly-fallback'
        }

        if ($Show -or -not $PassThru) {
            Write-CairnlyTestSummary -Summary $summary
        }
        return $summary
    }

    function Write-CairnlyTestSummary {
        <#
        .SYNOPSIS
            Print a summary in the same shape whether or not Pester ran.
        #>
        [CmdletBinding()]
        param(
            [Parameter(Mandatory)][object]$Summary
        )

        foreach ($result in @($Summary.Results)) {
            $mark = switch ($result.Result) {
                'Passed' { '  [PASS]' }
                'Failed' { '  [FAIL]' }
                'Skipped' { '  [SKIP]' }
                default { '  [????]' }
            }
            Write-Host "$mark $($result.Describe) :: $($result.Name)"
            if ($result.Result -eq 'Failed') {
                Write-Host "         $($result.Message)"
            }
            elseif ($result.Result -eq 'Skipped' -and $result.Message) {
                Write-Host "         $($result.Message)"
            }
        }

        Write-Host ''
        Write-Host ("Tests: {0}  Passed: {1}  Failed: {2}  Skipped: {3}" -f `
            $Summary.Total, $Summary.Passed, $Summary.Failed, $Summary.Skipped)
    }
}

$exported = @('Test-CairnlyPesterAvailable', 'Get-CairnlyTestResults', 'Reset-CairnlyTestResults')
if (-not $global:CairnlyTestState.Pester) {
    $exported += @('BeforeAll', 'AfterAll', 'Describe', 'Context', 'It', 'Should',
        'Invoke-Pester', 'Write-CairnlyTestSummary')
}
Export-ModuleMember -Function $exported
