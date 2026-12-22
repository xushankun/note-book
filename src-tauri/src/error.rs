use std::fmt;

/// 应用统一错误类型。前端只看到 message 字符串，
/// 但保留分类以便日志区分「用户态错误」与「系统故障」。
#[derive(Debug)]
pub enum AppError {
    Db(String),
    Io(String),
    NotFound(String),
    Invalid(String),
    /// 外部服务（GitHub）返回的用户可读错误，文案已经组织好，不再加前缀。
    External(String),
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AppError::Db(m) => write!(f, "数据库操作失败：{m}"),
            AppError::Io(m) => write!(f, "文件操作失败：{m}"),
            AppError::NotFound(m) => write!(f, "未找到：{m}"),
            AppError::Invalid(m) => write!(f, "参数不合法：{m}"),
            AppError::External(m) => write!(f, "{m}"),
        }
    }
}

impl std::error::Error for AppError {}

impl From<rusqlite::Error> for AppError {
    fn from(e: rusqlite::Error) -> Self {
        AppError::Db(e.to_string())
    }
}

impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError::Io(e.to_string())
    }
}

impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::Io(format!("JSON 解析失败：{e}"))
    }
}

/// 备份/恢复用 zip 封装，压缩层失败统一归到文件操作。
impl From<zip::result::ZipError> for AppError {
    fn from(e: zip::result::ZipError) -> Self {
        AppError::Io(format!("压缩包操作失败：{e}"))
    }
}

impl From<AppError> for String {
    fn from(e: AppError) -> Self {
        e.to_string()
    }
}

pub type AppResult<T> = Result<T, AppError>;
