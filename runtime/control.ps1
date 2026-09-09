param([string]$Action, [string]$PayloadBase64, [switch]$Worker)

# MCP transports UTF-8 JSON. Windows PowerShell 5.1 otherwise may write redirected
# stdout using the active console/OEM code page, corrupting non-ASCII text in Node.
$utf8NoBom = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8NoBom
[Console]::InputEncoding = $utf8NoBom
$OutputEncoding = $utf8NoBom

$ErrorActionPreference = 'Stop'
if (-not $Worker) { $data = ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PayloadBase64))) | ConvertFrom-Json }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class DesktopNative {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  public static uint WheelBits(int delta) { return unchecked((uint)delta); }
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion U; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="GetWindowTextLengthW")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="GetWindowTextW")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  public static bool SendMouse(uint flags, uint mouseData) {
    var input = new INPUT(); input.type = 0;
    input.U.mi = new MOUSEINPUT { dwFlags = flags, mouseData = mouseData };
    return SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT))) == 1;
  }
  public static bool SendKey(ushort virtualKey, bool keyUp) {
    var input = new INPUT(); input.type = 1;
    input.U.ki = new KEYBDINPUT { wVk = virtualKey, dwFlags = keyUp ? 0x0002u : 0u };
    return SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT))) == 1;
  }
  public static bool SendUnicodeChar(char value) {
    var down = new INPUT(); down.type = 1;
    down.U.ki = new KEYBDINPUT { wVk = 0, wScan = value, dwFlags = 0x0004u };
    var up = new INPUT(); up.type = 1;
    up.U.ki = new KEYBDINPUT { wVk = 0, wScan = value, dwFlags = 0x0004u | 0x0002u };
    uint sent=SendInput(2, new[] { down, up }, Marshal.SizeOf(typeof(INPUT)));
    if(sent==1) SendInput(1,new[] { up },Marshal.SizeOf(typeof(INPUT)));
    return sent == 2;
  }
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint desiredAccess);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder text, int size, out int needed);
  public static string DesktopName(IntPtr desktop) {
    int needed;var text=new StringBuilder(256);
    return GetUserObjectInformation(desktop,2,text,512,out needed)?text.ToString():null;
  }
}
'@
try { [void][DesktopNative]::SetProcessDpiAwarenessContext([IntPtr]::new(-4)) } catch { throw 'DPI_INITIALIZATION_FAILED' }

function Assert-InteractiveDesktop {
  $desktop = [DesktopNative]::OpenInputDesktop(0, $false, 0x0101)
  if ($desktop -eq [IntPtr]::Zero) {
    throw 'INTERACTIVE_SESSION_UNAVAILABLE: the Windows desktop is locked, disconnected, or unavailable.'
  }
  try {
    if ([DesktopNative]::DesktopName($desktop) -ne 'Default') { throw 'INTERACTIVE_SESSION_UNAVAILABLE: the input desktop is not the unlocked user desktop.' }
  } finally { [void][DesktopNative]::CloseDesktop($desktop) }
}

function Get-WindowTitle([IntPtr]$Handle) {
  $length = [DesktopNative]::GetWindowTextLength($Handle)
  $builder = [Text.StringBuilder]::new($length + 1)
  [void][DesktopNative]::GetWindowText($Handle, $builder, $builder.Capacity)
  $builder.ToString()
}
function Get-Windows {
  $items = [Collections.Generic.List[object]]::new()
  $callback = [DesktopNative+EnumWindowsProc]{
    param([IntPtr]$handle, [IntPtr]$state)
    if ([DesktopNative]::IsWindowVisible($handle)) {
      $title = Get-WindowTitle $handle
      if (-not [string]::IsNullOrWhiteSpace($title)) {
        [uint32]$windowPid = 0
        [void][DesktopNative]::GetWindowThreadProcessId($handle, [ref]$windowPid)
        $processName = $null
        try { $processName = (Get-Process -Id $windowPid -ErrorAction Stop).ProcessName } catch {}
        $items.Add([ordered]@{ handle=('0x{0:X}' -f $handle.ToInt64()); title=$title; process_id=$windowPid; process_name=$processName })
      }
    }
    return $true
  }
  [void][DesktopNative]::EnumWindows($callback, [IntPtr]::Zero)
  return $items
}
function Set-ForegroundWindowRobust([IntPtr]$Handle) {
  [void][DesktopNative]::ShowWindowAsync($Handle, 9)
  Start-Sleep -Milliseconds 60
  $foreground = [DesktopNative]::GetForegroundWindow()
  [uint32]$targetPid = 0; [uint32]$foregroundPid = 0
  $targetThread = [DesktopNative]::GetWindowThreadProcessId($Handle, [ref]$targetPid)
  $foregroundThread = if ($foreground -ne [IntPtr]::Zero) { [DesktopNative]::GetWindowThreadProcessId($foreground, [ref]$foregroundPid) } else { 0 }
  $currentThread = [DesktopNative]::GetCurrentThreadId()
  $attachedTarget = $false; $attachedForeground = $false
  try {
    if ($targetThread -ne 0 -and $targetThread -ne $currentThread) {
      $attachedTarget = [DesktopNative]::AttachThreadInput($currentThread, $targetThread, $true)
    }
    if ($foregroundThread -ne 0 -and $foregroundThread -ne $currentThread -and $foregroundThread -ne $targetThread) {
      $attachedForeground = [DesktopNative]::AttachThreadInput($currentThread, $foregroundThread, $true)
    }
    [void][DesktopNative]::BringWindowToTop($Handle)
    [void][DesktopNative]::SetForegroundWindow($Handle)
    [void][DesktopNative]::SetFocus($Handle)
    Start-Sleep -Milliseconds 120
  } finally {
    if ($attachedForeground) { [void][DesktopNative]::AttachThreadInput($currentThread, $foregroundThread, $false) }
    if ($attachedTarget) { [void][DesktopNative]::AttachThreadInput($currentThread, $targetThread, $false) }
  }
  return ([DesktopNative]::GetForegroundWindow() -eq $Handle)
}

function Send-MouseInput([uint32]$Flags, [uint32]$MouseData=0) {
  if (-not [DesktopNative]::SendMouse($Flags, $MouseData)) { throw ('SendInput mouse event failed. Win32=' + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) }
}
function Send-KeyInput([uint16]$VirtualKey,[bool]$KeyUp) {
  if (-not [DesktopNative]::SendKey($VirtualKey, $KeyUp)) { throw ('SendInput key event failed. Win32=' + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) }
}
function Send-UnicodeText([string]$Text) {
  foreach ($unit in $Text.ToCharArray()) {
    if (-not [DesktopNative]::SendUnicodeChar($unit)) { throw ('SendInput Unicode event failed. Win32=' + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) }
  }
}
function Resolve-Key([string]$Key) {
  $map=@{CTRL=0x11;CONTROL=0x11;ALT=0x12;SHIFT=0x10;ENTER=0x0D;RETURN=0x0D;TAB=0x09;ESC=0x1B;ESCAPE=0x1B;SPACE=0x20;BACKSPACE=0x08;DELETE=0x2E;INSERT=0x2D;HOME=0x24;END=0x23;PAGEUP=0x21;PAGEDOWN=0x22;UP=0x26;DOWN=0x28;LEFT=0x25;RIGHT=0x27;CAPSLOCK=0x14;PRINTSCREEN=0x2C}
  $upper=$Key.ToUpperInvariant()
  if ($upper -in @('WIN','WINDOWS','META','SUPER')) { throw 'Windows-key shortcuts are blocked.' }
  if ($map.ContainsKey($upper)) { return [uint16]$map[$upper] }
  if ($upper -match '^F([1-9]|1[0-9]|2[0-4])$') { return [uint16](0x6F+[int]$Matches[1]) }
  if ($upper.Length -eq 1 -and $upper -match '[A-Z0-9]') { return [uint16][char]$upper }
  throw "Unsupported key: $Key"
}
function Invoke-DesktopAction([string]$Action, $data) {
if ($Action -notin @('release_inputs','wheel_bits')) { Assert-InteractiveDesktop }
if ($Action -in @('type_text','press_keys') -and [DesktopNative]::GetForegroundWindow() -eq [IntPtr]::Zero) { throw 'INTERACTIVE_SESSION_UNAVAILABLE: no focused input window is available.' }
$result = switch ($Action) {
  'desktop_state' {
    $screen=[Windows.Forms.SystemInformation]::VirtualScreen; $point=[DesktopNative+POINT]::new(); [void][DesktopNative]::GetCursorPos([ref]$point); $foreground=[DesktopNative]::GetForegroundWindow()
    [ordered]@{virtual_screen=@{x=$screen.X;y=$screen.Y;width=$screen.Width;height=$screen.Height};monitors=@([Windows.Forms.Screen]::AllScreens | ForEach-Object { @{x=$_.Bounds.X;y=$_.Bounds.Y;width=$_.Bounds.Width;height=$_.Bounds.Height;primary=$_.Primary} });cursor=@{x=$point.X;y=$point.Y};foreground_window=@{handle=('0x{0:X}' -f $foreground.ToInt64());title=(Get-WindowTitle $foreground)}}
  }
  'screenshot' {
    $virtual=[Windows.Forms.SystemInformation]::VirtualScreen; $screen=$virtual
    if ($data.handle) {
      $rect=[DesktopNative+RECT]::new();$handle=[IntPtr]::new([Convert]::ToInt64(($data.handle -replace '^0x',''),16))
      if (-not [DesktopNative]::GetWindowRect($handle,[ref]$rect)) { throw 'WINDOW_NOT_FOUND' }
      $screen=[Drawing.Rectangle]::FromLTRB($rect.Left,$rect.Top,$rect.Right,$rect.Bottom)
    } elseif ($null -ne $data.monitor_index) {
      $monitors=[Windows.Forms.Screen]::AllScreens
      if ($data.monitor_index -ge $monitors.Length) { throw 'MONITOR_NOT_FOUND' }
      $screen=$monitors[$data.monitor_index].Bounds
    } elseif ($data.region) { $screen=[Drawing.Rectangle]::new($data.region.x,$data.region.y,$data.region.width,$data.region.height) }
    $screen=[Drawing.Rectangle]::Intersect($screen,$virtual)
    if ($screen.Width -le 0 -or $screen.Height -le 0) { throw 'EMPTY_CAPTURE_REGION' }
    $scale=1.0
    if ($data.max_width) { $scale=[Math]::Min($scale,$data.max_width/[double]$screen.Width) }
    if ($data.max_height) { $scale=[Math]::Min($scale,$data.max_height/[double]$screen.Height) }
    $width=[Math]::Max(1,[int][Math]::Floor($screen.Width*$scale));$height=[Math]::Max(1,[int][Math]::Floor($screen.Height*$scale))
    $bitmap=[Drawing.Bitmap]::new($screen.Width,$screen.Height);$graphics=[Drawing.Graphics]::FromImage($bitmap)
    $output=$null;$scaledGraphics=$null;$memory=[IO.MemoryStream]::new()
    try {
      $graphics.CopyFromScreen($screen.Left,$screen.Top,0,0,$screen.Size)
      $output=[Drawing.Bitmap]::new($width,$height);$scaledGraphics=[Drawing.Graphics]::FromImage($output)
      $scaledGraphics.InterpolationMode=[Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
      $scaledGraphics.DrawImage($bitmap,0,0,$width,$height)
      $output.Save($memory,[Drawing.Imaging.ImageFormat]::Png)
      @{data=[Convert]::ToBase64String($memory.ToArray());width=$width;height=$height;region=@{x=$screen.X;y=$screen.Y;width=$screen.Width;height=$screen.Height};scale_x=$width/[double]$screen.Width;scale_y=$height/[double]$screen.Height}
    } finally { if($scaledGraphics){$scaledGraphics.Dispose()};if($output){$output.Dispose()};$memory.Dispose();$graphics.Dispose();$bitmap.Dispose() }
  }
  'list_windows' { @{windows=@(Get-Windows)} }
  'focus_window' {
    $target=[IntPtr]::Zero
    if ($data.handle) { $target=[IntPtr]::new([Convert]::ToInt64(($data.handle -replace '^0x',''),16)) }
    else { $match=@(Get-Windows | Where-Object {$_.title.IndexOf([string]$data.title_contains,[StringComparison]::OrdinalIgnoreCase) -ge 0}) | Select-Object -First 1; if ($match) {$target=[IntPtr]::new([Convert]::ToInt64(($match.handle -replace '^0x',''),16))} }
    if ($target -eq [IntPtr]::Zero) { throw 'Window not found.' }
    $focused=Set-ForegroundWindowRobust $target
    @{focused=$focused;handle=('0x{0:X}' -f $target.ToInt64());title=(Get-WindowTitle $target)}
  }
  'move_mouse' { if (-not [DesktopNative]::SetCursorPos([int]$data.x,[int]$data.y)) {throw 'SetCursorPos failed.'}; @{moved=$true;x=[int]$data.x;y=[int]$data.y} }
  'click_mouse' {
    if ($null -ne $data.x -and $null -ne $data.y) {if(-not [DesktopNative]::SetCursorPos([int]$data.x,[int]$data.y)){throw 'CURSOR_MOVE_FAILED'}}
    $button=if($data.button){[string]$data.button}else{'left'}; $flags=switch($button){left{@(0x0002,0x0004)}right{@(0x0008,0x0010)}middle{@(0x0020,0x0040)}}; $clicks=if($data.clicks){[int]$data.clicks}else{1}
    for($i=0;$i -lt $clicks;$i++){try{Send-MouseInput $flags[0]}finally{Send-MouseInput $flags[1]};if($i+1 -lt $clicks){Start-Sleep -Milliseconds 100}}
    @{clicked=$true;button=$button;clicks=$clicks}
  }
  'drag_mouse' {
    if($null -ne $data.from_x -and $null -ne $data.from_y){if(-not [DesktopNative]::SetCursorPos([int]$data.from_x,[int]$data.from_y)){throw 'CURSOR_MOVE_FAILED'}}
    $point=[DesktopNative+POINT]::new();[void][DesktopNative]::GetCursorPos([ref]$point);$button=if($data.button){[string]$data.button}else{'left'};$flags=if($button -eq 'right'){@(0x0008,0x0010)}else{@(0x0002,0x0004)};$duration=if($null -ne $data.duration_ms){[int]$data.duration_ms}else{300};$steps=[Math]::Max(1,[Math]::Min(100,[int]($duration/16)))
    try{Send-MouseInput $flags[0];for($i=1;$i -le $steps;$i++){$x=[int]($point.X+(([int]$data.to_x-$point.X)*$i/$steps));$y=[int]($point.Y+(([int]$data.to_y-$point.Y)*$i/$steps));if(-not [DesktopNative]::SetCursorPos($x,$y)){throw 'CURSOR_MOVE_FAILED'};if($duration -gt 0){Start-Sleep -Milliseconds ([Math]::Max(1,[int]($duration/$steps)))}}}finally{Send-MouseInput $flags[1]}
    @{dragged=$true;to_x=[int]$data.to_x;to_y=[int]$data.to_y}
  }
  'scroll_mouse' { Send-MouseInput 0x0800 ([DesktopNative]::WheelBits([int]$data.delta)); @{scrolled=$true;delta=[int]$data.delta} }
  'wheel_bits' { @{bits=[DesktopNative]::WheelBits([int]$data.delta)} }
  'release_inputs' {
    foreach($key in @($data.keys)){try{Send-KeyInput (Resolve-Key ([string]$key)) $true}catch{}}
    if($data.button){$up=switch($data.button){left{0x0004}right{0x0010}middle{0x0040}};Send-MouseInput $up}
    @{released=$true}
  }
  'type_text' { Send-UnicodeText ([string]$data.text); @{typed=$true;characters=([string]$data.text).Length} }
  'press_keys' {
    [array]$keys=@($data.keys|ForEach-Object{Resolve-Key ([string]$_)});$repeat=if($data.repeat){[int]$data.repeat}else{1}
    for($r=0;$r -lt $repeat;$r++){
      $held=[Collections.Generic.List[uint16]]::new()
      try{foreach($key in $keys){$held.Add($key);Send-KeyInput $key $false}}
      finally{$releaseFailed=$false;for($k=$held.Count-1;$k -ge 0;$k--){try{Send-KeyInput $held[$k] $true}catch{$releaseFailed=$true}};if($releaseFailed){throw 'KEY_RELEASE_FAILED'}}
    }
    @{pressed=$true;keys=@($data.keys);repeat=$repeat}
  }
  'launch_application' { $arguments=@($data.arguments|ForEach-Object{[string]$_});$process=if($arguments.Count){Start-Process -FilePath ([string]$data.path) -ArgumentList $arguments -PassThru}else{Start-Process -FilePath ([string]$data.path) -PassThru};@{launched=$true;process_id=$process.Id;path=[string]$data.path} }
  'open_url' { $uri=[Uri]([string]$data.url);if($uri.Scheme -notin @('http','https')){throw 'Only http and https URLs are allowed.'};Start-Process ([string]$data.url);@{opened=$true;url=[string]$data.url} }
  default { throw "Unsupported action: $Action" }
}
return $result
}
if ($Worker) {
  [Console]::WriteLine('{"ready":true}')
  while ($null -ne ($line=[Console]::ReadLine())) {
    $request=$null
    try {
      $request=$line | ConvertFrom-Json
      $value=Invoke-DesktopAction ([string]$request.action) $request.arguments
      [Console]::WriteLine((@{id=$request.id;result=$value} | ConvertTo-Json -Depth 8 -Compress))
    } catch {
      $code=if($_.Exception.Message -match '^INTERACTIVE_SESSION_UNAVAILABLE'){'INTERACTIVE_SESSION_UNAVAILABLE'}elseif($request.action -eq 'screenshot' -and $_.Exception.InnerException -is [ComponentModel.Win32Exception] -and $_.Exception.InnerException.NativeErrorCode -eq 6){'DESKTOP_CAPTURE_UNAVAILABLE'}else{'DESKTOP_ACTION_FAILED'}
      [Console]::WriteLine((@{id=$request.id;error=$code} | ConvertTo-Json -Compress))
    }
  }
} else { Invoke-DesktopAction $Action $data | ConvertTo-Json -Depth 8 -Compress }
