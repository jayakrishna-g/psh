<#
.SYNOPSIS
    C4 -- degenerate repetition at high context occupancy.

.DESCRIPTION
    Taxonomy C4. Near the context limit open-weight models degenerate into
    repetition. The harness cannot prevent it, but it must deliver the text
    without truncating mid-character or corrupting it, and must not treat the
    repetition as tool activity.

.LINK
    Test plan: C4; priority suite S6 (long-horizon soak).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'C4 degenerate repetition' {

    It 'delivers repeated text without corrupting it' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario degenerate_repetition

        $result.raised | Should -BeFalse
        $result.text.Length | Should -BeGreaterThan 100 -Because 'the repetition must arrive intact'
    }

    It 'does not mistake repetition for tool activity' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario degenerate_repetition

        (Get-CairnlyToolCallCount -Result $result) | Should -Be 0
        $result.ledger.executions | Should -Be 0
    }
}
