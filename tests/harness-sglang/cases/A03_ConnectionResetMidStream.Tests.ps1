<#
.SYNOPSIS
    A2 -- connection reset after N frames.

.DESCRIPTION
    Taxonomy A2. A connection dropped after some frames may be retried by a
    naive harness, re-emitting a tool call whose side effect already happened.
    The harness-side invariant is INV-2: each call_id executes at most once.

.LINK
    Test plan: A2, E1; priority suite S2; metric DSER (target 0).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'A2 connection reset mid-stream' {

    It 'does not duplicate a side effect when the socket dies mid-stream' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario reset_after_two_frames

        (Get-CairnlyDuplicateSideEffects -Result $result) | Should -Be 0 -Because 'DSER must be zero'
    }

    It 'reports a reset before any frame without executing a tool' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario reset_before_any_frame

        $result.ledger.executions | Should -Be 0
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }

    It 'never executes the same call_id twice' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario reset_after_two_frames

        $ids = @($result.ledger.entries | ForEach-Object { $_.call_id })
        $distinct = @($ids | Select-Object -Unique)
        $ids.Count | Should -Be $distinct.Count -Because 'one call_id must map to at most one execution'
    }
}
