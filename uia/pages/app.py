# -*- coding: utf-8 -*-
"""被测应用的最小页对象：启动、等主窗、枚举窗口、关窗、退出。

为什么是 ctypes 而不是 pywinauto
--------------------------------
pywinauto 是这类验收的首选（UIA 后端，能拿到 AutomationId 与控件树）。
但这条链路的价值在于「每次都能跑」：本机 pip 取不到包（没有可用索引），
CI 的 runner 上也一样要额外装一轮。而这一层要断言的只有三件事 ——
主窗在不在、可见不可见、进程退没退 —— 这三件都有一对一的原生 API，
不需要控件树。所以这里只用标准库 + ctypes 调 Win32，零依赖、离线可跑。

页面内容层（DOM、文案、布局）仍然由 `.shots/` 那套 CDP 脚本覆盖；
这一层只补 CDP 结构上看不见的东西：窗口、托盘、进程生命周期。

硬约束（与仓库其它测试一致）：
  - 数据一律走 NOTESBOOK_DATA_DIR 隔离，绝不碰 %LOCALAPPDATA%\\NotesBook。
  - 只杀自己启动的那个 pid 的整棵树，绝不按进程名杀 —— 按名杀会把用户
    正在使用的正式版一起带走，未保存的正文就丢了。
"""

import ctypes
import os
import subprocess
import time
from ctypes import wintypes

user32 = ctypes.WinDLL("user32", use_last_error=True)

WM_CLOSE = 0x0010

# 主窗的判定下限：Tauri 会顺带创建一些极小的辅助窗（托盘消息窗、
# WebView2 的隐形窗口）。不看尺寸就会把它们当主窗，断言全乱。
MIN_W, MIN_H = 300, 200


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

# 必须声明 argtypes/restype：不声明时 ctypes 按 C int（32 位）传参，
# x64 下 HWND 会被截断成低 32 位 —— 枚举回来的句柄全是错的，
# 而报错形式是「窗口找不到」，看起来像应用没起来。
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(RECT)]
user32.GetWindowRect.restype = wintypes.BOOL
user32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]
user32.EnumWindows.restype = wintypes.BOOL
user32.PostMessageW.argtypes = [
    wintypes.HWND,
    wintypes.UINT,
    wintypes.WPARAM,
    wintypes.LPARAM,
]
user32.PostMessageW.restype = wintypes.BOOL


def _title(hwnd):
    n = user32.GetWindowTextLengthW(hwnd)
    if n <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(n + 1)
    user32.GetWindowTextW(hwnd, buf, n + 1)
    return buf.value


def _pid_of(hwnd):
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return pid.value


def windows_of(pid, visible_only=True):
    """这个 pid 的所有顶层窗口。EnumWindows 只枚举顶层，天然排除子控件。"""
    found = []

    def cb(hwnd, _lparam):
        if _pid_of(hwnd) != pid:
            return True
        if visible_only and not user32.IsWindowVisible(hwnd):
            return True
        r = RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(r))
        found.append(
            {
                "hwnd": hwnd,
                "title": _title(hwnd),
                "w": r.right - r.left,
                "h": r.bottom - r.top,
            }
        )
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    return found


def wait_until(fn, timeout, interval=0.2):
    """条件等待。

    统一用它代替 sleep：固定 sleep 在慢一拍的机器上必然假失败，
    而「等到条件成立或超时」失败时还能说清是哪个条件没成立。
    """
    deadline = time.time() + timeout
    while time.time() < deadline:
        v = fn()
        if v:
            return v
        time.sleep(interval)
    return None


class AppPage:
    def __init__(self, exe, data_dir):
        self.exe = str(exe)
        self.data_dir = str(data_dir)
        self.proc = None

    # ---------- 生命周期 ----------

    def start(self):
        os.makedirs(self.data_dir, exist_ok=True)
        env = dict(os.environ)
        env["NOTESBOOK_DATA_DIR"] = self.data_dir
        # 不继承父进程的调试端口设置：UIA 层不需要 CDP，端口留给别的脚本。
        env.pop("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", None)
        self.proc = subprocess.Popen(
            [self.exe],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        return self

    def db_path(self):
        return os.path.join(self.data_dir, "notes.db")

    def alive(self):
        return self.proc is not None and self.proc.poll() is None

    def kill(self):
        if not self.proc or self.proc.poll() is not None:
            return
        # /T 连子进程一起收：WebView2 的渲染进程是独立 pid，
        # 只杀父进程会留下孤儿进程占着数据目录的文件锁。
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(self.proc.pid)],
            capture_output=True,
            check=False,
        )
        try:
            self.proc.wait(5)
        except subprocess.TimeoutExpired:
            pass

    # ---------- 窗口 ----------

    def main_window(self):
        if not self.proc:
            return None
        wins = [
            w
            for w in windows_of(self.proc.pid)
            if w["title"].strip() and w["w"] >= MIN_W and w["h"] >= MIN_H
        ]
        return max(wins, key=lambda w: w["w"] * w["h"]) if wins else None

    def main_windows(self):
        if not self.proc:
            return []
        return [
            w
            for w in windows_of(self.proc.pid)
            if w["title"].strip() and w["w"] >= MIN_W and w["h"] >= MIN_H
        ]

    def wait_window(self, timeout=40):
        return wait_until(self.main_window, timeout)

    def wait_no_window(self, timeout=10):
        return wait_until(lambda: self.main_window() is None, timeout)

    def close_to_tray(self):
        """发 WM_CLOSE —— 与用户点标题栏 × 完全同一条路径。

        刻意不用 `hide_main_window` 命令：那条路绕过 CloseRequested，
        测不到「关窗先落盘、再放开贴纸写权」这段真实逻辑。
        """
        win = self.main_window()
        if not win:
            return False
        return bool(user32.PostMessageW(win["hwnd"], WM_CLOSE, 0, 0))
