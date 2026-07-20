$ErrorActionPreference = "Stop"
$env:PORT = "3035"
$env:NGROK_TOKEN = ""
$process = Start-Process node -ArgumentList "--enable-source-maps", "dist/index.v2.js", "--http" -WorkingDirectory (Split-Path -Parent $PSScriptRoot) -PassThru -WindowStyle Hidden
try {
  1..40 | ForEach-Object {
    try { if ((Invoke-RestMethod "http://127.0.0.1:3035/health").ok) { return } } catch {}
    Start-Sleep -Milliseconds 250
  }
  npx tsx scripts/audit-runtime.ts http://127.0.0.1:3035/mcp
  if ($LASTEXITCODE -ne 0) { throw "Runtime audit failed" }
} finally {
  Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
}
