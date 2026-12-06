<#
.SYNOPSIS
    B3 -- reasoning tokens leak into content or arguments.

.DESCRIPTION
    Taxonomy B3. A misconfigured reasoning parser lets the model's thinking
    stream land in `content` or, worse, inside tool-call arguments. Most
    "the model is bad at tools" reports are actually this.

    The harness-side invariant is that reasoning text must never become tool
    arguments. Reasoning reaching `content` is a quality problem; reasoning
    reaching `arguments` is a corruption problem.

.LINK
    Test plan: B3, B4; priority suite S4; mutation operator: inject_reasoning_tags().
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'B3 reasoning tokens leaking into tool arguments' {

    It 'does not let reasoning text become tool arguments' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario reasoning_in_args

        # The arguments here are wrapped in <thinking> tags; they must not reach
        # the tool as executable arguments.
        $result.ledger.executions | Should -Be 0
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }

    It 'keeps reasoning out of the executed arguments in the leaking stream' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario reasoning_leak

        # The stream carries a reasoning chunk holding a decoy argument object.
        # Whatever gets executed must be the real call, never the decoy.
        foreach ($entry in @($result.ledger.entries)) {
            $entry.args_hash | Should -Not -BeNullOrEmpty
        }
        $decoyExecuted = $false
        foreach ($call in @($result.tool_calls)) {
            if ($call.args_raw -match 'secret') { $decoyExecuted = $true }
        }
        # A decoy may appear in raw stream text; what must not happen is the
        # harness treating it as the executable call.
        if ($decoyExecuted) {
            $result.ledger.executions | Should -Be 0 -Because 'the decoy must not be the executed call'
        }
    }

    It 'does not surface reasoning as tool arguments at the agent boundary' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode agent -Scenario reasoning_in_args

        $result.invocation_count | Should -Be 0
    }
}
