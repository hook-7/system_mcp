param(
  [string]$SshHost = 'h.0-9.fun',
  [ValidateRange(1, 65535)][int]$LocalPort = 16003,
  [ValidateRange(1, 65535)][int]$RemotePort = 16003
)
$ErrorActionPreference = 'Stop'
$ssh = (Get-Command ssh.exe -ErrorAction Stop).Source
while ($true) {
  $ErrorActionPreference = 'Continue'
  & $ssh -N -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}" $SshHost 2>$null
  $ErrorActionPreference = 'Stop'
  Start-Sleep -Seconds 5
}
