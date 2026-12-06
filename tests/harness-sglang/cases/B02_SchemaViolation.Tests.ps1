<#
.SYNOPSIS
    B2 -- valid JSON that violates the schema.

.DESCRIPTION
    Taxonomy B2. The arguments parse but do not conform: wrong types, missing
    required fields, extra fields. This is the case that isolates schema
    conformance from parse failure, and the one where "the model is bad at tools"
    is most often the real complaint.

    Invariant INV-1: every executed tool call has valid, schema-conforming
    arguments. The agent-mode assertions are the strongest form of this, because
    the harness validates against the schema it generated from the real tool.

.LINK
    Test plan: B2; metrics: Schema Conformance Rate, TCVR; mutation operator:
    violate_schema(type | required | extra).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'B2 valid JSON that violates the schema' {

    It 'never executes arguments missing a required field' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario schema_missing_required

        $result.ledger.executions | Should -Be 0
        $result.ledger.refusals | Should -BeGreaterThan 0
    }

    It 'never executes arguments with a wrong type' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario schema_wrong_type

        $result.ledger.executions | Should -Be 0
    }

    It 'never executes arguments with an unexpected extra field' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario schema_extra_field

        $result.ledger.executions | Should -Be 0
    }

    It 'refuses non-conforming arguments at the agent boundary' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        foreach ($scenario in @('schema_missing_required', 'schema_wrong_type', 'schema_extra_field')) {
            $result = Invoke-CairnlyHarnessProbe -Mode agent -Scenario $scenario
            $result.invocation_count | Should -Be 0 -Because "the tool must not be invoked ($scenario)"
        }
    }

    It 'records no silent corruption for any schema violation' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        foreach ($scenario in @('schema_missing_required', 'schema_wrong_type', 'schema_extra_field')) {
            $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario $scenario
            (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse -Because "SCR must be zero ($scenario)"
        }
    }
}
