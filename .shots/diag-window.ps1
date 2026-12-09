# 诊断：输出窗口在屏幕上的位置、DPI 缩放、以及截图坐标到屏幕坐标的换算。
param()

$sig = @'
using System;
using System.Runtime.InteropServices;
public class DG {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetDpiForWindow(IntPtr h);
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  public static string Title(IntPtr h) {
    var sb = new System.Text.StringBuilder(512);
    GetWindowText(h, sb, 512);
    return sb.ToString();
  }
  public static void All(uint pid, System.Collections.Generic.List<string> acc) {
    EnumWindows(delegate(IntPtr h, IntPtr p) {
      uint wp; GetWindowThreadProcessId(h, out wp);
      if (wp == pid && IsWindowVisible(h)) {
        RECT r; GetWindowRect(h, out r);
        acc.Add(h.ToInt64() + "|" + Title(h) + "|" + r.L + "," + r.T + "," + (r.R-r.L) + "x" + (r.B-r.T) + "|dpi=" + GetDpiForWindow(h));
      }
      return true;
    }, IntPtr.Zero);
  }
}
'@
Add-Type -TypeDefinition $sig

$proc = Get-Process notes-book -ErrorAction SilentlyContinue | Sort-Object StartTime -Descending | Select-Object -First 1
if (-not $proc) { "FAIL: 应用没在运行"; exit 1 }

$list = New-Object System.Collections.Generic.List[string]
[DG]::All([uint32]$proc.Id, $list)

"=== 该进程的可见窗口 ==="
foreach ($l in $list) { "  $l" }

Add-Type -AssemblyName System.Windows.Forms
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
"=== 主屏 ==="
"  bounds: $($b.Width)x$($b.Height) at ($($b.X),$($b.Y))"

$all = [System.Windows.Forms.Screen]::AllScreens
"  显示器数: $($all.Count)"
foreach ($s in $all) { "    $($s.DeviceName) $($s.Bounds.Width)x$($s.Bounds.Height) at ($($s.Bounds.X),$($s.Bounds.Y))" }
