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
#[cfg(target_os = "windows")]
pub fn set_autostart(enable: bool) -> AppResult<()> {
    use std::process::Command;

    // 用 reg.exe 而非 winreg crate：少一个依赖，行为等价且可审计。
    let exe = std::env::current_exe()
        .map_err(|e| AppError::Io(format!("取当前程序路径失败：{e}")))?;
    let exe = exe.display().to_string();

    let mut cmd = Command::new("reg");
    crate::core::platform::hide_window(&mut cmd);

    if enable {
        cmd.args([
            "add",
            &format!("HKCU\\{RUN_KEY}"),
            "/v",
            RUN_VALUE,
            "/t",
            "REG_SZ",
            "/d",
            &format!("\"{exe}\" --silent"),
            "/f",
        ]);
    } else {
        cmd.args([
            "delete",
            &format!("HKCU\\{RUN_KEY}"),
            "/v",
            RUN_VALUE,
            "/f",
        ]);
    }

    let out = cmd
        .output()
        .map_err(|e| AppError::Io(format!("调用 reg.exe 失败：{e}")))?;

    // 关闭自启时，键值不存在会返回非 0 —— 这属于正常情况，不算失败。
    if !out.status.success() && enable {
        let msg = String::from_utf8_lossy(&out.stderr).to_string();
        return Err(AppError::Io(format!("写入注册表失败：{msg}")));
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
pub fn set_autostart(_enable: bool) -> AppResult<()> {
    Err(AppError::Invalid("开机自启仅支持 Windows".into()))
}

/// 查询当前是否已设为开机自启。
#[cfg(target_os = "windows")]
#[allow(dead_code)]
pub fn is_autostart_enabled() -> bool {
    use std::process::Command;
    let mut cmd = Command::new("reg");
    crate::core::platform::hide_window(&mut cmd);
    let out = cmd
        .args(["query", &format!("HKCU\\{RUN_KEY}"), "/v", RUN_VALUE])
        .output();
    match out {
        Ok(o) => o.status.success(),
        Err(_) => false,
    }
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
