$ErrorActionPreference = "Stop"
$env:PORT = "3033"
$env:NGROK_TOKEN = ""
$settings = Join-Path $env:TEMP "freya-workspace-smoke.json"
$folder = Join-Path $env:TEMP "freya-workspace-selected"
$env:FREYA_WORKSPACE_SETTINGS_PATH = $settings
Remove-Item $settings -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $folder | Out-Null
$process = Start-Process node -ArgumentList "--enable-source-maps", "dist/index.v2.js", "--http" -WorkingDirectory (Split-Path -Parent $PSScriptRoot) -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 4
try {
  $before = Invoke-RestMethod "http://127.0.0.1:3033/admin/workspace"
  $body = @{ path = $folder } | ConvertTo-Json
  $after = Invoke-RestMethod "http://127.0.0.1:3033/admin/workspace" -Method Put -ContentType "application/json" -Body $body
  $dashboard = (Invoke-WebRequest "http://127.0.0.1:3033/dashboard" -UseBasicParsing).Content
  [pscustomobject]@{
    Before = $before.defaultRoot
    After = $after.defaultRoot
    Persisted = Test-Path $settings
    HasButton = $dashboard.Contains("pickWorkspace")
    HasPickerApi = $dashboard.Contains("/admin/workspace/pick")
  } | ConvertTo-Json
} finally {
  Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
  Remove-Item $settings -Force -ErrorAction SilentlyContinue
  Remove-Item $folder -Recurse -Force -ErrorAction SilentlyContinue
}
