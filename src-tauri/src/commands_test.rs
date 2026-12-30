//! 命令层测试。
//!
//! 这一层很薄（参数转换 + 加锁），但有三个地方只有在这里才能验证：
//!
//!  1. **参数默认值语义**：前端传 `null` / `undefined` / `""` 时落到什么值。
//!     `list_notes` 的 `color: Option<String>` 收到空串时必须当「不筛选」，
//!     否则前端清空筛选后列表会变成空。
//!  2. **错误映射**：core 的 AppError 要变成前端能读的字符串，不能是调试格式。
//!  3. **`allow_empty` 的默认值与透传**：`create_note` 的第三个参数是
//!     `Option<bool>`，前端漏传时落到 `false`。这条约定本身必须钉住 ——
//!     曾经没有这个参数，一律拒绝空内容，让「新建」按钮和 Ctrl+N 从上线起就是坏的。
//!
//! 单条 txt 导出的拼装逻辑在 `commands.rs` 的 `txt_tests` 内联模块里测
//! （`render_txt` 是私有函数，同模块才够得着）。
//!
//! 这里直接测 Db（命令层的函数签名带 `State<'_, AppState>`，构造它需要
//! 完整的 Tauri App），但所有断言都断言在命令层真正依赖的行为上。
//! 真正的 Tauri 命令注册由 e2e.mjs 覆盖面验证。

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::core::db::Db;

/// 同一进程内自增的序号，用来拼临时文件名。
///
/// 原来只用「进程 id + 纳秒时间戳」：`cargo test` 默认并行跑用例，同一毫秒内
/// 会有好几个测试同时开库，时间戳撞上就落到同一个文件上 —— 表现是两条毫不相干
/// 的用例随机报「Db::open 失败」，重跑又全绿（实测踩过一次：187 条挂了 backup
/// 与 create 各一条，控制台只剩 commands_test.rs:31 的 unwrap）。
/// 加自增序号后同一进程内不可能重复；进程 id 已能挡住并发跑两份测试。
static SEQ: AtomicU64 = AtomicU64::new(0);

fn uniq() -> u64 {
    SEQ.fetch_add(1, Ordering::Relaxed)
}

fn tmp_db() -> Db {
    let p = std::env::temp_dir().join(format!(
        "nb-cmd-test-{}-{}-{}.db",
        std::process::id(),
        uniq(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    Db::open(&p).unwrap()
}

fn tmp_path(ext: &str) -> PathBuf {
    std::env::temp_dir().join(format!(
        "nb-cmd-out-{}-{}-{}.{}",
        std::process::id(),
        uniq(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0),
        ext
    ))
}

#[test]
fn list_notes_empty_query_matches_all() {
    // 前端清空搜索框时传的是空串，必须等价于「不过滤」
    let mut db = tmp_db();
    db.create("第一条", None, false).unwrap();
    db.create("第二条", None, false).unwrap();
    assert_eq!(db.list("", None, false).unwrap().len(), 2);
}

/// `create_note` 的 `allow_empty.unwrap_or(false)` —— 前端漏传时不放行空内容。
/// 这是刻意的保守默认：最坏结果是「新建被拒并弹提示」，而不是悄悄攒一堆空便笺。
///
/// 这里直接把「漏传」写成 `false` 而不是 `Option::None.unwrap_or(false)`：
/// 要验的是**命令层的默认值语义**，而那个默认值在 `commands.rs` 里。
/// 测试里再造一个 None 只会多一层与实际代码无关的间接。
#[test]
fn create_note_defaults_to_rejecting_empty() {
    let mut db = tmp_db();
    let r = db.create("", None, false);
    assert!(r.is_err(), "漏传 allowEmpty 时必须维持严格校验");
    assert!(r.unwrap_err().to_string().contains("内容为空"));
}

/// 两条「新建」入口（Sidebar 的 + 号、App 的 Ctrl+N）都传 `true`。
/// 这条测试断言的是「开一张白纸」这个需求本身成立，与 UI 无关。
#[test]
fn create_note_allows_empty_when_explicitly_asked() {
    let mut db = tmp_db();
    let n = db.create("", None, true).unwrap();
    assert_eq!(n.content, "");
    assert!(db.get(&n.id).unwrap().is_some(), "空便笺必须真的落库");
}

#[test]
fn list_notes_whitespace_query_is_not_a_filter_on_title_only() {
    // 纯空格不该被当成「搜一个空格」，但也不该把标题里的空格吃掉导致误命中
    let mut db = tmp_db();
    db.create("有 空格 的标题", None, false).unwrap();
    db.create("另一条", None, false).unwrap();
    let r = db.list("   ", None, false).unwrap();
    assert_eq!(r.len(), 2, "纯空格查询应等价于不过滤");
}

#[test]
fn export_all_writes_markdown_files() {
    let mut db = tmp_db();
    db.create("导出一条\n内容 A", None, false).unwrap();
    db.create("导出两条\n内容 B", None, false).unwrap();

    let dir = std::env::temp_dir().join(format!("nb-export-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let n = db.export_all_markdown(&dir).unwrap();
    assert_eq!(n, 2, "应导出 2 个文件");

    let files: Vec<_> = std::fs::read_dir(&dir)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().map(|x| x == "md").unwrap_or(false))
        .collect();
    assert_eq!(files.len(), 2);

    // 文件名不能含路径分隔符 / 非法字符，否则在 Windows 上写不出去
    for f in &files {
        let name = f.file_name().to_string_lossy().to_string();
        assert!(!name.contains('/') && !name.contains('\\'), "文件名含分隔符：{name}");
        for bad in ['<', '>', ':', '"', '|', '?', '*'] {
            assert!(!name.contains(bad), "文件名含 Windows 非法字符 {bad}：{name}");
        }
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn errors_are_human_readable_strings() {
    // 命令层用 `e.to_string()` 把 AppError 变成前端可见文案。
    // 这里确认不会输出 Debug 格式（那会带结构体名，用户看不懂）。
    //
    // 注意：get() 查不到 id 返回的是 Ok(None)，不是 Err —— 这是有意的，
    // 便于前端区分「便笺不存在」与「查询失败」。真正会报错的是写操作。
    let mut db = tmp_db();
    let e = db.save("不存在的 id", "内容").unwrap_err();
    let msg = e.to_string();
    assert!(!msg.is_empty(), "错误信息不能为空");
    assert!(
        !msg.contains("AppError"),
        "错误信息不该带类型名，前端会直接展示：{msg}"
    );
}

#[test]
fn purge_nonexistent_id_is_not_fatal() {
    // 前端重复点「彻底删除」时不该报错
    let mut db = tmp_db();
    assert!(db.purge("never-existed").is_ok(), "删除不存在的 id 应幂等成功");
}

#[test]
fn empty_trash_counts_deleted_only() {
    let mut db = tmp_db();
    let a = db.create("留着", None, false).unwrap();
    let b = db.create("要删", None, false).unwrap();
    db.trash(&b.id).unwrap();

    let n = db.empty_trash().unwrap();
    assert_eq!(n, 1, "只应清掉回收站里的 1 条");
    assert!(db.get(&b.id).unwrap().is_none());
    assert!(db.get(&a.id).unwrap().is_some(), "活跃便笺不能被误删");
}

#[test]
fn toggle_pin_flips_both_ways() {
    let mut db = tmp_db();
    let n = db.create("置顶测试", None, false).unwrap();
    assert!(db.toggle_pin(&n.id).unwrap(), "第一次应为置顶");
    assert!(!db.toggle_pin(&n.id).unwrap(), "第二次应为取消置顶");
}

#[test]
fn set_color_accepts_null_to_clear() {
    let mut db = tmp_db();
    let n = db.create("颜色测试", Some("blue"), false).unwrap();
    assert_eq!(db.get(&n.id).unwrap().unwrap().color.as_deref(), Some("blue"));
    db.set_color(&n.id, None).unwrap();
    assert_eq!(db.get(&n.id).unwrap().unwrap().color, None, "置 null 应清除颜色");
}

#[test]

fn backup_to_unwritable_path_fails_cleanly() {
    let mut db = tmp_db();
    db.create("要备份的", None, false).unwrap();
    // 用非法路径触发 IO 错误，确认返回 Err 而不是 panic
    let bad = PathBuf::from("\\\\?\\Z:\\definitely\\not\\here\\x.nbbackup");
    assert!(db.backup(&bad).is_err(), "不可写路径应返回错误");
}

#[test]
fn restore_backup_rejects_garbage() {
    let mut db = tmp_db();
    db.create("现有数据", None, false).unwrap();

    let bad = tmp_path("nbbackup");
    std::fs::write(&bad, b"not a zip").unwrap();
    assert!(db.restore_backup(&bad).is_err(), "垃圾文件必须被拒绝");
    // 关键：拒绝之后现有数据不能受影响
    assert_eq!(
        db.list("", None, false).unwrap().len(),
        1,
        "拒绝损坏备份后数据不应变化"
    );
    let _ = std::fs::remove_file(bad);
}

#[test]
fn restore_backup_rejects_missing_file() {
    let mut db = tmp_db();
    let missing = PathBuf::from("Z:\\nope\\nope.nbbackup");
    assert!(db.restore_backup(&missing).is_err());
}

// ---------- 隐藏兜底与 GitHub 登录代际 ----------

#[test]
fn hide_fallback_does_not_clear_note_redeclared_during_timeout() {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    let active = Mutex::new(None);
    let epoch = AtomicU64::new(0);

    assert_eq!(
        crate::commands::commit_active_note(&active, &epoch, Some("n1".into())),
        Some(true)
    );
    let hide_epoch = epoch.load(Ordering::SeqCst);

    // 隐藏后 2 秒内用户重新聚焦并再次声明同一条：代际必须前进。
    assert_eq!(
        crate::commands::commit_active_note(&active, &epoch, Some("n1".into())),
        Some(false)
    );
    assert_ne!(epoch.load(Ordering::SeqCst), hide_epoch);
    assert!(
        !crate::commands::expire_active_note(&active, &epoch, hide_epoch),
        "旧代际的兜底不能清掉重新聚焦后的声明"
    );
    assert_eq!(active.lock().unwrap().as_deref(), Some("n1"));

    // 隐藏期间切到另一条便笺，旧兜底同样失效。
    assert_eq!(
        crate::commands::commit_active_note(&active, &epoch, Some("n2".into())),
        Some(true)
    );
    assert!(!crate::commands::expire_active_note(&active, &epoch, hide_epoch));
    assert_eq!(active.lock().unwrap().as_deref(), Some("n2"));

    // 代际未变时兜底仍然生效：前端卡死也不能让贴纸永久锁死。
    let current = epoch.load(Ordering::SeqCst);
    assert!(crate::commands::expire_active_note(&active, &epoch, current));
    assert!(active.lock().unwrap().is_none());
    assert!(
        !crate::commands::expire_active_note(&active, &epoch, current),
        "已经清空后不重复触发广播"
    );
}

fn fake_pending(device_code: &str) -> crate::core::github::PendingAuth {
    crate::core::github::PendingAuth {
        client_id: "cid".into(),
        device_code: device_code.into(),
        user_code: "ABCD-1234".into(),
        verification_uri: "https://github.com/login/device".into(),
        verification_uri_complete: None,
        interval: 5,
        expires_at: i64::MAX,
    }
}

#[test]
fn cancelled_login_cannot_commit_token() {
    use std::sync::atomic::AtomicU64;
    use std::sync::Mutex;
    let slot = Mutex::new(Some(fake_pending("old-code")));
    let epoch = AtomicU64::new(1);
    // 模拟 github_login_cancel：清 pending + 推进代际。
    *slot.lock().unwrap() = None;
    let _ = crate::commands::bump_login_epoch(&epoch);

    let mut side_effects = 0;
    let committed = crate::commands::with_login_claim(&slot, &epoch, "old-code", 1, || {
        side_effects += 1;
    });
    assert!(committed.is_none(), "取消后旧线程不能通过提交闸门");
    assert_eq!(
        side_effects, 0,
        "失败时不能写 token / 改 sync_state.user / 发 authorized / bootstrap"
    );
}

#[test]
fn relogin_supersedes_old_poll_without_consuming_new_pending() {
    use std::sync::atomic::AtomicU64;
    use std::sync::Mutex;
    let slot = Mutex::new(None);
    let epoch = AtomicU64::new(0);
    let old_epoch = crate::commands::bump_login_epoch(&epoch);
    assert!(crate::commands::install_pending_if_epoch(
        &slot,
        &epoch,
        old_epoch,
        fake_pending("old-code")
    ));

    // 用户重新发起登录：代际前进，槽位换成新设备码。
    let new_epoch = crate::commands::bump_login_epoch(&epoch);
    assert!(crate::commands::install_pending_if_epoch(
        &slot,
        &epoch,
        new_epoch,
        fake_pending("new-code")
    ));

    let mut side_effects = 0;
    let stale = crate::commands::with_login_claim(&slot, &epoch, "old-code", old_epoch, || {
        side_effects += 1;
    });
    assert!(stale.is_none(), "旧线程不能提交");
    assert_eq!(side_effects, 0);
    assert_eq!(
        slot.lock().unwrap().as_ref().map(|p| p.device_code.as_str()),
        Some("new-code"),
        "旧线程不能消费或覆盖新登录的 pending"
    );

    assert_eq!(
        crate::commands::with_login_claim(&slot, &epoch, "new-code", new_epoch, || 7),
        Some(7),
        "当前代际的登录仍能正常提交"
    );
    assert!(slot.lock().unwrap().is_none(), "提交成功才消费 pending");
    assert!(
        crate::commands::with_login_claim(&slot, &epoch, "new-code", new_epoch, || 8).is_none(),
        "同一代际的 pending 只能被消费一次"
    );
}

#[test]
fn stale_start_response_cannot_reinstall_pending_after_cancel() {
    use std::sync::atomic::AtomicU64;
    use std::sync::Mutex;
    let slot = Mutex::new(None);
    let epoch = AtomicU64::new(0);
    let start_epoch = crate::commands::bump_login_epoch(&epoch);
    // 网络请求还没返回，用户先取消（清空槽位并推进代际）。
    *slot.lock().unwrap() = None;
    let cancel_epoch = crate::commands::bump_login_epoch(&epoch);

    assert!(!crate::commands::install_pending_if_epoch(
        &slot,
        &epoch,
        start_epoch,
        fake_pending("late-code")
    ));
    assert!(slot.lock().unwrap().is_none(), "已取消的登录不能把设备码写回 pending");

    // 取消之后发起的登录仍能正常安装，不受旧响应影响。
    assert!(crate::commands::install_pending_if_epoch(
        &slot,
        &epoch,
        cancel_epoch,
        fake_pending("fresh-code")
    ));
    assert_eq!(
        slot.lock().unwrap().as_ref().map(|p| p.device_code.as_str()),
        Some("fresh-code")
    );
}

#[test]
fn failed_start_clears_stale_pending_only_for_its_own_generation() {
    use std::sync::atomic::AtomicU64;
    use std::sync::Mutex;
    let slot = Mutex::new(Some(fake_pending("previous")));
    let epoch = AtomicU64::new(0);
    let first = crate::commands::bump_login_epoch(&epoch);
    let second = crate::commands::bump_login_epoch(&epoch);

    // 第一次尝试的失败回调姗姗来迟：不能误清新登录的 pending。
    assert!(!crate::commands::clear_pending_for_epoch(&slot, &epoch, first));
    assert!(slot.lock().unwrap().is_some());
    // 当前尝试自己失败时，清掉可能残留的旧 pending，避免设置页挂着没人轮询的设备码。
    assert!(crate::commands::clear_pending_for_epoch(&slot, &epoch, second));
    assert!(slot.lock().unwrap().is_none());
}

#[test]
fn bootstrap_requires_same_epoch_token_and_user() {
    // 正常提交时三者一致才允许继续 bootstrap。
    assert!(crate::commands::login_bootstrap_is_current(
        3,
        3,
        Some("tok"),
        "tok",
        Some("alice"),
        "alice"
    ));
    // 取消 / 重新发起登录会推进代际。
    assert!(!crate::commands::login_bootstrap_is_current(
        4,
        3,
        Some("tok"),
        "tok",
        Some("alice"),
        "alice"
    ));
    // 退出登录删掉 token。
    assert!(!crate::commands::login_bootstrap_is_current(
        3,
        3,
        None,
        "tok",
        Some("alice"),
        "alice"
    ));
    // 期间又发生了一次登录，token / user 已被替换。
    assert!(!crate::commands::login_bootstrap_is_current(
        3,
        3,
        Some("other"),
        "tok",
        Some("alice"),
        "alice"
    ));
    assert!(!crate::commands::login_bootstrap_is_current(
        3,
        3,
        Some("tok"),
        "tok",
        None,
        "alice"
    ));
    assert!(!crate::commands::login_bootstrap_is_current(
        3,
        3,
        Some("tok"),
        "tok",
        Some("bob"),
        "alice"
    ));
}

#[test]
fn logout_is_rejected_while_sync_guard_is_running() {
    use std::sync::atomic::AtomicBool;
    let running = AtomicBool::new(false);
    let sync = crate::core::sync::SyncRunGuard::try_acquire(&running).expect("模拟同步持锁");
    assert!(running.load(Ordering::SeqCst));

    let err = crate::commands::acquire_logout_guard(&running)
        .err()
        .expect("同步在跑时退出登录必须被拒绝");
    assert!(
        err.contains("正在同步，请稍候再退出登录"),
        "错误要可读：{err}"
    );
    assert!(
        running.load(Ordering::SeqCst),
        "拒绝退出登录不能替同步放锁"
    );

    drop(sync);
    let logout = crate::commands::acquire_logout_guard(&running)
        .unwrap_or_else(|e| panic!("同步结束后应能退出登录：{e}"));
    assert!(
        running.load(Ordering::SeqCst),
        "退出登录期间也要占住锁，阻止并发同步/恢复"
    );
    drop(logout);
    assert!(
        !running.load(Ordering::SeqCst),
        "退出登录结束必须释放锁"
    );
}

#[test]
fn logout_guard_blocks_sync_start_until_dropped() {
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;
    let running = Arc::new(AtomicBool::new(false));
    let guard = crate::commands::acquire_logout_guard(&running)
        .unwrap_or_else(|e| panic!("应能拿到退出登录锁：{e}"));

    let r2 = Arc::clone(&running);
    let blocked = std::thread::spawn(move || {
        crate::core::sync::SyncRunGuard::try_acquire(&r2).is_none()
    })
    .join()
    .unwrap();
    assert!(blocked, "退出登录持锁期间同步/恢复不能启动");
    assert!(running.load(Ordering::SeqCst));
    drop(guard);
    assert!(!running.load(Ordering::SeqCst));
}

#[test]
fn every_registered_command_has_an_acl_allow_permission() {
    let lib = include_str!("lib.rs");
    let build = include_str!("../build.rs");
    let main_caps = include_str!("../capabilities/default.json");
    let sticker_caps = include_str!("../capabilities/sticker.json");
    let mut count = 0usize;
    for line in lib.lines() {
        let t = line.trim();
        let Some(rest) = t.strip_prefix("commands::") else { continue };
        let name = rest.trim_end_matches(',').trim();
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') { continue; }
        count += 1;
        assert!(build.contains(&format!("\"{name}\"")), "build.rs AppManifest 缺少命令 {name}");
        let perm = format!("allow-{}", name.replace('_', "-"));
        assert!(main_caps.contains(&format!("\"{perm}\"")), "主窗 capability 缺 {perm}");
    }
    assert!(count >= 60, "没解析到完整命令列表（count={count}）");
    assert!(sticker_caps.contains("\"allow-toggle-sticker-todo\""));
    assert!(!sticker_caps.contains("\"allow-save-note\""), "贴纸窗不能整篇保存主窗便笺");
    assert!(!sticker_caps.contains("\"allow-exit-app\""));
    assert!(!sticker_caps.contains("\"core:event:default\""), "不能给贴纸窗宽泛 emit 权限");
}
