/**
 * 本轮（v0.3.2）改动的视觉与交互核对。
 *
 * 覆盖四件事，都是 jsdom 测不出来的（没有布局引擎、没有真实字体解码）：
 *   1. 空状态图标是否与文字水平居中
 *   2. 待办按钮的徽标位置是否贴在图标角上（不是跑到工具条右侧）
 *   3. 待办抽屉能否打开、条目结构与进度条是否正确
 *   4. Ctrl+Enter 是否把当前行变成待办，而不是往下插一行
 *
 * 用法：node .shots/verify-v032.mjs
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { resetTestDataDir, childEnv, ROOT, prepareTestApp, killTestApp } from './lib/testenv.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EXE = path.join(ROOT, 'src-tauri', 'target', 'debug', 'notes-book.exe')
const OUT = path.join(__dirname, 'e2e')
const PORT = 9222
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' })
    s.on('connect', () => {
      s.destroy()
      resolve(true)
    })
    s.on('error', () => resolve(false))
  })
}

let mid = 0

class CDP {
  constructor(ws) {
    this.ws = ws
    this.pending = new Map()
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id)
        this.pending.delete(m.id)
        if (m.error) reject(new Error(JSON.stringify(m.error)))
        else resolve(m.result || {})
      }
    })
  }

  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true })
      ws.addEventListener('error', rej, { once: true })
    })
    return new CDP(ws)
  }

  send(method, params = {}) {
    const id = ++mid
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error('timeout: ' + method))
        }
      }, 20000)
    })
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    })
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    }
    return r.result?.value
  }

  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    const p = path.join(OUT, `${name}.png`)
    fs.mkdirSync(OUT, { recursive: true })
    fs.writeFileSync(p, Buffer.from(r.data, 'base64'))
    return p
  }
}

async function findPage() {
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    if (!(await portOpen(PORT))) continue
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const page = list.find(
        (t) =>
          t.type === 'page' &&
          t.webSocketDebuggerUrl &&
          /tauri\.localhost|localhost/.test(t.url || ''),
      )
      if (page) return page
    } catch {
      /* 端口刚开还没就绪，继续等 */
    }
  }
  return null
}

/** 断言：失败也继续跑完，最后汇总 —— 一次看全所有问题比逐个修快。 */
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '  OK ' : '  !! '} ${name}${detail ? ` — ${detail}` : ''}`)
}

const main = async () => {
  // 只清理上一轮残留的测试实例。用户装着的正式版可以同时在跑
  // （e2e 构建换过 identifier，单实例机制不冲突），这里不碰它。
  prepareTestApp()
  await sleep(600)
  resetTestDataDir()

  const child = spawn(EXE, [], { env: childEnv(), stdio: 'ignore' })
  const page = await findPage()
  if (!page) {
    console.error('连不上前端页面')
    child.kill()
    killTestApp()
    process.exit(1)
  }
  console.log('页面:', page.title, '|', page.url)

  const cdp = await CDP.connect(page.webSocketDebuggerUrl)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await sleep(2500)

  /* ---------- 1. 空状态图标居中 ---------- */
  console.log('\n--- 1. 空状态居中 ---')
  // 用「搜索无结果」触发空状态，而不是靠"没有便笺"：
  // 后者依赖数据目录刚清空，但前面几步一旦建了便笺就不再成立。
  // 搜索框打一个绝不存在的词，任何数据状态下都能稳定复现。
  const centered = await cdp.eval(`(async () => {
    const input = document.querySelector('.search-wrap input');
    if (!input) return { err: 'no search input' };
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'zzz-不存在-zzz');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    // 搜索有 140ms 防抖，等它落地
    await new Promise(r => setTimeout(r, 700));
    const el = document.querySelector('.list .list-empty');
    if (!el) return { err: 'no .list-empty（搜索空状态没出现）' };
    const svg = el.querySelector('svg');
    if (!svg) return { err: 'no svg in .list-empty' };
    const a = el.getBoundingClientRect();
    const b = svg.getBoundingClientRect();
    return {
      text: el.textContent,
      containerCenter: a.left + a.width / 2,
      iconCenter: b.left + b.width / 2,
      delta: Math.abs((a.left + a.width / 2) - (b.left + b.width / 2)),
    };
  })()`)
  if (centered.err) {
    check('空状态图标居中', false, centered.err)
  } else {
    // 1px 容差：亚像素布局会让中心差零点几
    check(
      '空状态图标居中',
      centered.delta <= 1,
      `「${centered.text?.trim()}」容器中心 ${centered.containerCenter.toFixed(1)} vs 图标中心 ${centered.iconCenter.toFixed(1)}（差 ${centered.delta.toFixed(2)}）`,
    )
  }
  await cdp.shot('v032-1-empty')

  // 清掉搜索词，后面还要正常建便笺
  await cdp.eval(`(async () => {
    const input = document.querySelector('.search-wrap input');
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 500));
  })()`)

  /* ---------- 2. 建一条便笺、写待办 ---------- */
  console.log('\n--- 2. 待办按钮与徽标 ---')
  await cdp.eval(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.title||'').includes('新建') || x.title === '新建一条');
    if (b) b.click();
  })()`)
  await sleep(900)

  // 直接往 textarea 里塞待办内容（走真实 input 事件，触发 autosave）
  await cdp.eval(`(() => {
    const ta = document.querySelector('#edBody');
    if (!ta) return 'no textarea';
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '- [ ] 买牛奶\\n- [x] 交周报\\n- [ ] 修打印机\\n普通一行');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return 'ok';
  })()`)
  await sleep(1200)

  const badge = await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.ed-tools .icon-btn')].find(b => (b.title||'').startsWith('待办'));
    if (!btn) return { err: 'no todo button' };
    const b = btn.getBoundingClientRect();
    const badge = btn.querySelector('.ed-badge');
    if (!badge) return { err: 'no badge', title: btn.title };
    const d = badge.getBoundingClientRect();
    return {
      title: btn.title,
      text: badge.textContent,
      // 徽标应落在按钮框内、靠右上角
      insideX: d.left >= b.left && d.right <= b.right + 0.5,
      insideY: d.top >= b.top && d.bottom <= b.bottom + 0.5,
      rightAligned: b.right - d.right < 6,
      topAligned: d.top - b.top < 6,
    };
  })()`)
  if (badge.err) {
    check('待办徽标存在', false, badge.err)
  } else {
    check('待办徽标存在', true, `文案 "${badge.text}"，标题 "${badge.title}"`)
    check('徽标落在按钮框内', badge.insideX && badge.insideY)
    check('徽标贴右上角', badge.rightAligned && badge.topAligned)
    // 徽标与标题必须说同一个数，否则看起来像两个功能的计数
    check(
      '徽标数与标题一致',
      badge.title.includes(`还剩 ${badge.text} 项`),
      `徽标 ${badge.text} / 标题 ${badge.title}`,
    )
  }
  await cdp.shot('v032-2-badge')

  /* ---------- 3. 打开待办抽屉 ---------- */
  console.log('\n--- 3. 待办抽屉 ---')
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.ed-tools .icon-btn')].find(b => (b.title||'').startsWith('待办'));
    btn && btn.click();
  })()`)
  await sleep(700)

  const drawer = await cdp.eval(`(() => {
    const d = document.querySelector('.drawer');
    if (!d) return { err: 'no drawer' };
    const items = [...d.querySelectorAll('.todo-item')].map(el => ({
      text: el.querySelector('.todo-label')?.textContent,
      done: el.classList.contains('done'),
    }));
    const head = d.querySelector('.drawer-head .h')?.textContent;
    const fill = d.querySelector('.todo-bar-fill');
    const footN = d.querySelector('.todo-foot-n')?.textContent;
    const strip = document.querySelector('.todo-strip');
    return {
      head, items, footN,
      fillWidth: fill ? fill.style.width : null,
      hasStrip: !!strip,
    };
  })()`)
  if (drawer.err) {
    check('待办抽屉打开', false, drawer.err)
  } else {
    check('待办抽屉打开', true, `标题 "${drawer.head}"`)
    check('抽屉列出全部待办', drawer.items.length === 3, `${drawer.items.length} 项`)
    // 未完成在前、已完成在后
    check(
      '已完成项沉到末尾',
      drawer.items[0]?.done === false && drawer.items[2]?.done === true,
      drawer.items.map((i) => `${i.text}${i.done ? '(done)' : ''}`).join(' | '),
    )
    check('进度条有宽度', !!drawer.fillWidth, drawer.fillWidth)
    check('底部写明还剩几项', drawer.footN === '还剩 2 项', drawer.footN)
    // 底部条必须彻底消失，否则正文还是被挤
    check('底部待办条已移除', drawer.hasStrip === false)
  }
  await cdp.shot('v032-3-todo-drawer')

  /* ---------- 4. 点待办跳回正文 ---------- */
  console.log('\n--- 4. 点待办跳正文 ---')
  await cdp.eval(`(() => {
    const label = [...document.querySelectorAll('.todo-label')].find(el => el.textContent === '修打印机');
    label && label.click();
  })()`)
  await sleep(600)

  const jumped = await cdp.eval(`(() => {
    const ta = document.querySelector('#edBody');
    const drawer = document.querySelector('.drawer');
    if (!ta) return { err: 'no textarea' };
    const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    return {
      drawerClosed: !drawer,
      selection: sel,
      focused: document.activeElement === ta,
    };
  })()`)
  if (jumped.err) {
    check('点待办跳正文', false, jumped.err)
  } else {
    check('点待办后抽屉关闭', jumped.drawerClosed)
    check('正文选中了那一行', jumped.selection.includes('修打印机'), `选中 "${jumped.selection}"`)
    check('焦点回到正文', jumped.focused)
  }
  await cdp.shot('v032-4-jumped')

  /* ---------- 5. Ctrl+Enter 改造当前行 ---------- */
  console.log('\n--- 5. Ctrl+Enter ---')
  const ce = await cdp.eval(`(() => {
    const ta = document.querySelector('#edBody');
    if (!ta) return { err: 'no textarea' };
    // 把光标放到最后一行「普通一行」的行尾
    const idx = ta.value.lastIndexOf('普通一行');
    ta.focus();
    ta.setSelectionRange(idx + 4, idx + 4);
    const ev = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true });
    ta.dispatchEvent(ev);
    return { before: ta.value };
  })()`)
  await sleep(700)
  const ceAfter = await cdp.eval(`document.querySelector('#edBody').value`)
  if (ce.err) {
    check('Ctrl+Enter 改造当前行', false, ce.err)
  } else {
    // 语义：把「普通一行」变成「- [ ] 普通一行」，而不是在下面插一条空待办
    check(
      'Ctrl+Enter 把当前行变待办',
      ceAfter.includes('- [ ] 普通一行'),
      JSON.stringify(ceAfter.split('\n').slice(-2)),
    )
    check(
      '没有多出一行空待办',
      !ceAfter.endsWith('- [ ] ') && !ceAfter.endsWith('- [ ] \\n'),
      JSON.stringify(ceAfter.split('\n').slice(-1)),
    )
  }
  await cdp.shot('v032-5-ctrlenter')

  /* ---------- 6. 字体区 ---------- */
  console.log('\n--- 6. 字体设置 ---')
  await cdp.eval(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.title||'') === '设置' || x.title === '设置');
    if (b) b.click();
    else {
      const s = document.querySelector('.side-actions button:last-child');
      s && s.click();
    }
  })()`)
  await sleep(900)

  const fontUI = await cdp.eval(`(() => {
    const sel = document.querySelector('.sel');
    if (!sel) return { err: 'no select' };
    const groups = [...sel.querySelectorAll('optgroup')].map(g => g.label);
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent === '选择文件');
    return {
      groups,
      hasImportBtn: !!btn,
      fontList: !!document.querySelector('.font-list'),
      opts: [...sel.options].map(o => o.textContent),
    };
  })()`)
  if (fontUI.err) {
    check('字体设置区', false, fontUI.err)
  } else {
    check('字体下拉有「内置」分组', fontUI.groups.includes('内置'), fontUI.groups.join(' / '))
    check('导入按钮存在', fontUI.hasImportBtn)
    // 没导入过字体时不该有空的列表容器
    check('无字体时不显示空列表', fontUI.fontList === false)
    check('预设选项齐全', fontUI.opts.length >= 5, `${fontUI.opts.length} 个选项`)
  }
  await cdp.shot('v032-6-fonts')

  /* ---------- 汇总 ---------- */
  console.log('\n========== 汇总 ==========')
  const bad = results.filter((r) => !r.ok)
  console.log(`${results.length - bad.length}/${results.length} 通过`)
  for (const b of bad) console.log(`  失败: ${b.name} ${b.detail}`)

  child.kill()
  killTestApp()
  await sleep(400)
  process.exit(bad.length === 0 ? 0 : 2)
}

main().catch((e) => {
  console.error(e)
  // 异常路径也要收尾，否则残留的测试实例会让下一次运行被单实例机制挡住
  killTestApp()
  process.exit(1)
})
