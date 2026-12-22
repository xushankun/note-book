//! 把设备码写进 Windows 剪贴板。
//!
//! 为什么不用前端的 navigator.clipboard：WebView2 里异步回调后可能已失去用户激活，
//! 写入会被静默拒绝；而登录码必须"点一下登录就已复制好"。
//! 直接用 Win32 剪贴板 API，不依赖窗口焦点。

use crate::error::AppResult;

#[cfg(windows)]
pub fn set_text(text: &str) -> AppResult<()> {
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock};

    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;

    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = wide.len() * std::mem::size_of::<u16>();
    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return Err(crate::error::AppError::Io("打开剪贴板失败".into()));
        }
        let result = (|| -> AppResult<()> {
            let _ = EmptyClipboard();
            let handle = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if handle.is_null() {
                return Err(crate::error::AppError::Io("分配剪贴板内存失败".into()));
            }
            let ptr = GlobalLock(handle) as *mut u16;
            if ptr.is_null() {
                return Err(crate::error::AppError::Io("锁定剪贴板内存失败".into()));
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
            let _ = GlobalUnlock(handle);
            if SetClipboardData(CF_UNICODETEXT, handle).is_null() {
                return Err(crate::error::AppError::Io("写入剪贴板失败".into()));
            }
            Ok(())
        })();
        CloseClipboard();
        result
    }
}

#[cfg(not(windows))]
pub fn set_text(_text: &str) -> AppResult<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 写入后再读回来，确认真的进了剪贴板。
    /// 会短暂改动剪贴板内容 —— 所以用带时间戳的唯一文本，测试后不恢复。
    #[test]
    #[cfg(windows)]
    fn writes_unicode_text_to_clipboard() {
        use windows_sys::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
        use windows_sys::Win32::System::Memory::{GlobalLock, GlobalUnlock};

        let text = format!("NB-CODE-{}", chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0));
        set_text(&text).unwrap();
        unsafe {
            assert_ne!(OpenClipboard(std::ptr::null_mut()), 0);
            let handle = GetClipboardData(13);
            assert!(!handle.is_null());
            let ptr = GlobalLock(handle) as *const u16;
            assert!(!ptr.is_null());
            let mut len = 0usize;
            while *ptr.add(len) != 0 {
                len += 1;
            }
            let got = String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len));
            let _ = GlobalUnlock(handle);
            CloseClipboard();
            assert_eq!(got, text);
        }
    }
}