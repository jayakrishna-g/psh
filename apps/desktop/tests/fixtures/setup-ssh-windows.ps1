$ErrorActionPreference = 'Stop'
$Root = Join-Path $env:TEMP 'cairnly-ssh-session-tests-20260919'
New-Item -ItemType Directory -Force -Path $Root | Out-Null
$Version = '22.18.0'
$Name = "node-v$Version-win-x64.zip"
$NodeDir = Join-Path $Root "node-v$Version-win-x64"
if (-not (Test-Path (Join-Path $NodeDir 'node.exe'))) {
  $Archive = Join-Path $Root $Name
  Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/v$Version/$Name" -OutFile $Archive
  $Checksums = (Invoke-WebRequest -UseBasicParsing "https://nodejs.org/dist/v$Version/SHASUMS256.txt").Content
  $Expected = (($Checksums -split "`n" | Where-Object { $_.Trim().EndsWith("  $Name") }) -split '\s+')[0]
  if (-not $Expected -or (Get-FileHash -Algorithm SHA256 $Archive).Hash.ToLower() -ne $Expected.ToLower()) {
    throw 'Node archive checksum did not match'
  }
  Expand-Archive -Path $Archive -DestinationPath $Root -Force
}
$env:PATH = "$NodeDir;$env:PATH"
Write-Output "TEST_ROOT=$Root"
Write-Output "TEST_NODE=$NodeDir\node.exe"
& "$NodeDir\node.exe" --version
if ($LASTEXITCODE -ne 0) { throw 'Node did not start' }
Set-Location $Root
& "$NodeDir\npm.cmd" install --prefix $Root --no-audit --no-fund node-pty@1.2.0-beta.13 socks@2.8.7 tsx@4.20.5
if ($LASTEXITCODE -ne 0) { throw 'Test dependency install failed' }
