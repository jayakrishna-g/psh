<#
.SYNOPSIS
    A6 -- 429 and non-retryable rate limiting.

.DESCRIPTION
    Taxonomy A6. A queue-full 429 under batching pressure invites a naive retry
    storm, but some 429s cannot be cleared by waiting at all: the gateway answers
    429 for a spent budget and stamps a classified error type on the response so
    the transport can tell the two apart without reading the body.

    This case pins that distinction, which is the difference between bounded
    retry and a thundering herd.

.LINK
    Test plan: A6, E7; priority suite S7; metric: Retry Amplification.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'A6 rate limiting and retry storms' {

    It 'retries a plain 429 with bounded attempts' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario retry_429_then_ok

        $result.returned | Should -BeTrue
        $result.attempts | Should -Be 3
        $result.attempts | Should -BeLessOrEqual $result.max_attempts -Because 'retry amplification must stay bounded'
    }

    It 'does not retry a 429 that carries a non-retryable error type' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario non_retryable_error_type_header

        $result.attempts | Should -Be 1 -Because 'a spent budget answers 429 forever, so retrying is pure amplification'
        @($result.retry_events).Count | Should -Be 0
    }

    It 'never exceeds the configured attempt budget' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario retry_exhausted

        $result.attempts | Should -Be $result.max_attempts
        $result.max_attempts | Should -Be 5
    }
}
