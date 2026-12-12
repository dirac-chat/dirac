# What the Windows smoke does on Windows' own screen, outside the app:
#   shot <file>      a picture of the screen
#   minimize <pid>   the process's window goes to the taskbar
#   patient          pop-ups stay half a minute instead of five seconds
#   center           opens or closes the notification center (Win+N)
#   find <text>      whether a notification Windows holds of Dirac says the text
#   click <place>    clicks the pop-up (popup), the first notification in the
#                    open center (center) or its Do not disturb (undisturb)
# The shell's own windows tell UI Automation nothing on the runner: the places
# are those of its 1024 by 768 screen, from the edges they hang on.
param([string]$what, [string]$value)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices;
public class Desk {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int how);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SystemParametersInfo(uint what, uint n, IntPtr value, uint how);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
}
"@
[Desk]::SetProcessDPIAware() | Out-Null
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds

switch ($what) {
  'shot' {
    $image = New-Object System.Drawing.Bitmap $screen.Width, $screen.Height
    [System.Drawing.Graphics]::FromImage($image).CopyFromScreen(0, 0, 0, 0, $image.Size)
    $image.Save($value)
  }
  'minimize' {
    [Desk]::ShowWindow((Get-Process -Id ([int]$value)).MainWindowHandle, 6) | Out-Null
    Start-Sleep -Seconds 1
  }
  'patient' {
    # SPI_SETMESSAGEDURATION, kept and told to the shell.
    if (-not [Desk]::SystemParametersInfo(0x2017, 0, [IntPtr]30, 3)) { throw 'the duration was not set' }
  }
  'center' {
    foreach ($key in 0x5B, 0x4E) { [Desk]::keybd_event($key, 0, 0, [UIntPtr]::Zero) }
    foreach ($key in 0x4E, 0x5B) { [Desk]::keybd_event($key, 0, 2, [UIntPtr]::Zero) }
    Start-Sleep -Seconds 3
  }
  'clear' {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.UI.Notifications.ToastNotificationManager]::History.Clear('chat.dirac')
  }
  'find' {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    $said = @([Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory('chat.dirac') |
      ForEach-Object { $_.Content.GetXml() })
    if ($said -like "*$value*") { "found: $($said -join ' | ')" } else { 'nothing' }
  }
  'click' {
    switch ($value) {
      'popup' { $x = $screen.Width - 174; $y = $screen.Height - 128 }
      'center' { $x = $screen.Width - 174; $y = 278 }
      'undisturb' { $x = $screen.Width - 111; $y = 33 }
      default { throw "unknown place: $value" }
    }
    [Desk]::SetCursorPos($x, $y) | Out-Null
    Start-Sleep -Milliseconds 400
    [Desk]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    [Desk]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Seconds 1
    "clicked at $x, $y"
  }
  default { throw "unknown: $what" }
}
