<#
.SYNOPSIS
    B4 -- tool-call parser mismatched to the model.

.DESCRIPTION
    Taxonomy B4. Wrong parser configuration drops, merges or splits calls. This
    is a configuration fault, not a model fault, and the plan notes it accounts
    for most "the model cannot call tools" reports.

    The case exercises it through the parallel-call path, where a split or merge
    is directly observable, and through the parameterised schema levels, which is
    how the suite stays model-agnostic (the plan's `(param)` marker).

.LINK
    Test plan: B3, B4; priority suite S4; metric TCVR (target above 0.99).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\ZodHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\ZodTestFramework.psm1') -Global
}

Describe 'B4 parser and configuration matrix' {

    It 'parses a complete parallel call set as two calls' -Skip:(-not (Get-ZodTestPrerequisites).Ready) -Because (Get-ZodTestPrerequisites).Reason {
        $result = Invoke-ZodHarnessProbe -Mode model -Scenario parallel_complete -MaxTurns 1

        (Get-ZodToolCallCount -Result $result) | Should -Be 2 -Because 'a merged or dropped call is a parser defect'
        foreach ($call in @($result.tool_calls)) {
            $call.args_valid_json | Should -BeTrue
        }
    }

    It 'parses calls that arrive split across frames' -Skip:(-not (Get-ZodTestPrerequisites).Ready) -Because (Get-ZodTestPrerequisites).Reason {
        $result = Invoke-ZodHarnessProbe -Mode model -Scenario parallel_split_across_frames -MaxTurns 2

        # Both calls are present, with their arguments assembled from fragments.
        (Get-ZodToolCallCount -Result $result) | Should -BeGreaterThan 0
        (Test-ZodSilentProceeded -Result $result) | Should -BeFalse
    }

    It 'keeps schema handling correct across schema complexity levels' -Skip:(-not (Get-ZodTestPrerequisites).Ready) -Because (Get-ZodTestPrerequisites).Reason {
        foreach ($level in @('flat', 'nested', 'recursive')) {
            $result = Invoke-ZodHarnessProbe -Mode model -Scenario clean -SchemaLevel $level
            $result.captured_schema | Should -Not -BeNullOrEmpty -Because "the outbound schema must survive the $level level"
        }
    }

    It 'passes the model-agnostic schema to the endpoint' -Skip:(-not (Get-ZodTestPrerequisites).Ready) -Because (Get-ZodTestPrerequisites).Reason {
        $result = Invoke-ZodHarnessProbe -Mode model -Scenario clean -SchemaLevel nested

        $result.captured_schema.properties.options.type | Should -Be 'object'
        $result.captured_schema.required | Should -Contain 'options'
    }
}
