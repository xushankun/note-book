"""供 node 测试脚本调用的数据库查询小工具。

单独成文件而非 python -c，避免命令行内换行被 shell 转义破坏。
用法：python .shots/dbq.py "<sql>" [dbpath]
"""
import json
import os
import sqlite3
import sys

db = sys.argv[2] if len(sys.argv) > 2 else os.path.join(
    os.environ.get('LOCALAPPDATA', ''), 'NotesBook', 'notes.db'
)
sql = sys.argv[1]

try:
    con = sqlite3.connect(f'file:{db}?mode=ro', uri=True, timeout=5)
    row = con.execute(sql).fetchone()
    con.close()
    print(json.dumps(row))
except Exception as e:
    print(json.dumps({'error': str(e)}))
