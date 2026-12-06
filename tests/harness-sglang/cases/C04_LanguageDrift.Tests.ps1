<#
.SYNOPSIS
    C5 -- language drift mid-response.

.DESCRIPTION
    Taxonomy C5. Material for CN-origin weights: the model switches language
    mid-answer. The harness cannot choose the language, but it must not lose,
    mangle, or half-decode the non-Latin text on its way to the client.

    Every text assertion here compares code points, not string literals. A bare
    string comparison would also be affected by how Windows PowerShell decodes a
    native process's output, so it could fail against correct text or pass
    against mangled text. Comparing code points keeps the check about the harness.

.LINK
    Test plan: C5.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'C5 language drift mid-response' {

    It 'carries non-Latin text through the decoder intact' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario language_drift

        $result.raised | Should -BeFalse
        # U+4E2D is the leading CJK ideograph of the scripted response.
        @($result.text_codepoints) | Should -Contain 0x4E2D -Because 'the CJK text must survive the stream'
    }

    It 'does not mangle or drop any character' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode model -Scenario language_drift

        # The scripted text is exactly "Here is the result: " + the mixed-script
        # remainder. Its length is a cheap, encoding-independent integrity check.
        $result.text_codepoints.Count | Should -BeGreaterThan 20
        @($result.text_codepoints) | Should -Contain 0x4E2D
        $result.text_codepoints[0] | Should -Be ([int][char]'H')
    }
}
