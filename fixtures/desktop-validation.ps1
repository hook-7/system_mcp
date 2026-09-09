param([string]$StateFile)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class ValidationNative {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
}
'@
[void][ValidationNative]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
$form=[Windows.Forms.Form]::new();$form.Text='Windows Computer Control validation';$form.Size=[Drawing.Size]::new(520,360);$form.StartPosition='CenterScreen'
$inputBox=[Windows.Forms.TextBox]::new();$inputBox.Multiline=$true;$inputBox.ScrollBars='Vertical';$inputBox.Dock='Fill'
$form.Controls.Add($inputBox)
$form.Add_Shown({$form.Activate();[void]$inputBox.Focus()})
$script:wheel=0;$script:keys=@();$script:ctrlA=$false
$inputBox.Add_MouseWheel({param($sender,$eventArgs) $script:wheel += $eventArgs.Delta})
$inputBox.Add_KeyDown({param($sender,$eventArgs)
  $script:keys += $eventArgs.KeyCode.ToString()
  if($eventArgs.Control -and $eventArgs.KeyCode -eq [Windows.Forms.Keys]::A){$script:ctrlA=$true;$inputBox.SelectAll();$eventArgs.SuppressKeyPress=$true}
})
$timer=[Windows.Forms.Timer]::new();$timer.Interval=100
$timer.Add_Tick({
  $state=@{handle=('0x{0:X}' -f $form.Handle.ToInt64());text=$inputBox.Text;wheel=$script:wheel;keys=$script:keys;ctrl_a_received=$script:ctrlA;ctrl_down=([ValidationNative]::GetAsyncKeyState(17) -lt 0);shift_down=([ValidationNative]::GetAsyncKeyState(16) -lt 0)}
  [IO.File]::WriteAllText($StateFile,($state|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
})
$timer.Start()
try{[Windows.Forms.Application]::Run($form)}finally{$timer.Stop();$timer.Dispose();$form.Dispose()}
