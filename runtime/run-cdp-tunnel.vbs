Option Explicit
Dim args, shell, command, q
Set args = WScript.Arguments
If args.Count <> 6 Then WScript.Quit 2
Set shell = CreateObject("WScript.Shell")
q = Chr(34)
shell.CurrentDirectory = args.Item(2)
command = q & args.Item(0) & q & " -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " & q & args.Item(1) & q & " -SshHost " & q & args.Item(3) & q & " -LocalPort " & args.Item(4) & " -RemotePort " & args.Item(5)
WScript.Quit shell.Run(command, 0, True)
