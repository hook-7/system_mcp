Option Explicit

Dim arguments, shell, nodePath, supervisorPath, workingDirectory, command, exitCode
Set arguments = WScript.Arguments

If arguments.Count <> 3 Then
  WScript.Quit 2
End If

nodePath = arguments.Item(0)
supervisorPath = arguments.Item(1)
workingDirectory = arguments.Item(2)

Set shell = CreateObject("WScript.Shell")
shell.Environment("Process")("WINDOWS_COMPUTER_WATCH_PARENT") = "1"
shell.CurrentDirectory = workingDirectory
command = Chr(34) & nodePath & Chr(34) & " " & Chr(34) & supervisorPath & Chr(34)

' Window style 0 keeps the console hidden. Waiting preserves Task Scheduler
' lifetime tracking and restart-on-failure behavior.
exitCode = shell.Run(command, 0, True)
WScript.Quit exitCode
