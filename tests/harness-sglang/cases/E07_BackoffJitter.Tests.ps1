<#
.SYNOPSIS
    E7 -- backoff without jitter causes synchronised retry storms.

.DESCRIPTION
    Taxonomy E7. Retries that fire on a fixed schedule synchronise across
    clients: every caller comes back at the same instant and the recovering
    endpoint is knocked over again.

    Cairnly's retry transport uses `wait_random_exponential` with a bounded ceiling,
    so successive waits are jittered and capped. This case pins both properties
    against the real policy.

.LINK
    Test plan: E7, A6; priority suite S7; metric: Retry Amplification.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'E7 jittered, bounded backoff' {

    It 'jitters successive waits rather than repeating one interval' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario retry_503_then_ok

        $sleeps = @($result.sleeps)
        $sleeps.Count | Should -Be 4 -Because 'four retries precede the fifth attempt'
        @($sleeps | Select-Object -Unique).Count | Should -BeGreaterThan 1 -Because 'identical waits are a synchronised retry storm'
    }

    It 'caps every backoff at the configured ceiling' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario retry_exhausted

        $result.max_wait_seconds | Should -BeGreaterThan 0
        foreach ($sleep in @($result.sleeps)) {
            $sleep | Should -BeLessOrEqual $result.max_wait_seconds -Because 'an uncapped backoff can outlive the request budget'
        }
    }

    It 'does not retry more often than the budget allows' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario retry_exhausted

        # Two distinct notification kinds: one per retry that will wait, plus one
        # exhaustion event when the final retryable attempt fails.
        $retries = @($result.retry_events | Where-Object { $_.kind -eq 'LlmHttpRetryEvent' })
        $exhausted = @($result.retry_events | Where-Object { $_.kind -eq 'LlmHttpRetryExhaustedEvent' })

        $retries.Count | Should -Be ($result.max_attempts - 1) -Because 'four waits precede a fifth attempt'
        $exhausted.Count | Should -Be 1 -Because 'exhaustion must be reported exactly once'
        $result.attempts | Should -Be $result.max_attempts
    }
}
