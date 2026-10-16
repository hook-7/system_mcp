param([string]$TaskName = 'OpenAI Windows Computer Control')

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$hiddenLauncher = Join-Path $root 'runtime\run-hidden.vbs'
$supervisor = Join-Path $root 'runtime\supervisor.mjs'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$wscript = Join-Path $env:WINDIR 'System32\wscript.exe'
$userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name

$arguments = '"{0}" "{1}" "{2}" "{3}"' -f $hiddenLauncher, $node, $supervisor, $root
$action = New-ScheduledTaskAction -Execute $wscript -Argument $arguments -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Runs the shared loopback Windows control MCP and configured OpenAI Secure MCP Tunnels for the logged-in user.' -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State
