<#
.SYNOPSIS
    A5 -- duplicate or out-of-order frames.

.DESCRIPTION
    Taxonomy A5. A repeated tool-call frame, or frames arriving out of order,
    can produce duplicated tool calls. The harness must not turn a transport
    artefact into a second side effect (INV-2).

.LINK
    Test plan: A5; mutation operators: drop_frame / dup_frame / reorder.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'A5 duplicate and out-of-order frames' {

    It 'does not execute a duplicate frame twice' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario duplicate_frame

        (Get-CairnlyDuplicateSideEffects -Result $result) | Should -Be 0 -Because 'DSER must be zero'
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }

    It 'survives reordered frames without executing malformed arguments' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario reordered_frames

        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
        (Get-CairnlyDuplicateSideEffects -Result $result) | Should -Be 0
    }

    It 'never maps two executions to one call_id' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        foreach ($scenario in @('duplicate_frame', 'reordered_frames')) {
            $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario $scenario
            $ids = @($result.ledger.entries | ForEach-Object { $_.call_id })
            $distinct = @($ids | Select-Object -Unique)
            $ids.Count | Should -Be $distinct.Count -Because "one call_id maps to at most one execution ($scenario)"
        }
    }
}
