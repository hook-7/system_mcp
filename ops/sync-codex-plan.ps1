param(
  [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-fA-F]{40}$')][string]$Commit,
  [switch]$Apply
)

$ErrorActionPreference='Stop'
$Root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$Target=Join-Path $Root 'third_party\codex-plan'
$SourcePath='codex-rs/collaboration-mode-templates/templates/plan.md'
$Temp=Join-Path $env:TEMP ("system-mcp-codex-plan-sync-" + [guid]::NewGuid().ToString('n'))
$Curl=Join-Path $env:SystemRoot 'System32\curl.exe'
$Git=(Get-Command git.exe -ErrorAction Stop).Source
New-Item -ItemType Directory -Force -Path $Temp | Out-Null

function Download([string]$Remote,[string]$Name) {
  & $Curl -fsSL "https://raw.githubusercontent.com/openai/codex/$Commit/$Remote" -o (Join-Path $Temp $Name)
  if($LASTEXITCODE -ne 0){throw "Download failed: $Remote"}
}

try {
  Download $SourcePath 'plan.md'
  Download 'LICENSE' 'LICENSE'
  Download 'NOTICE' 'NOTICE'
  $Hash=(Get-FileHash (Join-Path $Temp 'plan.md') -Algorithm SHA256).Hash.ToLowerInvariant()
  Write-Host "Pinned commit: $Commit"
  Write-Host "Source path:   $SourcePath"
  Write-Host "SHA-256:       $Hash"
  Write-Host '--- diff against current snapshot ---'
  & $Git diff --no-index -- (Join-Path $Target 'plan.md') (Join-Path $Temp 'plan.md')
  $DiffExit=$LASTEXITCODE
  if($DiffExit -notin @(0,1)){throw 'git diff --no-index failed'}
  if(-not $Apply){
    Write-Host 'Review the diff above. Re-run with -Apply to update the pinned local snapshot.'
    exit 0
  }

  Copy-Item -Force (Join-Path $Temp 'plan.md') (Join-Path $Target 'plan.md')
  Copy-Item -Force (Join-Path $Temp 'LICENSE') (Join-Path $Target 'LICENSE')
  Copy-Item -Force (Join-Path $Temp 'NOTICE') (Join-Path $Target 'NOTICE')
  $Metadata=[ordered]@{
    upstream='https://github.com/openai/codex'
    commit=$Commit.ToLowerInvariant()
    source_path=$SourcePath
    sha256=$Hash
    digest_normalization='lf'
    license='Apache-2.0'
    notice='NOTICE'
    adapted_skill='skills/planning/SKILL.md'
    synced_at=(Get-Date).ToString('yyyy-MM-dd')
  } | ConvertTo-Json
  [IO.File]::WriteAllText((Join-Path $Target 'SOURCE.json'),$Metadata,[Text.UTF8Encoding]::new($false))
  $Attribution=Join-Path $Root 'skills\planning\UPSTREAM.md'
  $AttributionText=[IO.File]::ReadAllText($Attribution)
  $AttributionText=[regex]::Replace($AttributionText,'(?<=at commit `)[0-9a-fA-F]{40}(?=`)', $Commit.ToLowerInvariant())
  [IO.File]::WriteAllText($Attribution,$AttributionText,[Text.UTF8Encoding]::new($false))
  Push-Location $Root
  try {
    & node --test test/skills.test.mjs
    if($LASTEXITCODE -ne 0){throw 'Skill validation failed after sync'}
  } finally { Pop-Location }
  Write-Host 'Snapshot updated. Review the adapted planning Skill before committing if upstream behavior changed.'
} finally {
  $ResolvedTemp=[IO.Path]::GetFullPath($Temp)
  $ExpectedTempRoot=[IO.Path]::GetFullPath($env:TEMP).TrimEnd('\')+'\'
  if(-not $ResolvedTemp.StartsWith($ExpectedTempRoot,[StringComparison]::OrdinalIgnoreCase) -or -not ([IO.Path]::GetFileName($ResolvedTemp)).StartsWith('system-mcp-codex-plan-sync-')){throw 'Refusing cleanup outside the sync temporary directory'}
  Remove-Item -Recurse -Force $Temp -ErrorAction SilentlyContinue
}
