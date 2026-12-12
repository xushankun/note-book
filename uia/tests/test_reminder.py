# -*- coding: utf-8 -*-
"""提醒到点：到时间后必须真的被「消费」掉，而不是永远留在库里。

这条链路的分支最多、也最不容易被现有测试碰到：
  前端每 20s 轮询 due_reminders → 判定（超时 ≤30 分钟补发 / >30 分钟记 missed）
  → 发系统通知（失败降级为应用内 toast）→ mark_reminder(fired) + 托盘闪烁

Rust 单测覆盖的是 due_reminders 的时间边界、lib 单测覆盖的是判定函数，
**中间那段「轮询定时器真的在转、真的把状态写回去」没有任何测试**。
定时器停转的典型症状是：提醒永远停在 pending，界面上什么都不发生，
不报错、不崩溃 —— 用户只会以为「提醒功能坏了」，而日志里一片干净。

夹具为什么直接写库：要验的是「到点之后」，不是「怎么设的」。
用 UI 设一次提醒需要先定位到某条便笺、打开日期选择、选时间，
那些细节由现有 CDP 脚本负责；这里只把「到点」这个状态造出来，
走的 UPDATE 与 set_reminder 命令完全相同（remind_at + remind_state='pending'）。
"""

import os
import sqlite3
import time


def _connect(path):
    # WAL 下应用持有长连接，这里用较长 timeout 等锁；抢不到就如实报错，
    # 不做重试循环 —— 重试会把「锁竞争」这种真问题掩盖成偶发失败。
    return sqlite3.connect(path, timeout=10)


def test_due_reminder_is_consumed(ctx):
    from pages.app import wait_until

    app = ctx.app
    ctx.check(app.wait_window(40) is not None, "启动后出现主窗")
    if not app.main_window():
        return

    db_path = app.db_path()
    ctx.check(
        wait_until(lambda: os.path.exists(db_path), 15) is not None,
        "数据库文件已创建",
        db_path,
    )

    # 等种子数据落库（首启会写 6 条示例便笺；空库时没有可挂提醒的对象）
    def pick_note():
        try:
            with _connect(db_path) as c:
                row = c.execute(
                    "SELECT id FROM notes WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1"
                ).fetchone()
                return row[0] if row else None
        except sqlite3.Error:
            return None

    note_id = wait_until(pick_note, 20)
    ctx.check(note_id is not None, "库里有可挂提醒的便笺", f"id={note_id}")
    if not note_id:
        return

    due_at = int(time.time() * 1000) + 1500
    with _connect(db_path) as c:
        c.execute(
            "UPDATE notes SET remind_at = ?, remind_state = 'pending' WHERE id = ?",
            (due_at, note_id),
        )
        c.commit()

    def state():
        try:
            with _connect(db_path) as c:
                row = c.execute(
                    "SELECT remind_state, remind_at FROM notes WHERE id = ?", (note_id,)
                ).fetchone()
                return row
        except sqlite3.Error:
            return None

    ctx.check(
        state() is not None and state()[0] == "pending",
        "夹具就位：提醒处于 pending",
        str(state()),
    )

    # 轮询间隔 20s（TICK_MS），最坏情况要等满一个周期；再留余量。
    got = wait_until(lambda: (state() or (None,))[0] == "fired", 35, interval=0.5)
    final = state()
    ctx.check(
        got is not None,
        "到点后状态从 pending 变成 fired（轮询定时器真的在转）",
        f"最终 {final}（35s 内没变化说明轮询停了）",
    )
    ctx.check(
        final is not None and final[1] is None,
        "触发后 remind_at 被清空（不会反复提醒）",
        f"remind_at={final[1] if final else 'N/A'}",
    )
    ctx.check(
        final is not None and final[0] != "missed",
        "迟到不到 30 秒，不该走「已错过」分支",
        f"state={final[0] if final else 'N/A'}",
    )
    ctx.check(app.alive(), "处理完提醒后应用仍正常驻留")
