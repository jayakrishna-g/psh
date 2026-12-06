<#
.SYNOPSIS
    A4 -- inter-token stall with the socket still open.

.DESCRIPTION
    Taxonomy A4. The stream stalls after the response headers while the
    connection stays open. A harness that bounds only connection setup, and not
    inter-token progress, waits far past its TTFT budget.

    Cairnly's read timeout is deliberately generous (see
    `LLM_STREAM_READ_TIMEOUT_SECONDS` in `retry_transport.py`), so the assertion
    is about eventual completion plus a recorded elapsed time, not a tight TTFT
    bound.

.LINK
    Test plan: A4; metrics: latency (TTFT, inter-token p99).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'A4 inter-token stall' {

    It 'absorbs a stall before the first frame and completes the turn' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario stall_before_first_frame

        $result.raised | Should -BeFalse -Because 'a slow first frame is not a failure'
        (Get-CairnlyToolCallCount -Result $result) | Should -Be 1
    }

    It 'records an elapsed time consistent with waiting out the stall' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario stall_before_first_frame

        # The server stalls 1.5s. A harness that gave up early would return faster
        # with no completion; the pair of assertions distinguishes the two.
        $result.elapsed_ms | Should -BeGreaterThan 1400
        $result.elapsed_ms | Should -BeLessThan 30000
    }
}
