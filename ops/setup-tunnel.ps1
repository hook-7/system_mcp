param(
  [Parameter(Mandatory = $true)][ValidatePattern('^tunnel_[A-Za-z0-9]+$')][string]$TunnelId,
  [string]$Profile = 'windows-computer-control'
)

$ErrorActionPreference = 'Stop'
$tunnelClient = if ($env:TUNNEL_CLIENT_PATH) { $env:TUNNEL_CLIENT_PATH } else { Join-Path $env:LOCALAPPDATA 'OpenAI\tunnel-client\tunnel-client.exe' }
if (-not (Test-Path -LiteralPath $tunnelClient -PathType Leaf)) { throw "tunnel-client was not found: $tunnelClient" }
if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable('CONTROL_PLANE_API_KEY', 'User'))) {
  throw 'CONTROL_PLANE_API_KEY is not configured as a current-user environment variable.'
}

$env:CONTROL_PLANE_API_KEY = [Environment]::GetEnvironmentVariable('CONTROL_PLANE_API_KEY', 'User')
& $tunnelClient init --force --sample sample_mcp_remote_no_auth --profile $Profile --tunnel-id $TunnelId --mcp-server-url 'http://127.0.0.1:8765/mcp' --health-listen-addr '127.0.0.1:8766'
if ($LASTEXITCODE -ne 0) { throw "tunnel-client init failed with exit code $LASTEXITCODE" }
& $tunnelClient doctor --profile $Profile --health.listen-addr '127.0.0.1:0' --explain
if ($LASTEXITCODE -ne 0) { throw "tunnel-client doctor failed with exit code $LASTEXITCODE" }
