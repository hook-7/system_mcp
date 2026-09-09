$ErrorActionPreference = 'Stop'
$target = 'C:\Users\war7n\.codex\plugins\cache\personal\windows-computer-control'
$expectedParent = 'C:\Users\war7n\.codex\plugins\cache\personal'

if (Test-Path -LiteralPath $target) {
  $resolvedTarget = (Resolve-Path -LiteralPath $target).Path
  $resolvedParent = (Resolve-Path -LiteralPath (Split-Path -Parent $resolvedTarget)).Path
  if ($resolvedTarget -ne $target -or $resolvedParent -ne $expectedParent) {
    throw "Refusing to remove unexpected cache path: $resolvedTarget"
  }
  Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
}
