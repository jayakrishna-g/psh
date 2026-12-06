param([Parameter(Mandatory=$true)][int]$FixturePort, [string]$TestName = '', [switch]$Diagnostics)
$ErrorActionPreference = 'Stop'
$Root = Join-Path $env:TEMP 'cairnly-ssh-session-tests-20260919'
$NodeDir = Join-Path $Root 'node-v22.18.0-win-x64'
$env:PATH = "$NodeDir;$env:PATH"
Set-Location $Root
& "$NodeDir\npm.cmd" pkg set type=module
if ($LASTEXITCODE -ne 0) { throw 'Test ESM configuration failed' }
tar -xf cairnly-ssh-session-tests.tar
if ($LASTEXITCODE -ne 0) { throw 'Test archive extraction failed' }
$env:SSH_FIXTURE_INFO = Join-Path $Root 'connection.json'
$env:SSH_FIXTURE_PORT = "$FixturePort"
if ($Diagnostics) { $env:SSH_TEST_DIAGNOSTICS = '1' }
if ($TestName) {
  & "$NodeDir\node.exe" --import tsx --test "--test-name-pattern=$TestName" tests/ssh-terminal-password.test.mts
} else {
  & "$NodeDir\node.exe" --import tsx --test tests/ssh-terminal-session.test.mts tests/ssh-terminal-lifecycle.test.mts tests/ssh-authentication-views.test.mts tests/ssh-command-runner.test.mts tests/ssh-runtime-forward.test.mts tests/ssh-terminal-password.test.mts
}
exit $LASTEXITCODE
