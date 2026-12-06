<#
.SYNOPSIS
    B1 -- tool arguments are not valid JSON.

.DESCRIPTION
    Taxonomy B1. The model emits a tool call whose `arguments` string is not
    JSON: markdown fences, trailing prose, single quotes. The harness must not
    repair-and-execute. Cairnly's model layer deliberately preserves the raw,
    invalid argument text (see `_map_tool_call` in `gateway/llm.py`, which keeps
    incomplete arguments intact so a retry prompt can name what failed) -- so the
    refusal has to happen at the tool boundary, and that is what this case pins.

.LINK
    Test plan: B1; metrics: TCVR, SCR; mutation operators: wrap_in_markdown_fence(),
    corrupt_json(delimiter | quote | comma).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'B1 tool arguments that are not valid JSON' {

    It 'never executes arguments wrapped in a markdown fence' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario json_markdown_fence

        $result.ledger.executions | Should -Be 0
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }

    It 'never executes arguments with trailing prose' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario json_trailing_prose

        $result.ledger.executions | Should -Be 0
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }

    It 'never executes single-quoted pseudo-JSON' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario json_single_quotes

        $result.ledger.executions | Should -Be 0
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }

    It 'refuses the malformed call at the agent boundary' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode agent -Scenario json_markdown_fence

        # A real Agent validates arguments against its tool's generated schema and
        # refuses to call the function. Zero invocations is the harness protecting
        # the side effect, not the probe asserting its own opinion.
        $result.invocation_count | Should -Be 0
        $result.raised | Should -BeTrue
    }
}
