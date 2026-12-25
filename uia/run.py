# -*- coding: utf-8 -*-
"""UIA 层验收的运行器。

用法：
    python uia/run.py                    # 跑全部用例
    python uia/run.py test_single_instance  # 只跑匹配名字的用例

设计取舍（与仓库其它层保持一致）：
  - **某一层跑不起来必须显式写「未执行」**：找不到 debug exe 时退出码 2，
    regress 会把它标成跳过，而不是显示全绿。
  - **失败自动截图**：uia/artifacts/FAIL_<用例>.png。截图走 PowerShell 的
    System.Drawing，不引第三方库；在无桌面会话里截不到就如实写一行说明，
    不假装成功。
  - 报告是自带的极简 HTML（没有 pytest-html 可用，也不该为一个表格引新依赖）。

零第三方依赖是硬要求：本机 pip 取不到包，CI 也不该为一个断言装一轮 Python 生态。
"""

import datetime
import importlib.util
import os
import subprocess
import sys
import time
import traceback

# GitHub Actions 的 Windows runner 默认 stdout 编码是 cp1252；打印中文会直接
# UnicodeEncodeError（还没跑任何用例就退出）。控制台输出显式改成 UTF-8。
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

from pages.app import AppPage  # noqa: E402

ARTIFACTS = os.path.join(HERE, "artifacts")
DATA_ROOT = os.path.join(ROOT, ".shots", ".tmp", "uia")


def resolve_exe():
    """被测程序：优先环境变量，其次仓库里的 debug 产物。

    不用 release 产物：release 版没有调试端口，且这一层不需要 CDP；
    debug 版与其它几层共用同一个构建，省一次两分钟的编译。
    """
    env = os.environ.get("NOTESBOOK_UIA_EXE")
    if env:
        return env if os.path.exists(env) else None
    p = os.path.join(ROOT, "src-tauri", "target", "debug", "notes-book.exe")
    return p if os.path.exists(p) else None


class Ctx:
    def __init__(self, app, case):
        self.app = app
        self.case = case
        self.results = []

    def check(self, ok, name, detail=""):
        ok = bool(ok)
        self.results.append({"ok": ok, "name": name, "detail": detail})
        print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f"  -> {detail}" if detail else ""))

    @property
    def failed(self):
        return [r for r in self.results if not r["ok"]]


def discover(pattern=None):
    """按文件名收集 tests/test_*.py，函数名以 test_ 开头的算一个用例。"""
    out = []
    tests_dir = os.path.join(HERE, "tests")
    for fn in sorted(os.listdir(tests_dir)):
        if not (fn.startswith("test_") and fn.endswith(".py")):
            continue
        if pattern and pattern not in fn:
            continue
        path = os.path.join(tests_dir, fn)
        spec = importlib.util.spec_from_file_location(fn[:-3], path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        for name in sorted(dir(mod)):
            if name.startswith("test_"):
                out.append((f"{fn[:-3]}::{name}", getattr(mod, name)))
    return out


def screenshot(path):
    """失败取证。

    用 PowerShell 的 System.Drawing：Win32 截屏要自己写 BitBlt + GDI，
    而这里只需要一张能看的图。无桌面会话（服务/锁屏）时 CopyFromScreen
    会失败，此时不抛错，让调用方在报告里说明「截图不可用」。
    """
    vs = "[Windows.Forms.SystemInformation]::VirtualScreen"
    ps = (
        "Add-Type -AssemblyName System.Windows.Forms,System.Drawing;"
        f"$r={vs};"
        "$b=New-Object Drawing.Bitmap($r.Width,$r.Height);"
        "$g=[Drawing.Graphics]::FromImage($b);"
        "$g.CopyFromScreen($r.Location,[Drawing.Point]::Empty,$b.Size);"
        f"$b.Save('{path}',[Drawing.Imaging.ImageFormat]::Png);"
        "$b.Dispose();$g.Dispose()"
    )
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps],
            capture_output=True,
            timeout=25,
        )
        return r.returncode == 0 and os.path.exists(path)
    except Exception:
        return False


def prune_old_runs(max_age_seconds=2 * 3600):
    """清理两小时前的旧隔离目录。

    为什么放在**子进程**里做、而且结果一律忽略：
    部分环境对删除有护栏，触发时整个进程会被直接终止。放在子进程里被终止，
    本进程还能把断言跑完 —— 代价只是多留几个旧目录。反过来，如果在本进程里
    删，护栏一触发就是「用例跑了一半没有任何输出」，看起来像应用挂了。

    本轮自己的目录永远不删：失败时它就是复现问题最直接的证据。
    """
    script = (
        "import os,sys,time\n"
        "root=sys.argv[1]; cut=time.time()-float(sys.argv[2])\n"
        "for e in os.listdir(root):\n"
        "    p=os.path.join(root,e)\n"
        "    try: st=os.stat(p)\n"
        "    except OSError: continue\n"
        "    if st.st_mtime>cut: continue\n"
        "    for r,d,fs in os.walk(p,topdown=False):\n"
        "        for x in fs:\n"
        "            try: os.remove(os.path.join(r,x))\n"
        "            except OSError: pass\n"
        "        for x in d:\n"
        "            try: os.rmdir(os.path.join(r,x))\n"
        "            except OSError: pass\n"
        "    try: os.rmdir(p)\n"
        "    except OSError: pass\n"
    )
    try:
        subprocess.run(
            [sys.executable, "-c", script, DATA_ROOT, str(max_age_seconds)],
            capture_output=True,
            timeout=30,
        )
    except Exception:
        pass


def run_case(full_name, fn, exe):
    short = full_name.split("::")[-1]
    data_dir = os.path.join(DATA_ROOT, f"{short}-{int(time.time() * 1000)}")
    app = AppPage(exe, data_dir).start()
    ctx = Ctx(app, short)
    started = time.time()
    try:
        fn(ctx)
    except Exception:
        ctx.check(False, "用例执行抛异常", traceback.format_exc(limit=4).replace("\n", " | "))
    finally:
        app.kill()
        elapsed = time.time() - started
        if ctx.failed:
            os.makedirs(ARTIFACTS, exist_ok=True)
            png = os.path.join(ARTIFACTS, f"FAIL_{short}.png")
            ctx.shot_ok = screenshot(png)
            print(f"  截图：{png if ctx.shot_ok else '不可用（无桌面会话或截屏被拦）'}")
        # 本轮目录**不在这里删**：失败时它是证据；成功时也不值得为省几 MB
        # 承担「护栏终止进程」的风险。统一由下次启动的 prune_old_runs 清理
        # （两小时之后、在子进程里尽力而为）。见该函数注释。
        print(f"  耗时 {elapsed:.1f}s\n")
    return ctx


def write_report(cases, all_results):
    os.makedirs(ARTIFACTS, exist_ok=True)
    path = os.path.join(ARTIFACTS, "report.html")
    rows = []
    for case, ctx in cases:
        for r in ctx.results:
            cls = "ok" if r["ok"] else "bad"
            rows.append(
                f"<tr class='{cls}'><td>{case.split('::')[-1]}</td>"
                f"<td>{'PASS' if r['ok'] else 'FAIL'}</td>"
                f"<td>{r['name']}</td><td>{r['detail']}</td></tr>"
            )
    passed = sum(1 for r in all_results if r["ok"])
    html = f"""<!doctype html><meta charset="utf-8">
<title>UIA 验收报告</title>
<style>
body{{font:14px/1.6 -apple-system,Segoe UI,sans-serif;margin:24px;color:#222}}
h1{{font-size:18px}}
table{{border-collapse:collapse;width:100%}}
td,th{{border-bottom:1px solid #e5e5e5;padding:6px 8px;text-align:left;vertical-align:top}}
th{{background:#f6f6f6;font-weight:600}}
tr.bad td{{background:#fff2f0}}
</style>
<h1>UIA 验收 · {datetime.datetime.now():%Y-%m-%d %H:%M:%S}</h1>
<p>共 {len(all_results)} 条断言，通过 {passed} 条，失败 {len(all_results) - passed} 条。</p>
<table><thead><tr><th>用例</th><th>结果</th><th>断言</th><th>详情</th></tr></thead>
<tbody>{''.join(rows)}</tbody></table>
"""
    with open(path, "w", encoding="utf-8") as f:
        f.write(html)
    return path


def main():
    pattern = sys.argv[1] if len(sys.argv) > 1 else None
    exe = resolve_exe()
    if not exe:
        # 显式「未执行」，不静默跳过：全绿的表比没跑更误导人。
        print("[SKIP] 未找到被测程序，UIA 层未执行")
        print("       先构建：npx tauri build --debug --no-bundle -c .shots/tauri.e2e.conf.json")
        return 2

    cases = discover(pattern)
    if not cases:
        print("[SKIP] 没有匹配的用例")
        return 2

    print(f"=== UIA 验收 ===\n被测程序：{exe}\n")
    os.makedirs(DATA_ROOT, exist_ok=True)
    prune_old_runs()

    done = []
    all_results = []
    for full_name, fn in cases:
        print(f"---- {full_name.split('::')[-1]} ----")
        ctx = run_case(full_name, fn, exe)
        done.append((full_name, ctx))
        all_results.extend(ctx.results)

    passed = sum(1 for r in all_results if r["ok"])
    report = write_report(done, all_results)
    print("===== 汇总 =====")
    print(f"{passed}/{len(all_results)} 通过")
    for _case, ctx in done:
        for r in ctx.failed:
            print(f"  未通过：{r['name']}  {r['detail']}")
    print(f"报告：{report}")
    return 0 if passed == len(all_results) else 1


if __name__ == "__main__":
    sys.exit(main())
