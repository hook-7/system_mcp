param(
  [string]$SshHost = $env:WINDOWS_COMPUTER_SSH_HOST,
  [ValidateRange(1, 65535)][int]$LocalPort = 16003,
  [ValidateRange(1, 65535)][int]$RemotePort = 16003,
  [string]$TaskName = 'OpenAI Browser CDP Tunnel'
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($SshHost)) { throw 'Specify -SshHost or WINDOWS_COMPUTER_SSH_HOST.' }
if ($SshHost -notmatch '^[A-Za-z0-9_.@-]+$' -or $SshHost.StartsWith('-')) { throw 'Invalid SSH host.' }
$root = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $root 'runtime\run-cdp-tunnel.vbs'
$script = Join-Path $PSScriptRoot 'run-cdp-tunnel.ps1'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '"{0}" "{1}" "{2}" "{3}" "{4}" {5} {6}' -f $launcher, $powershell, $script, $root, $SshHost, $LocalPort, $RemotePort
$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\wscript.exe') -Argument $arguments -WorkingDirectory $root
$userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Loopback-only SSH forwarding to the remote browser CDP endpoint; reconnects after disconnect.' -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State
