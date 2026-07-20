param(
  [ValidateSet('preflight','tb2-oracle','tb2-agent','tua-agent')][string]$Mode='preflight',
  [string]$Agent='terminus-2',
  [string]$Model=$env:FREYA_BENCH_MODEL,
  [int]$Tasks=1
)
$ErrorActionPreference='Stop'
$env:PYTHONUTF8='1'
$env:PYTHONIOENCODING='utf-8'
$Root=Split-Path -Parent $PSScriptRoot
$Bench=Join-Path $Root '.benchmarks'
function Has($name){ return [bool](Get-Command $name -ErrorAction SilentlyContinue) }
$docker=Has 'docker'
$harbor=Has 'harbor'
$modelKey=![string]::IsNullOrWhiteSpace($env:ANTHROPIC_API_KEY) -or ![string]::IsNullOrWhiteSpace($env:OPENAI_API_KEY) -or ![string]::IsNullOrWhiteSpace($env:OPENROUTER_API_KEY)
$tuaAsset=Join-Path $env:TEMP 'Task05_Prostate.tar'
$tuaAssetValid=$false
if(Test-Path $tuaAsset){$head=[IO.File]::ReadAllBytes($tuaAsset);$tuaAssetValid=$head.Length -gt 1024 -and [Text.Encoding]::ASCII.GetString($head[0..14]) -notmatch '<!DOCTYPE html>'}
$report=[ordered]@{
  docker=$docker; harbor=$harbor; model_key=$modelKey;
  terminal_bench_tasks=(Get-ChildItem "$Bench/terminal-bench-2" -Recurse -Filter task.toml -ErrorAction SilentlyContinue).Count;
  tua_tasks=(Get-ChildItem "$Bench/tua-bench/tasks" -Directory -ErrorAction SilentlyContinue | Where-Object {$_.Name -match '^\d{3}-'}).Count;
  tua_assets_ready=$tuaAssetValid;
  rubench_tasks=(Get-Content "$Bench/rubench/tasks.json" -Raw | ConvertFrom-Json).Count;
  rubench_public_graders=$false;
}
$report|ConvertTo-Json
if($Mode -eq 'preflight'){exit 0}
if(!$harbor){throw 'Harbor is not installed'}
if(!$docker){throw 'Docker is required by Terminal-Bench and TUA-Bench'}
$out=Join-Path $Bench "jobs/$Mode-$(Get-Date -Format yyyyMMdd-HHmmss)"
if($Mode -eq 'tb2-oracle'){harbor run --dataset terminal-bench@2.0 --agent oracle --n-tasks $Tasks -o $out;exit $LASTEXITCODE}
if(!$modelKey){throw 'A model API key is required to score an agent+model configuration'}
if([string]::IsNullOrWhiteSpace($Model)){throw 'Set FREYA_BENCH_MODEL, for example openai/gpt-5.5'}
if($Mode -eq 'tb2-agent'){harbor run --dataset terminal-bench@2.0 --agent $Agent --model $Model --n-tasks $Tasks -o $out;exit $LASTEXITCODE}
if(!$tuaAssetValid){throw 'TUA assets are incomplete. Run setup-env after the upstream Google Drive quota resets.'}
Push-Location "$Bench/tua-bench"
try { uv run harbor run --dataset-path . --agent $Agent --model $Model --n-tasks $Tasks -o $out; exit $LASTEXITCODE } finally { Pop-Location }
