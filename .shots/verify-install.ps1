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

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw '需要 Node 22+（内置 node:sqlite）来只读校验升级前后的 notes 行数'
}

# 只读查询 notes 行数的临时脚本。用 node:sqlite 的 readOnly 打开：
# 不建库、不触发 WAL checkpoint，WAL 里已提交的数据也能读到。
$nodeCountScript = Join-Path $root 'note-count.mjs'
@'
import { DatabaseSync } from 'node:sqlite'
const file = process.argv[2]
let db
try {
  db = new DatabaseSync(file, { readOnly: true })
  const row = db.prepare('SELECT COUNT(*) AS n FROM notes').get()
  console.log(JSON.stringify({ ok: true, count: Number(row.n) }))
} catch (e) {
  console.log(JSON.stringify({ ok: false, error: String((e && e.message) || e) }))
  process.exitCode = 1
} finally {
  try { db?.close() } catch {}
}
'@ | Set-Content -LiteralPath $nodeCountScript -Encoding ASCII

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

function Get-NoteCount {
    param([string]$DbPath)
    # 返回值只能是 [int] 或 $null：node 的标准输出先被变量接住，绝不能漏到成功输出流。
    # 失败（库还没建好/表不存在/临时被占用）返回 $null，由调用方重试并决定是否 throw。
    try {
        $raw = & node $nodeCountScript $DbPath 2>$null
        if ($LASTEXITCODE -ne 0) { return $null }
        $text = ($raw | Out-String).Trim()
        if (-not $text) { return $null }
        $parsed = $text | ConvertFrom-Json
        if ($parsed -and $parsed.ok -and $null -ne $parsed.count) { return [int]$parsed.count }
    } catch {
        return $null
    }
    return $null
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

$noteCountBefore = $null
$sizeBefore = $null
if ($prevPath) {
    $oldExe = Invoke-Setup $prevPath '旧版本'
    $oldVer = (Get-Item -LiteralPath $oldExe).VersionInfo.ProductVersion
    Write-Output "升级前版本：$oldVer"
    $db = Join-Path $dataDir 'notes.db'
    # Invoke-Setup 必须尽快停掉安装器 POSTINSTALL 拉起的常驻应用，可能抢在 Db::open 之前。
    # 这里显式带着 NOTESBOOK_DATA_DIR 重启旧版，等种子真的写进 notes 表（行数 >=1）再停掉。
    # 只等 notes.db 文件出现不够：建库与写入种子之间有窗口，卡在中间会被误判成「已就绪」。
    $p = Start-Process -FilePath $oldExe -PassThru
    $deadline = (Get-Date).AddSeconds(25)
    while ((Get-Date) -lt $deadline) {
        if (Test-Path -LiteralPath $db) {
            $n = Get-NoteCount $db
            if ($null -ne $n -and $n -ge 1) { $noteCountBefore = $n; break }
        }
        if ($p.HasExited) { break }
        Start-Sleep -Milliseconds 500
    }
    if (-not $p.HasExited) {
        try { $p.Kill() } catch {}
        try { $p.WaitForExit(5000) | Out-Null } catch {}
    }
    for ($i = 0; $i -lt 20 -and (Get-TestAppProcs $oldExe); $i++) { Start-Sleep -Milliseconds 250; Stop-TestApp $oldExe }
    if ($null -eq $noteCountBefore) {
        throw '旧版启动后 25 秒内未在隔离数据目录写入可读便笺（notes 行数 >=1），无法验证升级后数据保留'
    }
    $sizeBefore = (Get-Item -LiteralPath $db).Length
    Write-Output "升级前隔离数据目录：$noteCountBefore 条便笺（notes.db $sizeBefore 字节）"
}

$newExe = Invoke-Setup $installerPath '当前版本'
$newVer = (Get-Item -LiteralPath $newExe).VersionInfo.ProductVersion
if ($newVer -and $newVer.Trim() -ne $Version) {
    throw "升级后 ProductVersion=$newVer，期望 $Version"
}
if ($null -ne $noteCountBefore) {
    $db = Join-Path $dataDir 'notes.db'
    if (-not (Test-Path -LiteralPath $db)) { throw '升级后隔离数据目录的 notes.db 丢失' }
    # 升级后的库可能还在 WAL / 迁移过程中：只读查询失败时重试几次，仍失败就明确报错。
    $noteCountAfter = $null
    for ($i = 0; $i -lt 20 -and $null -eq $noteCountAfter; $i++) {
        $noteCountAfter = Get-NoteCount $db
        if ($null -eq $noteCountAfter) { Start-Sleep -Milliseconds 300 }
    }
    if ($null -eq $noteCountAfter) {
        throw '升级后 notes.db 无法读取（node:sqlite 只读查询失败），数据保留无法确认'
    }
    if ($noteCountAfter -lt $noteCountBefore) {
        throw "升级后便笺条数变少：$noteCountBefore -> $noteCountAfter（升级丢失数据）"
    }
    $sizeAfter = (Get-Item -LiteralPath $db).Length
    Write-Output "升级后数据保留：$noteCountBefore -> $noteCountAfter 条便笺（notes.db $sizeBefore -> $sizeAfter 字节）"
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
