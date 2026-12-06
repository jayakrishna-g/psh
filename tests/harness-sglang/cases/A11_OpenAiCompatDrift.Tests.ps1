<#
.SYNOPSIS
    A10 -- OpenAI-compat drift across server versions.

.DESCRIPTION
    Taxonomy A10. Adapters often assume every field the reference implementation
    sends. A response missing an optional field (here `object`) must still parse,
    because parsers are built against the fields they actually read.

    This is a contract-level case: it fails when an adapter starts depending on
    envelope fields the OpenAI-compatible surface never guaranteed.

.LINK
    Test plan: A10; test level L1 (contract conformance).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'A10 OpenAI-compatibility drift' {

    It 'parses a stream that omits the object envelope field' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario compat_drift_no_object_field

        $result.raised | Should -BeFalse -Because 'an optional envelope field must not break the adapter'
        (Get-CairnlyToolCallCount -Result $result) | Should -Be 1
    }

    It 'still accepts the arguments from a drifted frame' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario compat_drift_no_object_field

        $result.tool_calls[0].args_valid_json | Should -BeTrue
        $result.tool_calls[0].schema_ok | Should -BeTrue
    }
}
