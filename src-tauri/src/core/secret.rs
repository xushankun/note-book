//! GitHub token 的存取：只放 Windows 凭据管理器。
//!
//! 不落 SQLite / settings / 导出 / 同步仓库 —— 这些地方都会被备份、导出或上传。
//! 用系统凭据管理器而不是自己加密：加密密钥也得找地方放，绕一圈还是同一个问题。

use crate::error::{AppError, AppResult};

#[cfg(windows)]
const TARGET: &str = "notes-book:github-token";

#[cfg(windows)]
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn write_at(target: &str, secret: &str) -> AppResult<()> {
    use windows_sys::Win32::Foundation::{GetLastError, FILETIME};
    use windows_sys::Win32::Security::Credentials::{
        CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    let mut target_w = wide(target);
    let mut user_w = wide("notes-book");
    let mut blob = secret.as_bytes().to_vec();
    let cred = CREDENTIALW {
        Flags: 0,
        Type: CRED_TYPE_GENERIC,
        TargetName: target_w.as_mut_ptr(),
        Comment: std::ptr::null_mut(),
        LastWritten: FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        },
        CredentialBlobSize: blob.len() as u32,
        CredentialBlob: blob.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        AttributeCount: 0,
        Attributes: std::ptr::null_mut(),
        TargetAlias: std::ptr::null_mut(),
        UserName: user_w.as_mut_ptr(),
    };
    // SAFETY: 指针指向本函数栈上的有效缓冲区，调用期间不释放。
    let ok = unsafe { CredWriteW(&cred, 0) };
    if ok == 0 {
        let code = unsafe { GetLastError() };
        return Err(AppError::Io(format!(
            "写入 Windows 凭据管理器失败（错误码 {code}）"
        )));
    }
    Ok(())
}

#[cfg(windows)]
fn read_at(target: &str) -> AppResult<Option<String>> {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    use windows_sys::Win32::Security::Credentials::{CredFree, CredReadW, CRED_TYPE_GENERIC};

    let target_w = wide(target);
    let mut pcred: *mut windows_sys::Win32::Security::Credentials::CREDENTIALW =
        std::ptr::null_mut();
    let ok = unsafe { CredReadW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0, &mut pcred) };
    if ok == 0 {
        let code = unsafe { GetLastError() };
        if code == ERROR_NOT_FOUND {
            return Ok(None);
        }
        return Err(AppError::Io(format!(
            "读取 Windows 凭据管理器失败（错误码 {code}）"
        )));
    }
    // SAFETY: CredReadW 成功时 pcred 指向系统分配的结构，读完用 CredFree 释放。
    let result = unsafe {
        let cred = &*pcred;
        let bytes = if cred.CredentialBlobSize == 0 {
            Vec::new()
        } else {
            std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize).to_vec()
        };
        String::from_utf8(bytes).map_err(|_| AppError::Io("GitHub 凭据不是合法 UTF-8".into()))
    };
    unsafe { CredFree(pcred as *const core::ffi::c_void) };
    result.map(Some)
}

#[cfg(windows)]
fn delete_at(target: &str) -> AppResult<()> {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    use windows_sys::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};

    let target_w = wide(target);
    let ok = unsafe { CredDeleteW(target_w.as_ptr(), CRED_TYPE_GENERIC, 0) };
    if ok == 0 {
        let code = unsafe { GetLastError() };
        if code != ERROR_NOT_FOUND {
            return Err(AppError::Io(format!(
                "删除 Windows 凭据失败（错误码 {code}）"
            )));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn write_at(_target: &str, _secret: &str) -> AppResult<()> {
    Err(AppError::Io("仅支持 Windows 凭据管理器".into()))
}

#[cfg(not(windows))]
fn read_at(_target: &str) -> AppResult<Option<String>> {
    Ok(None)
}

#[cfg(not(windows))]
fn delete_at(_target: &str) -> AppResult<()> {
    Ok(())
}

/// 保存 GitHub token（覆盖旧值）。
pub fn save_token(token: &str) -> AppResult<()> {
    write_at(TARGET, token)
}

/// 读取 GitHub token。未登录返回 None。
pub fn load_token() -> AppResult<Option<String>> {
    read_at(TARGET)
}

/// 删除 GitHub token。本来就没有时也算成功。
pub fn delete_token() -> AppResult<()> {
    delete_at(TARGET)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试必须用自己的 target：固定 target 会把真实用户的 token 覆盖掉。
    fn test_target(tag: &str) -> String {
        format!(
            "notes-book-test:{tag}:{}:{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        )
    }

    #[test]
    fn roundtrip_and_overwrite() {
        let t = test_target("roundtrip");
        assert_eq!(read_at(&t).unwrap(), None, "不存在的凭据应返回 None");
        write_at(&t, "gho_first").unwrap();
        assert_eq!(read_at(&t).unwrap().as_deref(), Some("gho_first"));
        write_at(&t, "gho_second").unwrap();
        assert_eq!(read_at(&t).unwrap().as_deref(), Some("gho_second"));
        delete_at(&t).unwrap();
        assert_eq!(read_at(&t).unwrap(), None);
        // 再删一次不应报错
        delete_at(&t).unwrap();
    }

    #[test]
    fn unicode_and_empty_secret() {
        let t = test_target("unicode");
        write_at(&t, "令牌-🍜").unwrap();
        assert_eq!(read_at(&t).unwrap().as_deref(), Some("令牌-🍜"));
        write_at(&t, "").unwrap();
        assert_eq!(read_at(&t).unwrap().as_deref(), Some(""));
        delete_at(&t).unwrap();
    }
}
