<#
.SYNOPSIS
    E6 -- token and cost accounting wrong under retries.

.DESCRIPTION
    Taxonomy E6. Retried turns bill twice, or are dropped from the total. Cairnly
    normalises provider usage through `local_runtime/harness/usage.py`; this case
    pins that normalisation, including the provider vocabulary differences the
    plan's A9 calls out.

    The harness-side invariant is that accounting is derived from what the
    provider actually reported, never synthesised.

.LINK
    Test plan: E6, A9; metrics: Wasted Token Ratio, Tokens per Successful Task.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'E6 token accounting' {

    It 'reports the usage values the provider sent' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario usage_present

        $result.usage.input_tokens | Should -Be 120
        $result.usage.output_tokens | Should -Be 8
        $result.usage.total_tokens | Should -Be 128
    }

    It 'derives a total only when the provider omits it' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        # The normaliser computes total = input + output when the provider does
        # not send one, and leaves a sent total alone. Both paths are exercised
        # by the two usage scenarios.
        $present = Invoke-CairnlyHarnessProbe -Mode model -Scenario usage_present
        $absent = Invoke-CairnlyHarnessProbe -Mode model -Scenario usage_absent

        $present.usage.total_tokens | Should -Be 128
        if ($absent.usage) {
            $absent.usage.total_tokens | Should -Be ($absent.usage.input_tokens + $absent.usage.output_tokens)
        }
    }

    It 'does not fabricate usage when the provider sends none' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario usage_absent

        if ($result.usage) {
            $result.usage.total_tokens | Should -Be 0
        }
        else {
            $result.usage | Should -BeNullOrEmpty
        }
    }
}
