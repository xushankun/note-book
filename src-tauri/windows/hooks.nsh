; 安装完成后的收尾：把应用拉起来。
;
; ── 这里解决的是什么问题 ────────────────────────────────────────────
;
; 更新流程是「应用启动安装器 → 应用退出 → 安装器原地覆盖 exe」。
; 装完之后由谁把应用拉起来？
;
; 之前两个版本的答案是「调用方传 /R」。但调用方是**旧版本的应用** ——
; 于是修好这件事的版本永远用不上这次修复，只能等下一次升级。
; 实际翻车就是这样：v0.1.6 写了 /R，但升到 v0.1.6 的那一次是 v0.1.5
; 在调用，v0.1.5 不知道 /R，用户点完更新应用就没了。
;
; 现在的答案：**安装器自己负责**。谁装的谁拉起来。
; 安装器永远是刚下载的那个版本，不含历史包袱，代际依赖从根上断掉。
;
; ── 为什么不做成开关 ────────────────────────────────────────────
;
; 想过用注册表存一个「装完要不要重启」的偏好，最后没做：
; 多一份状态就多一处可能不一致，而真实需求只有一句话 ——
; 「点完立即更新，装好了自己回来」。
; 唯一会用 /S 静默安装的人就是我们自己的更新器，没有别人需要关掉它。
; 等真出现「不想被弹窗」的场景再加开关，那时也知道该按什么条件判断。
;
; ── 通道判据 ────────────────────────────────────────────────────
;
; 和 Tauri 自己 `.onInstSuccess` 里的判断逐字一致：
;   被动（/P，有进度条）或静默（/S）→ 没有「完成」页面可点，得替用户拉起来
;   图形向导 → 有「运行应用」勾选框，用户自己会勾，别抢
;
; 之所以要跟它一模一样，不是抄得省事：万一将来我们自己传了 /R，
; 两条路径的判断一致才不会同时拉起两个进程。
;
; ── ${__FILEDIR__} 的坑 ─────────────────────────────────────────
;
; 宏体会被展开进生成的 nsi 脚本，那时 ${__FILEDIR__} 指向**生成脚本**的目录，
; 不是本文件所在目录。这里没用到相对路径所以无碍；但以后若要在宏里
; include 同目录文件，必须在宏外用 !define 先钉住路径。

!macro NSIS_HOOK_POSTINSTALL
  ${If} $PassiveMode = 1
  ${OrIf} ${Silent}
    DetailPrint "Relaunching $INSTDIR\${MAINBINARYNAME}.exe"
    nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
  ${EndIf}
!macroend

; Tauri 卸载器的「删除应用程序数据」只会删 $LOCALAPPDATA\${BUNDLEID}
; （com.shankun.notesbook，WebView2 缓存目录）。真实便笺库在
; %LOCALAPPDATA%\NotesBook（core::db::data_dir）：不补这个钩子，用户勾选后
; 以为清干净了，notes.db 却还在。
; 只在该勾选项被选中且不是升级卸载（/UPDATE）时执行。Windows 凭据管理器里的
; notes-book:github-token 不在目录内，按 README 的卸载说明单独提醒。
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    SetShellVarContext current
    RMDir /r "$LOCALAPPDATA\NotesBook"
  ${EndIf}
!macroend
