<#
.SYNOPSIS
    C2 -- premature stop without producing a final answer.

.DESCRIPTION
    Taxonomy C2. The model ends its turn with no tool call and no text. A
    harness that treats "no tool call" as "task complete" reports success for an
    empty answer, which is the failure mode this case pins.

    The probe reports whether a run returned, what it contained, and how many
    turns it took; the assertions are about the harness not manufacturing a
    successful result out of nothing.

.LINK
    Test plan: C2.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\PshHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\PshTestFramework.psm1') -Global
}

Describe 'C2 premature stop' {

    It 'reports an empty completion without inventing content' -Skip:(-not (Get-PshTestPrerequisites).Ready) -Because (Get-PshTestPrerequisites).Reason {
        $result = Invoke-PshHarnessProbe -Mode model -Scenario premature_stop

        (Get-PshToolCallCount -Result $result) | Should -Be 0
        $result.text | Should -BeNullOrEmpty
    }

    It 'does not execute anything for an empty turn' -Skip:(-not (Get-PshTestPrerequisites).Ready) -Because (Get-PshTestPrerequisites).Reason {
        $result = Invoke-PshHarnessProbe -Mode model -Scenario premature_stop

        $result.ledger.executions | Should -Be 0
    }

    It 'stops rather than looping when an agent turn yields nothing' -Skip:(-not (Get-PshTestPrerequisites).Ready) -Because (Get-PshTestPrerequisites).Reason {
        $result = Invoke-PshHarnessProbe -Mode agent -Scenario agent_premature_stop

        # The Agent cannot produce an output_type=str from an empty message; it
        # raises rather than looping forever. Either way, no tool ran.
        $result.invocation_count | Should -Be 0
        $result.request_count | Should -BeLessThan 10 -Because 'an unproductive turn must not spin'
    }
}
