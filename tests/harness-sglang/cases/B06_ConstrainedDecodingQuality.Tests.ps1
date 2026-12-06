<#
.SYNOPSIS
    B6 -- constrained decoding degrades quality (syntactically valid nonsense).

.DESCRIPTION
    Taxonomy B6. A grammar backend can make output syntactically valid while
    semantically useless. The harness cannot fix bad content, but it must not
    amplify it: nonsense arguments must travel through the same validation gate
    as any other call, and must never be silently treated as success.

    This case is deliberately about what the harness can control. Judging the
    content itself is out of scope for a harness suite (the plan puts model
    quality out of scope in section 1.1).

.LINK
    Test plan: B6; priority suite S5.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'B6 constrained decoding quality' {

    It 'applies the same validation gate to deeply nested output' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario schema_complex -SchemaLevel nested

        # Everything that executed must have been schema-checked first.
        foreach ($entry in @($result.ledger.entries)) {
            $matching = @($result.tool_calls | Where-Object { $_.call_id -eq $entry.call_id })
            foreach ($call in $matching) {
                $call.schema_ok | Should -BeTrue -Because 'an executed call must have passed the schema gate'
            }
        }
    }

    It 'does not report success for output it refused' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario schema_complex_broken -SchemaLevel nested

        $result.ledger.refusals | Should -BeGreaterThan 0
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }
}
