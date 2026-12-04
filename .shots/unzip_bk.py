"""解包 .nbbackup（zip 格式，但扩展名非 .zip，Windows 自带工具会拒绝）。"""
import os
import sys
import zipfile

src, dst = sys.argv[1], sys.argv[2]
os.makedirs(dst, exist_ok=True)
with zipfile.ZipFile(src) as z:
    z.extractall(dst)
print('ok')
