<#
.SYNOPSIS
    E1 -- retry re-executes a non-idempotent tool.

.DESCRIPTION
    Taxonomy E1, the plan's most damaging failure and the reason the side-effect
    ledger is not optional. A connection drops after a tool call is emitted; a
    retry re-emits it; a `write_file` runs twice.

    The ledger records `(call_id, args_hash)` for every execution. Within a
    single turn, two executions under one call_id means the harness replayed a
    logical call -- the DSER violation, and a hard gate.

    Across turns the same id may legitimately reappear: the scripted server here
    emits the same frames for every request, so turn 2 re-emits `call_1`. That is
    the scripted model asking again, not the transport replaying, and the case
    distinguishes the two by turn.

.LINK
    Test plan: E1, A2; priority suite S2; metric DSER (target 0).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'E1 retry idempotency' {

    It 'shows exactly one execution for a reset after the call was emitted' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario reset_after_two_frames

        # One turn, one emitted call, one side effect. A transport-level replay
        # would show two.
        $result.turns | Should -Be 1
        $result.ledger.executions | Should -Be 1 -Because 'the side effect happens once'
    }

    It 'never replays one logical call within a turn' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario reset_after_two_frames

        @($result.ledger.colliding_call_ids).Count | Should -Be 0 -Because 'a repeated id inside one turn is a DSER violation'
        @($result.ledger.duplicate_args_hashes).Count | Should -Be 0
    }

    It 'executes no tool when the connection dies before any frame' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario reset_before_any_frame

        $result.ledger.executions | Should -Be 0
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }

    It 'never lets a transport-level retry replay a partially consumed stream' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode transport -Scenario stream_reset_no_replay

        # The transport retries only before a response is handed to the streaming
        # implementation, so a mid-stream reset is surfaced rather than silently
        # replayed against a socket that was already partly consumed.
        $result.raised | Should -BeTrue
        $result.attempts | Should -BeLessOrEqual $result.max_attempts
    }
}
