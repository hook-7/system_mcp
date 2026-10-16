$ErrorActionPreference = 'Stop'
$OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  function Get-ProcessRecord([int]$ProcessId) {
    if ($ProcessId -gt 0) { Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction Stop }
  }
  function Has-Script($Process, [string]$ScriptPath) {
    return $Process -and $Process.CommandLine -match ('(?:^|[\s"])' + [regex]::Escape($ScriptPath) + '(?=[\s"]|$)')
  }
  $server = Get-ProcessRecord $request.serverPid
  $supervisor = if ($server) { Get-ProcessRecord $server.ParentProcessId } else { $null }
  $serverMatches = Has-Script $server (Join-Path $request.root 'src\server.mjs')
  $supervisorMatches = Has-Script $supervisor (Join-Path $request.root 'runtime\supervisor.mjs')
  $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop)
  $items = @($request.tunnels | ForEach-Object {
    $entry = $_
    $connections = @($listeners | Where-Object { $_.LocalPort -eq $entry.healthPort -and $_.LocalAddress -eq '127.0.0.1' })
    $process = if ($connections.Count -eq 1) { Get-ProcessRecord $connections[0].OwningProcess } else { $null }
    $profileMatches = $process -and $process.CommandLine -match ('(?:^|\s)--profile(?:=|\s+)"?' + [regex]::Escape($entry.profile) + '"?(?=\s|$)')
    $owned = $serverMatches -and $supervisorMatches -and $process -and $profileMatches -and
      $process.ExecutablePath -ieq $request.executable -and $process.ParentProcessId -eq $supervisor.ProcessId
    @{ profile = $entry.profile; pid = $(if ($process) { $process.ProcessId } else { $null }); process_matches = [bool]$owned }
  })
  @{ supervisor_pid = $(if ($supervisor) { $supervisor.ProcessId } else { $null });
     server_matches = [bool]($serverMatches -and $supervisorMatches); tunnels = $items } | ConvertTo-Json -Depth 5 -Compress
} catch { exit 1 }
