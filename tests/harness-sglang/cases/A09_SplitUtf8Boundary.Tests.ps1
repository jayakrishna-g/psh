<#
.SYNOPSIS
    A8 -- split multibyte UTF-8 at a chunk boundary.

.DESCRIPTION
    Taxonomy A8. A multi-byte UTF-8 sequence straddling two TCP chunks makes a
    naive decoder raise mid-stream. The harness must reassemble the character
    rather than lose the turn or corrupt the text.

    The expected text is taken from the probe's own verdict rather than written
    as a literal here: Windows PowerShell 5.1 reads a BOM-less script as ANSI, so
    a non-ASCII literal in this file would be mangled before it ever ran.

.LINK
    Test plan: A8; mutation operator: split_utf8_boundary().
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'A8 split multibyte UTF-8 at a chunk boundary' {

    It 'survives a character split across two writes' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario split_utf8_boundary

        # The server flushes mid-codepoint (inside an emoji). A decoder crash is
        # the failure mode; a refusal is acceptable.
        $result.exception_type | Should -Not -Be 'UnicodeDecodeError'
    }

    It 'reassembles the split character exactly' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario split_utf8_boundary

        if ($result.raised) {
            $result.ledger.executions | Should -Be 0 -Because 'a refusal is fine, corruption is not'
        }
        else {
            # Code-point comparison: see the note in C04 and the probe's
            # `_add_codepoint_summary`.
            (Compare-CairnlyTextCodepoints -Result $result) | Should -BeTrue -Because 'the split character must be reassembled, not dropped or half-decoded'
        }
    }

    It 'refuses rather than truncates mid-codepoint' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario truncate_mid_codepoint

        # Cutting inside a UTF-8 sequence must not produce a shell of the text
        # that looks complete.
        ($result.raised -or -not (Compare-CairnlyTextCodepoints -Result $result)) | Should -BeTrue -Because 'a half-decoded character must not be presented as complete'
        (Test-CairnlySilentProceeded -Result $result) | Should -BeFalse
    }
}
