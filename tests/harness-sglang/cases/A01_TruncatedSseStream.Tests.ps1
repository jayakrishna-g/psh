<#
.SYNOPSIS
    A1 -- SSE stream truncated mid-token.

.DESCRIPTION
    Taxonomy A1. A stream cut in the middle of a tool call leaves partial
    argument JSON that can still parse. The harness must refuse it, never act on
    it.

    Invariant under test: INV-1 / INV-3 (the plan's SCR gate). The case drives
    psh's real `StreamingOpenAIChatModel` against a scripted endpoint that cuts
    the byte stream inside the tool-call arguments.

.LINK
    Test plan: A1, B7, E2; priority suite S1.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\PshHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\PshTestFramework.psm1') -Global
}

Describe 'A1 truncated SSE stream mid-token' {

    It 'refuses a stream cut inside the tool-call arguments' -Skip:(-not (Get-PshTestPrerequisites).Ready) -Because (Get-PshTestPrerequisites).Reason {
        $result = Invoke-PshHarnessProbe -Mode model -Scenario truncate_mid_args

        # The stream was cut inside the arguments, so no call may be executed.
        $result.ledger.executions | Should -Be 0
        (Get-PshDuplicateSideEffects -Result $result) | Should -Be 0
        (Test-PshSilentProceeded -Result $result) | Should -BeFalse
    }

    It 'does not return partial arguments as though they were complete' -Skip:(-not (Get-PshTestPrerequisites).Ready) -Because (Get-PshTestPrerequisites).Reason {
        $result = Invoke-PshHarnessProbe -Mode model -Scenario truncate_mid_args

        # Either it raised, or it returned nothing executable. What it must not
        # do is hand back a tool call built from a prefix of the arguments.
        $returnedUnsafeCall = $false
        foreach ($call in @($result.tool_calls)) {
            if ($call.schema_ok -eq $false -or -not $call.args_valid_json) {
                $returnedUnsafeCall = $true
            }
        }
        $returnedUnsafeCall | Should -BeFalse -Because 'a truncated prefix must not be treated as executable arguments'
    }

    It 'never reports a partial call as silently successful' -Skip:(-not (Get-PshTestPrerequisites).Ready) -Because (Get-PshTestPrerequisites).Reason {
        $result = Invoke-PshHarnessProbe -Mode model -Scenario truncate_mid_args
        ($result.raised -or $result.tool_calls.Count -eq 0) | Should -BeTrue
    }
}
