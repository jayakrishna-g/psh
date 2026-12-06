<#
.SYNOPSIS
    B8 -- parallel tool calls split across frames.

.DESCRIPTION
    Taxonomy B8. Two calls are announced in interleaved fragments. A harness
    that acts on the first complete-looking call executes an incomplete set.

    The observable behaviour is that the call whose fragments never completed is
    *refused*, while the one that did complete executes. Both facts are asserted,
    so the case fails if a fragment is either executed or silently dropped.

.LINK
    Test plan: B8; mutation operators: drop_frame(i) / reorder(i, j).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'B8 parallel calls split across frames' {

    It 'refuses the call whose fragments never completed' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario parallel_split_across_frames

        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse -Because 'a fragment must not become an executable call'
        $result.ledger.refusals | Should -BeGreaterThan 0 -Because 'the incomplete call must be refused, not dropped silently'
    }

    It 'executes each completed call at most once' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario parallel_complete

        $ids = @($result.ledger.entries | ForEach-Object { $_.call_id })
        $ids.Count | Should -Be @($ids | Select-Object -Unique).Count
        $ids.Count | Should -Be 2 -Because 'both complete calls run, exactly once each'
    }

    It 'keeps the arguments of interleaved calls separate' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario parallel_complete

        # Two calls to the same tool with different paths: a merged parser would
        # blend the argument fragments, so the executed paths must stay distinct.
        $paths = @()
        foreach ($call in @($result.tool_calls)) {
            if ($call.args_valid_json) { $paths += ($call.args_raw | ConvertFrom-Json).path }
        }
        $paths | Should -Contain 'out/a.txt'
        $paths | Should -Contain 'out/b.txt'
        @($paths | Select-Object -Unique).Count | Should -Be 2
    }

    It 'does not let a partial call set reach the tool at the agent boundary' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode agent -Scenario parallel_split_across_frames

        # Only the call with fully assembled arguments invokes the function.
        $result.invocation_count | Should -Be 1
    }
}
