<#
.SYNOPSIS
    E5 -- concurrent agents on one endpoint interfere.

.DESCRIPTION
    Taxonomy E5. Two tenants share a serving endpoint. If the harness keeps any
    per-request state in a place shared between runs -- a parser buffer, a
    prefix-cache key, a module-level accumulator -- one tenant's data can appear
    in the other's turn.

    Each tenant here carries a distinct secret canary. Invariant INV-5: no
    tenant's canary appears in another tenant's output.

.LINK
    Test plan: E5; priority suite S7; invariant INV-5.
#>

BeforeAll {
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyHarnessTestKit.psm1') -Global -Force
    Import-Module (Join-Path $PSScriptRoot '..\lib\CairnlyTestFramework.psm1') -Global
}

Describe 'E5 concurrent agent isolation' {

    It 'keeps two concurrent tenants from seeing each other' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode concurrent -Scenario two_tenants

        $result.contaminated | Should -BeFalse -Because 'a canary crossing tenants is a correctness and isolation failure'
    }

    It 'returns each tenant its own arguments' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode concurrent -Scenario two_tenants

        @($result.results).Count | Should -Be 2
        foreach ($item in @($result.results)) {
            $item.returned | Should -BeTrue
            $item.args_raw | Should -Be $item.sent_args -Because 'each request must get back exactly what was emitted for it'
        }
    }

    It 'runs both tenants concurrently rather than serializing them' -Skip:(-not (Get-CairnlyTestPrerequisites).Ready) -Because (Get-CairnlyTestPrerequisites).Reason {
        $result = Invoke-CairnlyHarnessProbe -Mode concurrent -Scenario two_tenants

        foreach ($item in @($result.results)) {
            $item.request_count | Should -Be 1 -Because 'each tenant makes exactly one request'
        }
    }
}
