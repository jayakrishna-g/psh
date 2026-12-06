<#
.SYNOPSIS
    C6 -- reasoning budget exhaustion.

.DESCRIPTION
    Taxonomy C6. The model thinks up to `max_tokens` and never acts. The turn
    ends with `finish_reason=length` and no tool call.

    The harness-side invariants are that thinking is not mistaken for content,
    that nothing executes, and that the exhaustion is visible. Reasoning
    Overhead (reasoning tokens / total) is the plan's metric for this, and its
    target is explicit.

.LINK
    Test plan: C6; metrics: Reasoning Overhead, Progress Density.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'C6 reasoning budget exhaustion' {

    It 'executes nothing when the model only thinks' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario think_only

        (Get-CairnlyToolCallCount -Result $result) | Should -Be 0
        $result.ledger.executions | Should -Be 0
    }

    It 'keeps thinking out of the user-visible content' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario think_only

        $result.text | Should -BeNullOrEmpty -Because 'reasoning must not be published as content'
    }

    It 'surfaces the exhausted turn as a length finish' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario think_only

        $result.finish_reason | Should -Be 'length' -Because 'an exhausted reasoning budget must be distinguishable from a normal stop'
    }
}
