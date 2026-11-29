param(
  [Parameter(Mandatory=$true)][string]$Source,
  [Parameter(Mandatory=$true)][string]$CommitSha,
  [string]$Destination,
  [string]$TaskName='OpenAI Windows Computer Control'
)

$ErrorActionPreference='Stop'
$Source=[IO.Path]::GetFullPath($Source)
$task=Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
if(-not $Destination){$Destination=$task.Actions[0].WorkingDirectory}
if([string]::IsNullOrWhiteSpace($Destination)){throw 'No deployment destination; specify -Destination or configure the service task working directory'}
$Destination=[IO.Path]::GetFullPath($Destination)
$git=(Get-Command git.exe -ErrorAction Stop).Source
$npm=(Get-Command npm.cmd -ErrorAction Stop).Source
$node=(Get-Command node.exe -ErrorAction Stop).Source
$httpPort=if($env:WINDOWS_COMPUTER_HTTP_PORT){[int]$env:WINDOWS_COMPUTER_HTTP_PORT}else{8765}
$baseUrl="http://127.0.0.1:$httpPort"
$taskkill=Join-Path $env:SystemRoot 'System32\taskkill.exe'

function Git([string]$cwd,[string[]]$argv){
  $previous=$ErrorActionPreference
  try {
    $ErrorActionPreference='Continue'
    $out=& $git -c "safe.directory=$Source" -c "safe.directory=$Destination" -C $cwd @argv 2>&1
    $code=$LASTEXITCODE
  } finally {
    $ErrorActionPreference=$previous
  }
  if($code -ne 0){throw "git $($argv -join ' ') failed: $($out -join ' ')"}
  return @($out | ForEach-Object { $_.ToString() })
}
function Health {
  try{return Invoke-RestMethod "$baseUrl/healthz" -TimeoutSec 2}catch{return $null}
}
function Stop-ServiceTree {
  $listener=Get-NetTCPConnection -LocalPort $httpPort -State Listen -ErrorAction SilentlyContinue
  $supervisor=$null
  if($listener){
    $server=Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
    $parent=if($server){Get-CimInstance Win32_Process -Filter "ProcessId=$($server.ParentProcessId)" -ErrorAction Stop}else{$null}
    $ownedServer=Join-Path $Destination 'src\server.mjs'
    $ownedSupervisor=Join-Path $Destination 'runtime\supervisor.mjs'
    if(-not $server -or -not $parent -or $server.CommandLine -notlike "*$ownedServer*" -or $parent.CommandLine -notlike "*$ownedSupervisor*"){
      throw 'Listener does not belong to the deployment destination; refusing to stop it'
    }
    $supervisor=$parent.ProcessId
  }
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if($supervisor -and (Get-Process -Id $supervisor -ErrorAction SilentlyContinue)){& $taskkill /PID $supervisor /T /F 2>$null | Out-Null}
  $deadline=[DateTime]::UtcNow.AddSeconds(20)
  while([DateTime]::UtcNow -lt $deadline){if(-not(Get-NetTCPConnection -LocalPort $httpPort -State Listen -ErrorAction SilentlyContinue)){return};Start-Sleep -Milliseconds 300}
  throw 'Service listener did not stop'
}
function Verify-Service([string]$ExpectedVersion) {
  $expectedServer=[IO.Path]::GetFullPath((Join-Path $Destination 'src\server.mjs'))
  $expectedSupervisor=[IO.Path]::GetFullPath((Join-Path $Destination 'runtime\supervisor.mjs'))
  $deadline=[DateTime]::UtcNow.AddSeconds(45)
  $lastTunnelReport=$null
  while([DateTime]::UtcNow -lt $deadline){
    $h=Health
    if($h -and $h.ok -and -not $h.degraded -and $h.audit_healthy -and $h.version -eq $ExpectedVersion){
      $server=Get-CimInstance Win32_Process -Filter "ProcessId=$($h.pid)" -ErrorAction SilentlyContinue
      $supervisor=if($server){Get-CimInstance Win32_Process -Filter "ProcessId=$($server.ParentProcessId)" -ErrorAction SilentlyContinue}else{$null}
      # Use the source checkout's verifier even when rolling back to an older checkout.
      $tunnelJson=& $node (Join-Path $Source 'ops\validation\check-tunnels.mjs') --root $Destination --server-pid $h.pid
      $tunnelExit=$LASTEXITCODE
      try{$lastTunnelReport=$tunnelJson | ConvertFrom-Json}catch{$lastTunnelReport=$null}
      if($server -and $supervisor -and $server.CommandLine -like "*$expectedServer*" -and $supervisor.CommandLine -like "*$expectedSupervisor*" -and $tunnelExit -eq 0 -and $lastTunnelReport.ok){
        $body=@{jsonrpc='2.0';id=1;method='tools/call';params=@{name='run_command';arguments=@{command="Write-Output 'actions-deploy-ok'";timeout_ms=5000}}}|ConvertTo-Json -Depth 6 -Compress
        $resp=(Invoke-WebRequest "$baseUrl/mcp" -UseBasicParsing -Method Post -ContentType 'application/json' -Headers @{Accept='application/json, text/event-stream'} -Body $body -TimeoutSec 15).Content
        if($resp -match 'actions-deploy-ok' -and $resp -notmatch '"isError":true'){$h | Add-Member -NotePropertyName tunnels -NotePropertyValue $lastTunnelReport.tunnels -Force;return $h}
      }
    }
    Start-Sleep -Milliseconds 500
  }
  throw ('Deployed service did not become fully healthy: ' + ($lastTunnelReport | ConvertTo-Json -Depth 6 -Compress))
}
function Start-And-Verify([string]$ExpectedVersion) {
  Start-ScheduledTask -TaskName $TaskName
  return Verify-Service $ExpectedVersion
}

if(-not(Test-Path (Join-Path $Source '.git'))){throw 'Actions checkout is not a Git worktree'}
if(-not(Test-Path (Join-Path $Destination '.git'))){throw 'Destination is not the live Git repository'}
if([IO.Path]::GetFullPath($task.Actions[0].WorkingDirectory) -ne $Destination){throw 'Service task does not target the deployment destination'}

$sourceHead=([string](Git $Source @('rev-parse','HEAD') | Select-Object -Last 1)).Trim()
if($sourceHead -ne $CommitSha){throw "Source HEAD $sourceHead does not match requested commit $CommitSha"}
$dirty=Git $Destination @('status','--porcelain','--untracked-files=no')
if(@($dirty | Where-Object {$_ -and $_.Trim()}).Count -gt 0){throw 'Live repository has tracked local modifications; refusing automatic deployment'}
$oldHead=([string](Git $Destination @('rev-parse','HEAD') | Select-Object -Last 1)).Trim()
$targetVersion=(Get-Content -LiteralPath (Join-Path $Source 'package.json') -Raw | ConvertFrom-Json).version
$oldVersion=(Get-Content -LiteralPath (Join-Path $Destination 'package.json') -Raw | ConvertFrom-Json).version


# Import the exact Actions checkout commit locally. No GitHub/SSH credentials are needed here.
Git $Destination @('fetch','--quiet','--no-tags',$Source,$CommitSha) | Out-Null
Git $Destination @('cat-file','-e',"$CommitSha^{commit}") | Out-Null

Stop-ServiceTree
try {
  Git $Destination @('reset','--hard',$CommitSha) | Out-Null
  Push-Location $Destination
  try {& $npm ci --no-audit --no-fund; if($LASTEXITCODE -ne 0){throw 'npm ci failed in deployment destination'}} finally {Pop-Location}
  $h=Start-And-Verify $targetVersion
  @{deployed=$true;commit=$CommitSha;previous_commit=$oldHead;pid=$h.pid;tunnels=$h.tunnels}|ConvertTo-Json -Depth 6 -Compress
} catch {
  $reason=$_.Exception.Message
  Stop-ServiceTree
  Git $Destination @('reset','--hard',$oldHead) | Out-Null
  Push-Location $Destination
  try {& $npm ci --no-audit --no-fund; if($LASTEXITCODE -ne 0){throw 'npm ci failed while rolling back'}} finally {Pop-Location}
  $oldHealth=Start-And-Verify $oldVersion
  throw "Deployment failed and rolled back to $oldHead (PID $($oldHealth.pid)): $reason"
}
