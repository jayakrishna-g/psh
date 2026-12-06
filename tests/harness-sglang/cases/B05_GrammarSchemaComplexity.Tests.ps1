<#
.SYNOPSIS
    B5 -- grammar backend stress: deep $ref, anyOf, long schemas.

.DESCRIPTION
    Taxonomy B5. Constrained decoding has to compile the tool schema into a
    grammar. Deep `$ref`, `anyOf` and recursive definitions are where grammar
    backends fail to compile -- or compile into something that no longer matches
    the schema.

    This case checks the harness side of that: the schema it sends is the schema
    it will validate against, including recursion and unions.

.LINK
    Test plan: B5; priority suite S5.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'B5 grammar and schema complexity' {

    It 'transmits a recursive schema without flattening it away' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario clean -SchemaLevel recursive

        $result.captured_schema.'$defs'.node | Should -Not -BeNullOrEmpty -Because 'a recursive schema must reach the endpoint as a recursive schema'
        $result.captured_schema.properties.root.'$ref' | Should -Be '#/$defs/node'
    }

    It 'transmits a nested schema with its unions intact' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario clean -SchemaLevel nested

        $result.captured_schema.properties.options.properties.retry.required | Should -Contain 'attempts'
    }

    It 'executes a fully conforming deep call' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario schema_complex -SchemaLevel nested

        $result.ledger.executions | Should -Be 1 -Because 'a conforming deep call must still execute'
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }

    It 'refuses a deep call that violates an enum' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario schema_complex_broken -SchemaLevel nested

        $result.ledger.executions | Should -Be 0 -Because '"sideways" is not in the mode enum'
    }
}
