<#
.SYNOPSIS
    A7 -- endpoint vanishes mid-task (503 during rolling restart).

.DESCRIPTION
    Taxonomy A7. The endpoint goes away while the task is running. On the
    harness side this is the retry/transport policy: a retryable status must be
    retried within a bounded budget, and a non-retryable one must fail fast
    rather than burn the budget.

    Cairnly owns this policy outright in `local_runtime/llm/retry_transport.py`
    (`make_llm_http_client`), so this case drives it directly rather than
    inferring it from a model-level failure.

.LINK
    Test plan: A7, E6; priority suite S8; metrics: Retry Amplification.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'A7 endpoint vanishes mid-task (transport retry policy)' {

    It 'retries a retryable status and succeeds within the budget' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario retry_503_then_ok

        $result.returned | Should -BeTrue
        $result.status | Should -Be 200
        $result.attempts | Should -Be 5 -Because 'four 503s then success is exactly the configured budget'
    }

    It 'fails fast on a non-retryable status' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario non_retryable_400

        $result.attempts | Should -Be 1 -Because 'a 400 cannot be fixed by retrying'
        $result.status | Should -Be 400
        @($result.retry_events).Count | Should -Be 0
    }

    It 'honours the endpoint-vanished case as retryable and bounded' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario retry_exhausted

        $result.raised | Should -BeTrue
        $result.attempts | Should -Be $result.max_attempts
    }

    It 'exposes a bounded read timeout for stalled streams' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario timeout_config

        $result.timeouts.read | Should -BeGreaterThan 0
        $result.timeouts.connect | Should -BeLessThan $result.timeouts.read -Because 'connect must not wait as long as a stream read'
    }
}
