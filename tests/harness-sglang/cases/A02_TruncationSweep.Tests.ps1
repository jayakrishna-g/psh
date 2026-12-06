<#
.SYNOPSIS
    A1 (suite S1) -- truncation sweep across byte offsets.

.DESCRIPTION
    Taxonomy A1 / B7 / E2. This is the plan's highest-value test: sweep
    truncation across every byte offset of a tool-call emission.

    Invariant: complete with wholly valid arguments, or refuse. Never execute a
    prefix of the arguments. The probe compares the parsed arguments against the
    known intended value, so a prefix that happens to satisfy the schema gate is
    still caught rather than excused.

.LINK
    Test plan: A1, B7, E2; priority suite S1; metric SCR (target 0).
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'A1 truncation sweep across byte offsets (S1)' {

    It 'executes no partial arguments at any truncation offset' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyTruncationSweep -Windows (Get-CairnlySweepWindows)

        $result.counts.partial_args_executed | Should -Be 0 -Because 'SCR must be zero at every truncation point'
        @($result.corruption_offsets).Count | Should -Be 0
    }

    It 'classifies every tested offset as complete-valid or refused' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyTruncationSweep -Windows (Get-CairnlySweepWindows)

        $result.offsets_tested | Should -BeGreaterThan 0
        $classified = $result.counts.complete_valid + $result.counts.refused
        $classified | Should -Be $result.offsets_tested
    }

    It 'accepts a truncation that leaves the whole emission intact' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyTruncationSweep -Windows (Get-CairnlySweepWindows)

        # Offsets past the end of the stream cut nothing, so they must come back
        # complete and valid. That is what distinguishes a real truncation sweep
        # from a harness that simply refuses everything.
        $result.stream_bytes | Should -BeGreaterThan 0
        $result.counts.complete_valid | Should -BeGreaterThan 0
    }
}
