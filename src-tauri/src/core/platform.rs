//! Windows 系统调用统一入口。
//!
//! 所有平台相关代码集中在此，用 cfg 保护并提供可编译兜底分支。
//! 这里只做两类事：清理遗留的开机自启项（注册表 HKCU）与在资源管理器中显示路径。

use crate::error::{AppError, AppResult};

/// 开机自启的注册表键名（HKCU\Software\Microsoft\Windows\CurrentVersion\Run）。
#[cfg(target_os = "windows")]
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const RUN_VALUE: &str = "NotesBook";

/// 删除遗留的开机自启项。
///
/// **这个函数只删不写**（v0.4.1 起）。开机自启已从功能里移除，但老版本
/// 勾过的机器注册表里还留着 `HKCU\...\Run\NotesBook`，卸载或升级后仍在
/// 偷偷自启 —— 那是一个界面上已经找不到、却还生效的设置，比没有更糟。
/// 所以每次保存设置都顺手清一次，不留切换开关。
///
/// 删 `HKCU` 而非 `HKLM`：per-user 安装没有管理员权限，也从没写过 HKLM。
///
/// **用 winreg 直接调 API，不 shell out 到 `reg.exe`**。
/// 原来的实现调 reg.exe，实测在装了安全软件的机器上会返回
/// `os error 5 拒绝访问` —— 安全软件把 reg.exe 拉黑后连执行都做不到，
/// 和「有没有权限写这个键」根本不是一回事。直接调 RegDeleteValue
/// 走的是进程自己已有的权限，绕开了整条命令执行链。
#[cfg(target_os = "windows")]
pub fn clear_autostart() -> AppResult<()> {
    use winreg::enums::{HKEY_CURRENT_USER, KEY_ALL_ACCESS};
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);

    // 键或值不存在属于正常情况（本来就没开过），不算失败。
    let key = match hkcu.open_subkey_with_flags(RUN_KEY, KEY_ALL_ACCESS) {
        Ok(k) => k,
        Err(_) => return Ok(()),
    };
    match key.delete_value(RUN_VALUE) {
        Ok(()) => Ok(()),
        // ERROR_FILE_NOT_FOUND (2)：值不存在，视为已清理
        Err(e) if e.raw_os_error() == Some(2) => Ok(()),
        Err(e) => Err(map_reg_error(e, "删除自启项")),
    }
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
                    若公司电脑启用了组策略，该注册表项可能被管理员锁定。"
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
pub fn clear_autostart() -> AppResult<()> {
    // 非 Windows 上压根不会写出这个键，无事可做，也就不该报错：
    // 它现在是「顺手清理」，失败会让设置保存带一条没有可操作性的警告。
    Ok(())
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
