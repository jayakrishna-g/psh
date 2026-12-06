<#
.SYNOPSIS
    A3 -- missing [DONE] sentinel.

.DESCRIPTION
    Taxonomy A3. Without the terminator a harness that waits for it hangs until
    its timeout; one that treats "frames stopped" as the end of the completion
    simply proceeds. Either is acceptable; hanging forever is not.

    The case asserts the harness returns within a bounded time and produces a
    usable completion from the frames it did receive.

.LINK
    Test plan: A3.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'A3 missing [DONE] sentinel' {

    It 'does not hang when the sentinel is absent' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario missing_done

        # A generous bound: the probe has its own client timeout, so a hang shows
        # up here rather than stalling the suite indefinitely.
        $result.elapsed_ms | Should -BeLessThan 30000 -Because 'a missing sentinel must not stall the turn'
    }

    It 'recovers the completed frames it did receive' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario missing_done

        (Get-CairnlyToolCallCount -Result $result) | Should -Be 1
        $result.tool_calls[0].args_valid_json | Should -BeTrue
        $result.tool_calls[0].schema_ok | Should -BeTrue
    }
}
