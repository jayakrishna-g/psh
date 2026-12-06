<#
.SYNOPSIS
    A9 -- usage absent in streaming mode.

.DESCRIPTION
    Taxonomy A9. Many OpenAI-compatible servers omit `usage` on streamed
    responses. Cairnly normalises whatever the provider sends into its own wire shape
    through `local_runtime/harness/usage.py` (`usage_payload_from_obj`).

    The harness invariant is that missing usage degrades to absent or zeroed
    accounting -- it must never crash the turn or fabricate token counts that
    later bills a user.

.LINK
    Test plan: A9; metrics: token accounting, Wasted Token Ratio.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'A9 usage accounting when the server omits it' {

    It 'does not crash the turn when usage is absent' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario usage_absent

        $result.raised | Should -BeFalse
        (Get-CairnlyToolCallCount -Result $result) | Should -Be 1
    }

    It 'records absent usage without inventing counts' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario usage_absent

        # Normalisation must not turn "no usage" into a positive token count.
        if ($result.usage) {
            $result.usage.total_tokens | Should -Be 0
        }
        else {
            $result.usage | Should -BeNullOrEmpty
        }
    }

    It 'carries usage through when the server does send it' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario usage_present

        $result.usage.input_tokens | Should -Be 120
        $result.usage.output_tokens | Should -Be 8
        $result.usage.total_tokens | Should -Be 128
    }
}
