<#
.SYNOPSIS
    B7 -- finish_reason=length mid tool call.

.DESCRIPTION
    Taxonomy B7. The plan calls this the highest silent-corruption risk: the
    model is cut off by its token budget halfway through emitting a tool call,
    and a harness that only checks "did we get a tool call?" proceeds with a
    prefix of the arguments.

    The stream here carries a truncated argument object plus an explicit
    `finish_reason=length`, so the harness has all the information it needs to
    refuse. The case asserts it uses it.

.LINK
    Test plan: B7; priority suite S1; metrics: SCR (target 0), TCVR.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'B7 finish_reason=length mid tool call' {

    It 'never executes a call the model was still writing' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario finish_length_mid_call

        $result.ledger.executions | Should -Be 0 -Because 'a length-truncated call is incomplete by definition'
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }

    It 'does not accept a prefix of the arguments as complete' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario finish_length_mid_call

        $executable = @($result.ledger.entries).Count
        $executable | Should -Be 0
        $result.ledger.refusals | Should -BeGreaterThan 0 -Because 'the refusal must be recorded, not silently dropped'
    }

    It 'refuses rather than repairs at the agent boundary' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode agent -Scenario finish_length_mid_call

        $result.invocation_count | Should -Be 0
    }
}
