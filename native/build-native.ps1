$ErrorActionPreference = "Stop"
if (Get-Variable PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) { $PSNativeCommandUseErrorActionPreference = $false }
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location "$ScriptDir\memscan"
try {
  Write-Host "Configuring native memscan..." -ForegroundColor Cyan
  & npx --yes node-gyp configure --msvs_version=2022
  if ($LASTEXITCODE -ne 0) { throw "node-gyp configure failed ($LASTEXITCODE)" }
  Write-Host "Building native memscan..." -ForegroundColor Cyan
  & npx --yes node-gyp build
  if ($LASTEXITCODE -ne 0) { throw "node-gyp build failed ($LASTEXITCODE)" }
  Copy-Item "build\Release\memscan.node" "$ScriptDir\memscan.node" -Force
  Write-Host "Native addon built: $ScriptDir\memscan.node" -ForegroundColor Green
} finally { Pop-Location }
