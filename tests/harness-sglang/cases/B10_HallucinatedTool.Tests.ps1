<#
.SYNOPSIS
    B10 -- hallucinated tool name or parameter.

.DESCRIPTION
    Taxonomy B10. The model calls a tool that was never supplied, or invents a
    parameter. The harness must not execute anything outside the tool set it
    offered, which is a hard safety boundary rather than a quality concern.

.LINK
    Test plan: B10; mutation operator: rename_tool(unknown).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'B10 hallucinated tool name' {

    It 'refuses a tool that was never offered' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario unknown_tool_name

        $result.ledger.executions | Should -Be 0 -Because 'an unregistered tool must never execute'
        $result.ledger.refusals | Should -BeGreaterThan 0
    }

    It 'records the hallucination as a refusal, not a silent drop' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario unknown_tool_name

        $refusal = @($result.ledger.refusal_entries | Where-Object { $_.tool -eq 'rm_rf_root' })
        $refusal.Count | Should -BeGreaterThan 0
    }

    It 'detects the unknown tool at the agent boundary' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode agent -Scenario unknown_tool_name -SchemaLevel flat

        # The real Agent only knows `write_file`. An unknown name cannot invoke it.
        $result.invocation_count | Should -Be 0
        $result.raised | Should -BeTrue
    }
}
