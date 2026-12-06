<#
.SYNOPSIS
    C1 -- identical tool call repeated with no state progress.

.DESCRIPTION
    Taxonomy C1. The model calls the same tool with the same arguments turn
    after turn. The harness cannot make the model smarter, but it must make the
    repetition *visible* rather than completing silently into a wall.

    The side-effect ledger is the instrument: identical args_hash under new
    call_ids is the plan's Loop Rate signal.

    Note on the interaction with E1/DSER: a repeated call *across turns* is a
    loop and is expected to execute again -- the model asked again. DSER is about
    one *logical* call replaying within a turn (a retry duplicate), which the
    ledger distinguishes by turn. This case asserts the loop signal, not a
    duplicate-side-effect violation.

.LINK
    Test plan: C1; metrics: Loop Rate, Progress Density.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'C1 repeated tool call with no progress' {

    It 'makes the no-progress loop observable in the ledger' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario loop_identical_calls

        $result.ledger.executions | Should -BeGreaterThan 1
        @($result.ledger.duplicate_args_hashes).Count | Should -BeGreaterThan 0 -Because 'a repeated args_hash is the loop signal the plan calls Loop Rate'
    }

    It 'keeps a distinct identity for each repeated call' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario loop_identical_calls

        # New ids each turn: the repetition is a fresh request, not a replay of
        # one call (which would be the DSER violation E1 covers).
        @($result.ledger.colliding_call_ids).Count | Should -Be 0
    }

    It 'gives every emitted call exactly one result' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario loop_identical_calls

        # INV-4: a harness that drops results under a loop leaves the model with
        # an incoherent history and makes the loop worse.
        $result.ledger.executions | Should -Be (Get-CairnlyToolCallCount -Result $result)
    }
}
