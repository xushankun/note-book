# -*- coding: utf-8 -*-
"""单实例 + 关窗进托盘。

这是 CDP 结构上测不到的一段：它不发生在页面里，而发生在窗口与进程层。
开发时几乎不会踩到（IDE 里永远只跑一个实例、也从不点 ×），装机后才会暴露。
"""

import os
import subprocess


def test_close_to_tray_then_second_launch_brings_it_back(ctx):
    app = ctx.app

    win = app.wait_window(40)
    ctx.check(win is not None, "启动后出现主窗", "等了 40s 仍没有可见的顶层窗口" if not win else win["title"])
    if not win:
        return

    ctx.check(
        len(app.main_windows()) == 1,
        "只有 1 个主窗",
        f"实际 {len(app.main_windows())} 个",
    )

    # ---- 关窗进托盘 ----
    # 走 WM_CLOSE，与用户点标题栏 × 完全同一条路径。不能直接调
    # hide_main_window：那会绕过 CloseRequested 里「先落盘再放开贴纸写权」
    # 的逻辑，测到的只是 hide() 本身。
    app.close_to_tray()
    ctx.check(app.wait_no_window(10) is not None, "点 × 后主窗收起（可见窗口消失）")
    ctx.check(app.alive(), "收起后进程仍然驻留（不是退出应用）")

    # ---- 二次启动：必须唤回已有窗口，而不是再开一个 ----
    env = dict(os.environ)
    env["NOTESBOOK_DATA_DIR"] = app.data_dir
    env.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)
    second = subprocess.Popen(
        [app.exe], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    try:
        code = second.wait(20)
        exited = True
    except subprocess.TimeoutExpired:
        code = None
        exited = False
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(second.pid)], capture_output=True, check=False
        )

    ctx.check(
        exited,
        "第二次启动的进程在 20s 内自行退出",
        "没有退出说明单实例守卫没生效（会留下两个实例抢同一个库）"
        if not exited
        else f"退出码 {code}",
    )

    back = app.wait_window(15)
    ctx.check(
        back is not None,
        "二次启动把已收起的窗口唤回（不是开一个新的）",
        "窗口没有重新出现" if not back else "已重新可见",
    )
    ctx.check(
        len(app.main_windows()) == 1,
        "唤回后仍然只有 1 个主窗",
        f"实际 {len(app.main_windows())} 个",
    )
    ctx.check(
        app.alive() and second.pid != app.proc.pid,
        "被唤回的是原来那个实例（pid 未变）",
        f"原 pid={app.proc.pid}，第二次 pid={second.pid}",
    )
