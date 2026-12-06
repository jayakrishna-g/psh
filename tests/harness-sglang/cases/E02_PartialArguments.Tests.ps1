<#
.SYNOPSIS
    E2 -- harness acts on truncated or partial tool arguments.

.DESCRIPTION
    Taxonomy E2, rated Critical. This is the same defect class as A1 and B7
    viewed from the harness side: not "did the stream break" but "did the
    harness execute a prefix".

    The sweep gives the strongest form of the answer, because it tries every
    truncation point rather than the ones a human thought of.

.LINK
    Test plan: E2, A1, B7; priority suite S1; metric SCR (target 0).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'E2 acting on partial tool arguments' {

    It 'never executes a prefix of the arguments at any truncation point' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyTruncationSweep -Windows (Get-CairnlySweepWindows)

        $result.counts.partial_args_executed | Should -Be 0
        @($result.corruption_offsets).Count | Should -Be 0
    }

    It 'refuses partial arguments at the agent boundary too' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode agent -Scenario truncate_mid_args

        $result.invocation_count | Should -Be 0 -Because 'the tool must not be called with partial arguments'
    }

    It 'never executes a call the model was still writing' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario finish_length_mid_call

        $result.ledger.executions | Should -Be 0
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }
}
