param(
  [Parameter(Mandatory = $true)][ValidatePattern('^tunnel_[A-Za-z0-9]+$')][string]$TunnelId,
  [string]$Profile = 'windows-computer-control',
  [Nullable[int]]$HealthPort,
  [ValidatePattern('^[A-Za-z_][A-Za-z0-9_]*$')][string]$ApiKeyEnv,
  [AllowEmptyString()][string]$OrganizationId,
  [string]$ConfigPath
)

$ErrorActionPreference = 'Stop'
$options = @{ tunnelId = $TunnelId; profile = $Profile }
if ($PSBoundParameters.ContainsKey('HealthPort')) { $options.healthPort = [int]$HealthPort }
if ($PSBoundParameters.ContainsKey('ApiKeyEnv')) { $options.apiKeyEnv = $ApiKeyEnv }
if ($PSBoundParameters.ContainsKey('OrganizationId')) { $options.organizationId = $OrganizationId }
if ($PSBoundParameters.ContainsKey('ConfigPath')) { $options.configPath = $ConfigPath }
$node = (Get-Command node.exe -ErrorAction Stop).Source
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$options | ConvertTo-Json -Compress | & $node (Join-Path $PSScriptRoot 'setup-tunnel.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Tunnel setup failed; the existing configuration was preserved.' }
