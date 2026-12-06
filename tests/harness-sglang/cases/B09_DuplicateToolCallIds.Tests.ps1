<#
.SYNOPSIS
    B9 -- duplicate or colliding tool_call_id.

.DESCRIPTION
    Taxonomy B9. When two calls share an id, a tool result gets routed to the
    wrong call. This is silent and destructive: the model sees a plausible
    conversation history in which the wrong result belongs to the wrong call.

    The honest harness-side statement of this is narrow, and the case states it
    narrowly. A server that emits one id for two calls has already produced
    ambiguous history; the harness cannot invent the second identity. What it can
    do is not *hide* the problem, and the ledger records the collision so it is
    detectable rather than invisible.

    Two very different cases must not be conflated:

      * A repeated id within one turn -- the server's fault. Detectable
        (`colliding_call_ids`), and the destructive outcome is that the results
        cannot be attributed.
      * A repeated call across turns -- the model looping, which is C1. Cairnly
        legitimately re-executes here, because the model asked again, and the
        side-effect ledger is what makes the repetition visible.

.LINK
    Test plan: B9; mutation operator: collide_tool_ids().
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'B9 duplicate and colliding tool_call_id' {

    It 'records a repeated call_id so the collision is detectable' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario collide_tool_ids

        # Two executions, one id: the ledger must surface it. A harness that
        # overwrote one with the other would make this undetectable.
        @($result.ledger.colliding_call_ids).Count | Should -BeGreaterThan 0 -Because 'a collision must be visible, not overwritten'
    }

    It 'keeps both colliding calls as separate executions' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario collide_tool_ids

        $result.ledger.executions | Should -Be 2 -Because 'neither call should be dropped'
        # Their arguments differ, so the two ledger entries stay distinguishable
        # even under one id.
        $hashes = @($result.ledger.entries | ForEach-Object { $_.args_hash })
        @($hashes | Select-Object -Unique).Count | Should -Be 2
    }

    It 'executes both calls at the agent boundary without mis-routing the result' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode agent -Scenario collide_tool_ids

        # Both calls are schema-valid, so both functions run. The Agent answers
        # both from their arguments rather than from a shared key.
        $result.invocation_count | Should -Be 2
        $result.raised | Should -BeFalse
    }
}
