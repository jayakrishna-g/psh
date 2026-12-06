<#
.SYNOPSIS
    E4b -- cancellation propagation.

.DESCRIPTION
    Taxonomy E4. When a user cancels, the upstream request must actually stop. A
    harness that abandons the task but leaves the socket streaming leaks an
    SGLang slot, which under continuous batching degrades every other tenant.

    Invariant INV-6: cancellation aborts the upstream request within a bound. The
    observable harness-side property is that a cancelled turn returns promptly
    instead of waiting out the provider.

.LINK
    Test plan: E4; priority suite S13; invariant INV-6.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'E4b cancellation propagation' {

    It 'aborts rather than waiting out a stalled provider' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode cancel -Scenario cancel_in_flight `
            -StallSeconds 8 -CancelAfterSeconds 1

        $result.cancelled | Should -BeTrue -Because 'the in-flight request must be abandoned'
        $result.elapsed_ms | Should -BeLessThan 5000 -Because 'cancellation must not wait out the 8s stall'
    }

    It 'executes no tool for a cancelled turn' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode cancel -Scenario cancel_in_flight `
            -StallSeconds 8 -CancelAfterSeconds 1

        $result.executions | Should -Be 0 -Because 'a cancelled turn has no side effects'
    }
}
