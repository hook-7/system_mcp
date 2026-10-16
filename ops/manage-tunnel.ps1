param(
  [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$')][string]$Profile,
  [Parameter(Mandatory = $true)][ValidateSet('Enable', 'Disable', 'Remove')][string]$Action,
  [string]$ConfigPath
)

$ErrorActionPreference = 'Stop'
$options = @{ profile = $Profile; action = $Action.ToLowerInvariant() }
if ($PSBoundParameters.ContainsKey('ConfigPath')) { $options.configPath = $ConfigPath }
$node = (Get-Command node.exe -ErrorAction Stop).Source
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$options | ConvertTo-Json -Compress | & $node (Join-Path $PSScriptRoot 'manage-tunnel.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Tunnel configuration change failed; the existing configuration was preserved.' }
