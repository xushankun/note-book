param([string]$Src, [string]$OutDir)

Add-Type -AssemblyName System.Drawing
$img = [System.Drawing.Image]::FromFile($Src)
"source: $($img.Width)x$($img.Height)"

# 截图实际尺寸 1239x855，比屏幕显示坐标大约 1.136 倍。
# 直接给原始像素坐标，不猜。
$regions = @(
  @('B-编辑器工具栏', 1060, 36, 180, 46, 8),
  @('A-侧栏头部', 0, 30, 200, 96, 6),
  @('C-底部状态栏', 0, 790, 380, 60, 6),
  @('D-列表行', 0, 150, 190, 140, 6)
)

foreach ($r in $regions) {
  $name = $r[0]; $x = [int]$r[1]; $y = [int]$r[2]; $w = [int]$r[3]; $h = [int]$r[4]; $s = [int]$r[5]
  if ($x + $w -gt $img.Width)  { $w = $img.Width  - $x }
  if ($y + $h -gt $img.Height) { $h = $img.Height - $y }
  $rect = New-Object System.Drawing.Rectangle($x, $y, $w, $h)
  $crop = New-Object System.Drawing.Bitmap($w, $h)
  $g1 = [System.Drawing.Graphics]::FromImage($crop)
  $g1.DrawImage($img, (New-Object System.Drawing.Rectangle(0,0,$w,$h)), $rect, [System.Drawing.GraphicsUnit]::Pixel)
  $g1.Dispose()

  $big = New-Object System.Drawing.Bitmap(($w*$s), ($h*$s))
  $g2 = [System.Drawing.Graphics]::FromImage($big)
  $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
  $g2.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
  $g2.DrawImage($crop, 0, 0, ($w*$s), ($h*$s))
  $g2.Dispose(); $crop.Dispose()

  $p = Join-Path $OutDir "$name.png"
  $big.Save($p, [System.Drawing.Imaging.ImageFormat]::Png)
  $big.Dispose()
  "saved: $p  (${w}x${h} x${s})"
}
$img.Dispose()
