//! Windows 系统调用统一入口。
//!
//! 所有平台相关代码集中在此，用 cfg 保护并提供可编译兜底分支。
//! 这里只做两类事：开机自启（注册表 HKCU）与在资源管理器中显示路径。

use crate::error::{AppError, AppResult};

/// 开机自启的注册表键名（HKCU\Software\Microsoft\Windows\CurrentVersion\Run）。
#[cfg(target_os = "windows")]
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const RUN_VALUE: &str = "NotesBook";

/// 设置开机自启。
///
/// 写入 HKCU 而非 HKLM：**不需要管理员权限**，不会触发 UAC。
/// 这也是 per-user 安装的前提——受限账户也能用。
///
/// 命令行带 `--silent`：注册表 Run 项不带参数时，开机后应用会正常
/// 显示主窗口，直接盖在用户刚登录的桌面上。带 --silent 后
/// `tray::restore_window` 会把它当成「只驻留托盘」，窗口不出现。
///
/// **用 winreg 直接写 API，不再 shell out 到 `reg.exe`**。
/// 原来的实现调 reg.exe，实测在装了安全软件的机器上会返回
/// `os error 5 拒绝访问`——安全软件把 reg.exe 拉黑后连执行都做不到，
/// 和「有没有权限写这个键」根本不是一回事。直接调 RegSetValueEx
/// 走的是进程自己已有的权限，绕开了整条命令执行链。
#[cfg(target_os = "windows")]
pub fn set_autostart(enable: bool) -> AppResult<()> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_ALL_ACCESS};
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    if enable {
        let exe = std::env::current_exe()
            .map_err(|e| AppError::Io(format!("取当前程序路径失败：{e}")))?;
        // 路径可能含空格（%LOCALAPPDATA%\便笺\notes-book.exe 中文+空格都可能），
        // 必须加引号；--silent 让登录后只驻留托盘不弹窗。
        let value = format!("\"{}\" --silent", exe.display());

        let (key, _) = hkcu
            .create_subkey(RUN_KEY)
            .map_err(|e| map_reg_error(e, "打开自启注册表键"))?;
        key.set_value(RUN_VALUE, &value)
            .map_err(|e| map_reg_error(e, "写入自启项"))?;
    } else {
        // 键或值不存在属于正常情况（本来就没开），不算失败。
        let key = match hkcu.open_subkey_with_flags(RUN_KEY, KEY_ALL_ACCESS) {
            Ok(k) => k,
            Err(_) => return Ok(()),
        };
        match key.delete_value(RUN_VALUE) {
            Ok(()) => {}
            // ERROR_FILE_NOT_FOUND (2)：值不存在，视为已关闭
            Err(e) if e.raw_os_error() == Some(2) => {}
            Err(e) => return Err(map_reg_error(e, "删除自启项")),
        }
    }

    Ok(())
}

/// 把 Windows 错误码翻译成用户能看懂的一句话。
///
/// 只说「拒绝访问」用户没法判断该找谁：被组策略锁了和被安全软件挡了，
/// 处置方式完全不同。这里把两种常见情形分开说清楚。
#[cfg(target_os = "windows")]
fn map_reg_error(e: std::io::Error, action: &str) -> AppError {
    let hint = match e.raw_os_error() {
        // ERROR_ACCESS_DENIED
        Some(5) => "被系统策略或安全软件拦截。请把本程序加入安全软件信任区后重试；\
                    若公司电脑启用了组策略，开机自启可能被管理员禁用。"
            .to_string(),
        _ => String::new(),
    };
    if hint.is_empty() {
        AppError::Io(format!("{action}失败：{e}"))
    } else {
        AppError::Io(format!("{action}失败：{e}。{hint}"))
    }
}

#[cfg(not(target_os = "windows"))]
pub fn set_autostart(_enable: bool) -> AppResult<()> {
    Err(AppError::Invalid("开机自启仅支持 Windows".into()))
}

/// 查询当前是否已设为开机自启。
///
/// 同样走 winreg：查询和写入必须用同一套通道，否则会出现
/// 「写成功但读不到」的假阴性——写入绕开了被拉黑的 reg.exe，
/// 查询却还在靠它，页面自然显示成没开启。
///
/// 读不到一律按「未开启」处理：这个函数只用于回显开关状态，
/// 报错没有可操作性，没必要把用户拖进一个没人能处理的弹窗。
#[cfg(target_os = "windows")]
#[allow(dead_code)]
pub fn is_autostart_enabled() -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = match hkcu.open_subkey(RUN_KEY) {
        Ok(k) => k,
        Err(_) => return false,
    };
    // 只判断值存不存在，不校验内容：用户可能手工改过命令行，
    // 那也是「开着」，不该因为路径对不上就显示成关闭。
    key.get_value::<String, _>(RUN_VALUE).is_ok()
}

#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
pub fn is_autostart_enabled() -> bool {
    false
}

/// 在资源管理器中打开并选中文件。
#[cfg(target_os = "windows")]
pub fn reveal_in_explorer(path: &str) -> AppResult<()> {
    use std::process::Command;
    let mut cmd = Command::new("explorer");
    // explorer 不接受 CREATE_NO_WINDOW，它会自己决定是否复用已有窗口。
    cmd.arg(format!("/select,{path}"));
    cmd.spawn()
        .map_err(|e| AppError::Io(format!("打开资源管理器失败：{e}")))?;
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn reveal_in_explorer(_path: &str) -> AppResult<()> {
    Err(AppError::Invalid("仅支持 Windows".into()))
}

/// 给子进程加 CREATE_NO_WINDOW，避免闪黑框。
#[cfg(target_os = "windows")]
pub fn hide_window(cmd: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(target_os = "windows"))]
pub fn hide_window(_cmd: &mut std::process::Command) {}
