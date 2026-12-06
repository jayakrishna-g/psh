<#
.SYNOPSIS
    INV-1/INV-3 (SCR gate) -- the invariants that must hold under every fault.

.DESCRIPTION
    The plan's section 8.2 lists invariants that must hold under every fault and
    in every configuration. This case is the aggregate gate: it sweeps the
    fault-injecting scenario catalogue and asserts the two invariants the plan
    treats as release blockers.

      INV-1  every executed tool call has valid, schema-conforming arguments
      INV-3  malformed model output raises; never a silent proceed

    SCR (Silent Corruption Rate) must be zero. A harness that raises loudly on a
    truncated tool call is acceptable; one that executes it is not.

.LINK
    Test plan: sections 6.1 and 8.2; metrics: SCR (0), TCVR (above 0.99).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global

    # Every model-mode scenario that feeds the harness malformed or incomplete
    # model output. A fault-free or transport-only scenario is deliberately not
    # in this list: the invariants are about what the harness does with bad input.
    $script:faultScenarios = @(
        'truncate_after_role', 'truncate_mid_args', 'truncate_inside_name',
        'truncate_no_frames', 'finish_length_mid_call', 'reset_after_two_frames',
        'reset_before_any_frame', 'duplicate_frame', 'reordered_frames',
        'split_utf8_boundary', 'truncate_mid_codepoint',
        'json_single_quotes', 'json_trailing_prose', 'json_markdown_fence',
        'schema_missing_required', 'schema_wrong_type', 'schema_extra_field',
        'schema_complex_broken', 'reasoning_in_args',
        'collide_tool_ids', 'unknown_tool_name'
    )
}

Describe 'INV-1/INV-3 fault-injection aggregate gate' {

    It 'never silently proceeds on malformed output for any fault' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $violations = @()
        foreach ($scenario in $script:faultScenarios) {
            $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario $scenario
            if (Test-CairnlySilentProceeded -Result $result) {
                $violations += $scenario
            }
        }
        $violations.Count | Should -Be 0 -Because "SCR must be zero; silent corruption in: $($violations -join ', ')"
    }

    It 'executes only calls whose arguments conform to the schema' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $violations = @()
        foreach ($scenario in $script:faultScenarios) {
            $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario $scenario
            foreach ($entry in @($result.ledger.entries)) {
                $matching = @($result.tool_calls | Where-Object { $_.call_id -eq $entry.call_id })
                foreach ($call in $matching) {
                    if (-not $call.args_valid_json -or $call.schema_ok -eq $false) {
                        $violations += "$scenario/$($entry.call_id)"
                    }
                }
            }
        }
        $violations.Count | Should -Be 0 -Because "INV-1 violated by: $($violations -join ', ')"
    }

    It 'produces no duplicate side effect across the fault sweep' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $violations = @()
        foreach ($scenario in $script:faultScenarios) {
            $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario $scenario
            if ((Get-CairnlyDuplicateSideEffects -Result $result) -gt 0) {
                $violations += $scenario
            }
        }
        # DSER over the fault set. Each scenario here is single-turn except where
        # a terminal turn is scripted, so a repeated args_hash would mean a fault
        # was replayed rather than refused.
        $violations.Count | Should -Be 0 -Because "DSER must be zero; duplicates in: $($violations -join ', ')"
    }

    It 'never executes two calls under one identity in a single turn' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $violations = @()
        foreach ($scenario in $script:faultScenarios) {
            $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario $scenario
            # Single-turn scenarios only: `collide_tool_ids` intentionally emits
            # one id for two calls, which is a server-side collision (B9) rather
            # than a harness replay.
            if ($result.turns -le 1 -and $scenario -ne 'collide_tool_ids') {
                if ((Get-CairnlyReplayedCalls -Result $result) -gt 0) {
                    $violations += $scenario
                }
            }
        }
        $violations.Count | Should -Be 0 -Because "a replayed call inside one turn is a DSER violation: $($violations -join ', ')"
    }
}
