$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) { throw 'USERPROFILE is not set' }
$expectedParent = Join-Path $env:USERPROFILE '.codex\plugins\cache\personal'
$target = Join-Path $expectedParent 'windows-computer-control'

if (Test-Path -LiteralPath $target) {
  $resolvedTarget = (Resolve-Path -LiteralPath $target).Path
  $resolvedParent = (Resolve-Path -LiteralPath (Split-Path -Parent $resolvedTarget)).Path
  if ($resolvedTarget -ne $target -or $resolvedParent -ne $expectedParent) {
    throw "Refusing to remove unexpected cache path: $resolvedTarget"
  }
  Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
}
