# Capture the installed app window via Win32 PrintWindow (no CDP, no restart).
# Usage: powershell -ExecutionPolicy Bypass -File .shots/shot-installed.ps1 <out.png>
param(
  [string]$Out = "C:\studySpace\agentStudy\prototype\note-book\.shots\installed.png"
)

Add-Type -AssemblyName System.Drawing

$sig = @'
using System;
using System.Runtime.InteropServices;
public class W2 {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint f);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  public static IntPtr Find(uint pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate(IntPtr h, IntPtr p) {
      uint wp; GetWindowThreadProcessId(h, out wp);
      if (wp == pid && IsWindowVisible(h) && GetWindowTextLength(h) > 0) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static string Title(IntPtr h) {
    var sb = new System.Text.StringBuilder(512);
    GetWindowText(h, sb, 512);
    return sb.ToString();
  }
}
'@
Add-Type -TypeDefinition $sig -ReferencedAssemblies System.Drawing

$procs = Get-Process notes-book -ErrorAction SilentlyContinue
if (-not $procs) { "FAIL: notes-book 没在运行"; exit 1 }

$proc = $procs | Sort-Object StartTime -Descending | Select-Object -First 1
"pid=$($proc.Id)  start=$($proc.StartTime)"

$h = [W2]::Find([uint32]$proc.Id)
if ($h -eq [IntPtr]::Zero) { "FAIL: 找不到可见窗口"; exit 1 }
"title=$([W2]::Title($h))"

[void][W2]::ShowWindow($h, 9)
[void][W2]::SetForegroundWindow($h)
Start-Sleep -Milliseconds 800

$r = New-Object W2+RECT
[void][W2]::GetWindowRect($h, [ref]$r)
$w = $r.R - $r.L
$ht = $r.B - $r.T
"rect ${w}x${ht}"

$bmp = New-Object System.Drawing.Bitmap($w, $ht)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [W2]::PrintWindow($h, $hdc, 2)
$g.ReleaseHdc($hdc)
$g.Dispose()

if (-not $ok) { "WARN: PrintWindow 返回 false，仍然保存" }
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
"saved: $Out"
