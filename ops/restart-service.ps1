param([string]$TaskName = 'OpenAI Windows Computer Control')
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$node = (Get-Command node.exe -ErrorAction Stop).Source
$port = if ($env:WINDOWS_COMPUTER_HTTP_PORT) { [int]$env:WINDOWS_COMPUTER_HTTP_PORT } else { 8765 }
$baseUrl = "http://127.0.0.1:$port"
$expectedVersion = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
if ([IO.Path]::GetFullPath($task.Actions[0].WorkingDirectory) -ne $root) { throw 'Scheduled task targets another checkout.' }
$supervisorId = $null
$connections = @(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
if ($connections.Count) {
  $health = Invoke-RestMethod "$baseUrl/healthz" -TimeoutSec 3
  $server = Get-CimInstance Win32_Process -Filter "ProcessId=$($health.pid)" -ErrorAction Stop
  $supervisor = Get-CimInstance Win32_Process -Filter "ProcessId=$($server.ParentProcessId)" -ErrorAction Stop
  $serverPath = Join-Path $root 'src\server.mjs'
  $supervisorPath = Join-Path $root 'runtime\supervisor.mjs'
  if ($health.server -ne 'windows-computer-control' -or $server.CommandLine -notlike "*$serverPath*" -or $supervisor.CommandLine -notlike "*$supervisorPath*") {
    throw 'Listener does not belong to this checkout; refusing to stop it.'
  }
  $supervisorId = $supervisor.ProcessId
}
Stop-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 2
if ($supervisorId -and (Get-Process -Id $supervisorId -ErrorAction SilentlyContinue)) {
  & (Join-Path $env:SystemRoot 'System32\taskkill.exe') /PID $supervisorId /T /F 2>$null | Out-Null
}
$deadline = [DateTime]::UtcNow.AddSeconds(20)
while (Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
  if ([DateTime]::UtcNow -ge $deadline) { throw 'Previous MCP listener did not stop.' }
  Start-Sleep -Milliseconds 300
}
Start-ScheduledTask -TaskName $TaskName
$deadline = [DateTime]::UtcNow.AddSeconds(90)
$report = $null
while ([DateTime]::UtcNow -lt $deadline) {
  try { $health = Invoke-RestMethod "$baseUrl/healthz" -TimeoutSec 2 } catch { $health = $null }
  if ($health -and $health.ok -and $health.version -eq $expectedVersion) {
    $reportJson = & $node (Join-Path $PSScriptRoot 'validation\check-tunnels.mjs') --server-pid $health.pid
    $checkExit = $LASTEXITCODE
    try { $report = $reportJson | ConvertFrom-Json } catch { $report = $null }
    if ($checkExit -eq 0 -and $report.ok) {
      @{ ok = $true; version = $health.version; mcp_pid = $health.pid; supervisor_pid = $report.supervisor_pid; tunnels = $report.tunnels } | ConvertTo-Json -Depth 6 -Compress
      exit 0
    }
  }
  Start-Sleep -Milliseconds 500
}
throw ('Restart verification failed: ' + ($report | ConvertTo-Json -Depth 6 -Compress))
