param(
  [string]$SshHost = $env:WINDOWS_COMPUTER_SSH_HOST,
  [ValidateRange(1, 65535)][int]$LocalPort = 16003,
  [ValidateRange(1, 65535)][int]$RemotePort = 16003
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($SshHost) -or $SshHost -notmatch '^[A-Za-z0-9_.@-]+ = (Get-Command ssh.exe -ErrorAction Stop).Source
while ($true) {
  $ErrorActionPreference = 'Continue'
  & $ssh -N -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}" $SshHost 2>$null
  $ErrorActionPreference = 'Stop'
  Start-Sleep -Seconds 5
}
 -or $SshHost.StartsWith('-')) { throw 'Specify a valid SSH host with -SshHost or WINDOWS_COMPUTER_SSH_HOST.' }
$ssh = (Get-Command ssh.exe -ErrorAction Stop).Source
while ($true) {
  $ErrorActionPreference = 'Continue'
  & $ssh -N -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10 -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -L "127.0.0.1:${LocalPort}:127.0.0.1:${RemotePort}" $SshHost 2>$null
  $ErrorActionPreference = 'Stop'
  Start-Sleep -Seconds 5
}
