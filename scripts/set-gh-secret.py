"""把 Tauri 更新签名私钥写入 GitHub 仓库 Secret。

GitHub 要求 Secret 用仓库公钥做 libsodium sealed box 加密后上传，
明文不落地、不打印。这个脚本只做这一件事。

用法（本机一次性操作）：
    python scripts/set-gh-secret.py

需要的凭据从 git credential 里取（与 git push 用的是同一个 token）。
"""

import base64
import json
import subprocess
import sys
import urllib.request
from pathlib import Path

# nacl 可能装在另一个 venv 里，显式补路径而不是要求用户重装
for p in (Path.home() / ".workbuddy/binaries/python/envs/default/Lib/site-packages",):
    if p.exists():
        sys.path.insert(0, str(p))

from nacl import encoding, public  # noqa: E402

REPO = "xushankun/note-book"
KEY_FILE = Path.home() / ".tauri" / "notes-book.key"
SECRET_NAME = "TAURI_SIGNING_PRIVATE_KEY"


def gh_token() -> str:
    """从 git credential helper 取 token。"""
    out = subprocess.run(
        ["git", "credential", "fill"],
        input="protocol=https\nhost=github.com\n\n",
        capture_output=True,
        text=True,
        cwd=str(Path(__file__).resolve().parent),
    ).stdout
    for line in out.splitlines():
        if line.startswith("password="):
            return line.split("=", 1)[1]
    raise SystemExit("拿不到 GitHub token（git credential fill 无返回）")


def api(path: str, token: str, method="GET", body=None):
    url = f"https://api.github.com{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Accept", "application/vnd.github+json")
    if data:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req) as r:
        raw = r.read()
        return json.loads(raw) if raw else None


def encrypt(public_key_b64: str, secret_value: bytes) -> str:
    """GitHub 的加密方式：sealed box，收件人是仓库公钥。"""
    pk = public.PublicKey(public_key_b64.encode(), encoding.Base64Encoder())
    box = public.SealedBox(pk)
    return base64.b64encode(box.encrypt(secret_value)).decode()


def main():
    if not KEY_FILE.exists():
        raise SystemExit(f"私钥不存在：{KEY_FILE}")

    token = gh_token()

    # 1. 取仓库公钥
    pk = api(f"/repos/{REPO}/actions/secrets/public-key", token)
    key_id, pub = pk["key_id"], pk["key"]
    print(f"仓库公钥 key_id={key_id[:12]}…")

    # 2. 读私钥并加密。用 bytes 读，避免任何换行/编码改写
    raw = KEY_FILE.read_bytes()
    # 私钥文件整体是 base64，解密后的明文头是
    # "untrusted comment: rsign encrypted secret key"，
    # 所以要做一次解码再判断，不能直接 grep 原始字节。
    try:
        head = base64.b64decode(raw[:200] + b"==" * 2)[:80].decode("utf-8", "ignore")
    except Exception:
        raise SystemExit("私钥文件不是合法 base64，已中止")
    if "rsign encrypted secret key" not in head:
        raise SystemExit(f"私钥文件内容不像 tauri 私钥（头部：{head[:40]!r}），已中止")
    if len(raw) < 200:
        raise SystemExit(f"私钥文件过短（{len(raw)} 字节），可能被截断")
    print(f"私钥 {len(raw)} 字节，格式确认")

    enc = encrypt(pub, raw)

    # 3. 上传
    api(
        f"/repos/{REPO}/actions/secrets/{SECRET_NAME}",
        token,
        method="PUT",
        body={"encrypted_value": enc, "key_id": key_id},
    )
    print(f"已写入 Secret：{SECRET_NAME}")

    # 4. 密码 Secret：私钥没设密码，写空字符串。
    #    必须存在且为空 —— workflow 里引用了它，缺失会被当成未定义而报错。
    enc2 = encrypt(pub, b"")
    api(
        f"/repos/{REPO}/actions/secrets/TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
        token,
        method="PUT",
        body={"encrypted_value": enc2, "key_id": key_id},
    )
    print("已写入 Secret：TAURI_SIGNING_PRIVATE_KEY_PASSWORD（空值）")

    # 5. 确认
    names = [s["name"] for s in api(f"/repos/{REPO}/actions/secrets", token)["secrets"]]
    print(f"仓库现有 Secret：{names}")


if __name__ == "__main__":
    main()