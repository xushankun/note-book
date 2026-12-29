param(
    [Parameter(Mandatory = $true)][string]$Installer,
    [Parameter(Mandatory = $true)][string]$Version,
    [string]$PreviousInstaller = ''
)

# 安装验收会写 HKCU 卸载项、%LOCALAPPDATA%\便笺 与程序目录。
# 只允许在 CI 的干净 runner 上跑；本机绝不能拿它当冒烟。
if ($env:CI -ne 'true') {
    throw 'verify-install.ps1 只允许在 CI runner 上运行（本机会写注册表和安装目录）'
}
$ErrorActionPreference = 'Stop'

$installerPath = (Resolve-Path -LiteralPath $Installer).Path
$prevPath = if ($PreviousInstaller) { (Resolve-Path -LiteralPath $PreviousInstaller).Path } else { '' }

$root = Join-Path $env:RUNNER_TEMP ("nb-install-verify-" + $Version)
$installDir = Join-Path $root 'app'
$dataDir = Join-Path $root 'data'
if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
New-Item -ItemType Directory -Path $installDir, $dataDir -Force | Out-Null
# 只给安装器拉起的应用和 smoke 之外的本进程树：绝不写真实 NotesBook 数据目录。
$env:NOTESBOOK_DATA_DIR = $dataDir

function Get-InstalledExe {
    param([string]$Dir)
    Join-Path $Dir 'notes-book.exe'
}

function Get-TestAppProcs {
    param([string]$ExePath)
    $full = [IO.Path]::GetFullPath($ExePath)
    @(Get-CimInstance Win32_Process -Filter "Name = 'notes-book.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.ExecutablePath -and
            ([string]::Equals([IO.Path]::GetFullPath($_.ExecutablePath), $full, [StringComparison]::OrdinalIgnoreCase))
        })
}

function Stop-TestApp {
    param([string]$ExePath)
    Get-TestAppProcs $ExePath | ForEach-Object {
        Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

function Invoke-ProcessAndWait {
    param([string]$FilePath, [string[]]$Arguments, [int]$TimeoutSec = 180, [string]$Label)
    # 不能用 Start-Process -Wait：PowerShell 7 会连同所有子进程一起等，
    # 而安装器 POSTINSTALL 钩子会拉起常驻的便笺应用 → 永不返回。
    $p = Start-Process -FilePath $FilePath -ArgumentList $Arguments -PassThru
    if (-not $p.WaitForExit($TimeoutSec * 1000)) {
        try { $p.Kill() } catch {}
        throw "$Label 在 $TimeoutSec 秒内没有结束"
    }
    $p.Refresh()
    return $p.ExitCode
}

function Invoke-Setup {
    param([string]$Setup, [string]$Label)
    if (-not (Test-Path -LiteralPath $Setup)) { throw "$Label 安装器不存在：$Setup" }
    $code = Invoke-ProcessAndWait -FilePath $Setup -Arguments @('/S', "/D=$installDir") -Label "$Label 安装器"
    if ($code -ne 0) { throw "$Label 安装器退出码 $code" }
    $exe = Get-InstalledExe $installDir
    if (-not (Test-Path -LiteralPath $exe)) { throw "$Label 安装后找不到 $exe" }
    # 等安装器 POSTINSTALL 钩子拉起应用（冷机可能慢），然后只停掉这一个路径的进程。
    for ($i = 0; $i -lt 40 -and -not (Get-TestAppProcs $exe); $i++) { Start-Sleep -Milliseconds 500 }
    Stop-TestApp $exe
    for ($i = 0; $i -lt 20 -and (Get-TestAppProcs $exe); $i++) { Start-Sleep -Milliseconds 250; Stop-TestApp $exe }
    Start-Sleep -Milliseconds 300
    $ver = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    # 日志不能走成功输出流：函数返回值会被调用方当路径用，混入日志会变成数组。
    Write-Host ("$Label 安装完成：$exe（ProductVersion=$ver）")
    return $exe
}

$dbBefore = $null
if ($prevPath) {
    $oldExe = Invoke-Setup $prevPath '旧版本'
    $oldVer = (Get-Item -LiteralPath $oldExe).VersionInfo.ProductVersion
    Write-Output "升级前版本：$oldVer"
    $db = Join-Path $dataDir 'notes.db'
    # Invoke-Setup 必须尽快停掉安装器 POSTINSTALL 拉起的常驻应用，可能抢在 Db::open 之前，
    # 之前那段「等 15 秒找 notes.db」实际永远等不到，升级后数据保留的断言因此被跳过。
    # 这里显式带着 NOTESBOOK_DATA_DIR 重启旧版，等它真的建库后再停掉，保证后面是真断言。
    $p = Start-Process -FilePath $oldExe -PassThru
    for ($i = 0; $i -lt 60 -and -not (Test-Path -LiteralPath $db); $i++) {
        if ($p.HasExited) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $p.HasExited) {
        try { $p.Kill() } catch {}
        try { $p.WaitForExit(5000) | Out-Null } catch {}
    }
    for ($i = 0; $i -lt 20 -and (Get-TestAppProcs $oldExe); $i++) { Start-Sleep -Milliseconds 250; Stop-TestApp $oldExe }
    if (-not (Test-Path -LiteralPath $db)) {
        throw '旧版启动后 30 秒内未在隔离数据目录建库，无法验证升级后数据保留'
    }
    $dbBefore = (Get-Item -LiteralPath $db).Length
    Write-Output "升级前隔离数据目录已建库：$dbBefore 字节"
}

$newExe = Invoke-Setup $installerPath '当前版本'
$newVer = (Get-Item -LiteralPath $newExe).VersionInfo.ProductVersion
if ($newVer -and $newVer.Trim() -ne $Version) {
    throw "升级后 ProductVersion=$newVer，期望 $Version"
}
if ($dbBefore -ne $null) {
    $db = Join-Path $dataDir 'notes.db'
    if (-not (Test-Path -LiteralPath $db)) { throw '升级后隔离数据目录的 notes.db 丢失' }
    $after = (Get-Item -LiteralPath $db).Length
    if ($after -lt $dbBefore) { throw "升级后 notes.db 变小：$dbBefore -> $after" }
    Write-Output "升级后数据保留：$dbBefore -> $after 字节"
}

# 装好后的 exe 再做一次真实窗口渲染冒烟（smoke-release 自己用仓库内隔离数据目录）。
& node .shots/smoke-release.mjs --exe $newExe --timeout 45
if ($LASTEXITCODE -ne 0) { throw "安装后程序冒烟失败（退出码 $LASTEXITCODE）" }

# 卸载器也必须能真正卸掉已安装的程序。
$un = Join-Path $installDir 'uninstall.exe'
if (Test-Path -LiteralPath $un) {
    Stop-TestApp $newExe
    $ucode = Invoke-ProcessAndWait -FilePath $un -Arguments @('/S') -Label '卸载器'
    if ($ucode -ne 0) { throw "卸载器退出码 $ucode" }
    for ($i = 0; $i -lt 30 -and (Test-Path -LiteralPath $newExe); $i++) { Start-Sleep -Milliseconds 500 }
    if (Test-Path -LiteralPath $newExe) { throw '静默卸载后 notes-book.exe 仍然存在' }
    Write-Output '静默卸载完成，已安装 exe 已移除'
} else {
    throw "找不到卸载器 $un"
}

# 只清理我们自己建的临时目录（路径前缀已确认）。
if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
Write-Output 'INSTALL VERIFY OK'