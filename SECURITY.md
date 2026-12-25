# 安全策略

## 报告安全问题

请不要在公开 Issue 里贴出漏洞细节、利用代码或个人数据。

请通过本仓库的 **Security → Report a vulnerability** 私下报告（GitHub Private Vulnerability Reporting）。
报告里尽量写清版本、复现步骤、影响和可能的修复方向。项目只有一个人维护，会尽量在 7 天内确认收到。

## 支持范围

只支持最新发布的正式版本；旧版本的问题请先确认在新版是否仍能复现。

## 主要信任边界

- 便笺默认只存本地；只有主动检查更新或启用 GitHub 同步时才会联网。
- 更新包必须通过内置 minisign 公钥验签；`.sig` 和安装包一起发布在 GitHub Release。
- GitHub 登录 token 只存 Windows 凭据管理器，不进入便笺库、设置、备份或导出。
- 同步仓库里的 `notes-book/notes.json` 与 `settings.json` 是明文，不是端到端加密。
- Windows 安装包没有 Authenticode 签名（首次运行会有 SmartScreen 提示）。这是已知限制，不属于安全问题。
- 已知的纵深防御缺口（`--no-sandbox`、未按窗口限制自定义命令等）已在 README「安全」一节列明；带了明确前提的已知取舍不当作新漏洞。
