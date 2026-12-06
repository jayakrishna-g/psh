<#
.SYNOPSIS
    E4 -- endpoint vanishes and the shared pool must reconnect.

.DESCRIPTION
    Taxonomy E4 (with A7). The single process-wide egress transport
    (`local_runtime/network/http.py`) is where every runtime request's sockets
    live. When an endpoint vanishes, the pool must be abandoned rather than
    reused, or every subsequent request fails against a dead socket.

    The transport's own policy is the thing under test: a run of connect-class
    failures with no success in between retires the pool and builds a new one.

.LINK
    Test plan: E4, A7; priority suite S8.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'E4 egress pool reconnect' {

    It 'retires the pool after a run of connect failures' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode egress -Scenario connect_failures_trigger_reset

        $result.pools_built | Should -BeGreaterThan 1 -Because 'a dead pool must be replaced, not reused'
        $result.generations | Should -Be $result.pools_built
    }

    It 'resets only after the configured failure threshold' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode egress -Scenario connect_failures_trigger_reset

        # The first pool takes exactly `threshold` attempts before it is retired;
        # resetting on a single failure would be too twitchy to be useful.
        $result.pool_attempt_counts[0] | Should -Be $result.threshold
    }

    It 'surfaces the failure reason rather than hanging' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode egress -Scenario connect_failures_trigger_reset

        $result.failures | Should -BeGreaterThan 0
        foreach ($outcome in @($result.outcomes)) {
            $outcome | Should -Match '^(fail|ok):'
        }
    }
}
