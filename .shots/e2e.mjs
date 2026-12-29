/**
 * 端到端验收（CDP + Node 内置 WebSocket）。
 *
 * 打开 WebView2 的远程调试端口，用 Chrome DevTools Protocol 直接驱动
 * 真实浏览器内核。不依赖窗口是否在最前，截图走 Page.captureScreenshot。
 *
 * 数据目录由 .shots/lib/testenv.mjs 指向仓库内的临时目录，
 * 不会碰到 %LOCALAPPDATA%\NotesBook 里的真实便笺。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { fileURLToPath } from 'node:url'
import { resetTestDataDir, childEnv, prepareTestApp, killTestApp, removeTree } from './lib/testenv.mjs'
import { pickMainTarget } from './lib/cdp-targets.mjs'
import { resolveExe } from './lib/exe.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const EXE = resolveExe()
const OUT = path.join(ROOT, '.shots', 'e2e')
// 导出测试的落盘位置。放在测试临时目录里，跟着 .shots/.tmp 一起被忽略，
// 不污染工作区，也不会和用户的真实导出文件混在一起。
//
// **每轮开始清一次**：resetTestDataDir 只管数据目录，导出目录是跨轮次累积的。
// 不清理的话它会一直长（每轮写两三个文件），堆到几十个之后，下一层清空
// 临时目录时就会撞上环境对「批量删除」的护栏，表现为「多窗口层莫名失败」。
const TEST_EXPORT_DIR = path.join(ROOT, '.shots', '.tmp', 'export')
fs.mkdirSync(OUT, { recursive: true })
removeTree(TEST_EXPORT_DIR)
fs.mkdirSync(TEST_EXPORT_DIR, { recursive: true })

const results = []
let mid = 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function log(ok, name, detail) {
  results.push({ ok, name, detail })
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? '  -> ' + detail : ''}`)
}

function getJSON(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: 3000 }, (res) => {
      let s = ''
      res.on('data', (d) => (s += d))
      res.on('end', () => {
        try {
          resolve(JSON.parse(s))
        } catch (e) {
          reject(e)
        }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('timeout')))
  })
}

class CDP {
  constructor(ws) {
    this.ws = ws
    this.pending = new Map()
    this.buffer = []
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
      }, 25000)
    })
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })
    if (r.exceptionDetails) {
      throw new Error((r.exceptionDetails.text || '') + ' ' + JSON.stringify(r.result || {}).slice(0, 200))
    }
    return r.result ? r.result.value : undefined
  }

  async clickExpr(expr) {
    const ok = await this.eval(expr)
    await sleep(350)
    return ok
  }

  async typeText(text) {
    for (const ch of text) {
      await this.send('Input.insertText', { text: ch })
      await sleep(15)
    }
    await sleep(400)
  }

  async press(key, code, vk, modifiers = 0) {
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base })
    await sleep(30)
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    await sleep(320)
  }

  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    const p = path.join(OUT, name + '.png')
    fs.writeFileSync(p, Buffer.from(r.data, 'base64'))
    return p
  }

  close() {
    try {
      this.ws.close()
    } catch {}
  }
}

/* 查数据走前端自己的 IPC 通道（window.__TAURI__.core.invoke），不依赖 Python。
 *
 * 原实现用 python + sqlite3 直读 notes.db，本地能跑但有两个问题：
 *   1. CI 的 Windows runner 没有 python
 *   2. 直读绕过了命令层，且要求 WAL 已合并才能看到最新写入
 *
 * 改走 invoke 后零外部依赖，顺带验证了 commands.rs 的命令真能调通。
 * 依赖 e2e 专用配置里的 withGlobalTauri:true。
 */
async function ipc(cdp, cmd, args = {}) {
  const payload = JSON.stringify({ cmd, args })
  const r = await cdp.eval(`(async () => {
    const { cmd, args } = ${payload};
    try {
      const r = await window.__TAURI__.core.invoke(cmd, args);
      return { ok: true, v: r === undefined ? null : r };
    } catch (e) {
      return { ok: false, e: String(e) };
    }
  })()`)
  return r
}

/** 轮询直到表达式返回真值，或超时。返回最后一次的值。
 *
 *  为什么需要：固定 sleep 在慢机器上会假失败。首屏要串四次 IPC
 *  （get_settings -> app_info -> list_notes -> get_note），本地约 300ms，
 *  CI runner 上偶尔超过 2 秒。run 6 就是固定等 1600ms 后读到 0 条，
 *  可同一轮后面「共 7 条」的断言却通过了 —— 数据后来加载出来了，
 *  纯粹是等待不够。假失败比没有测试更糟：它会训练人忽略红灯。
 *
 *  用法：把「应该会成立的等待」交给它，把「不确定是否成立」留给 log()。
 *  超时也返回最后的值，所以调用方仍能用原来的断言逻辑判断真假。
 */
async function waitFor(cdp, expr, timeout = 15000, interval = 200) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    try {
      last = await cdp.eval(expr)
    } catch {
      last = null
    }
    if (last) return last
    await sleep(interval)
  }
  return last
}

/** 取所有未删除便笺，用于替代原来的 SQL COUNT 断言 */
async function listNotes(cdp, query = '') {
  const r = await ipc(cdp, 'list_notes', { query, includeTrash: false })
  if (!r || !r.ok) return null
  return r.v
}

async function main() {
  // --attach：连接一个已经在跑的实例（dev 模式用），不自己启动、不自己清数据。
  // 数据目录清理由外部编排者（scripts/e2e-dev.mjs）在启动应用之前完成。
  const attach = process.argv.includes('--attach')

  if (!attach) {
    // 只清理上一轮残留的**测试实例**（路径匹配才杀）。用户装着的正式版
    // 可以同时在跑：e2e 构建换过 identifier，单实例机制不会互相干扰。
    prepareTestApp(EXE)
    await sleep(1200)
    // 只清测试自己的目录，真实便笺不受影响 —— 见 .shots/lib/testenv.mjs
    resetTestDataDir()
  }

  const proc = attach
    ? null
    : spawn(EXE, [], {
        // 注意：这里不再设 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS —— 那个环境变量
        // 会被 Tauri 的 wry 覆盖，设了也没用。调试端口必须由构建时的
        // additionalBrowserArgs 打开，见 scripts/make-e2e-config.mjs。
        stdio: 'ignore',
        detached: false,
        env: childEnv(),
      })

  let wsUrl = null
  // attach 模式给更长的等待：dev 模式要先编译 Rust 再启动窗口
  // GitHub runner 冷启动可能明显慢于本机；45 次(27s)曾在 release 上超时，
  // 导致 0/1「CDP 连接」失败。给足 90 次(54s)，不改变任何断言。
  const attempts = attach ? 120 : 90
  for (let i = 0; i < attempts; i++) {
    await sleep(600)
    try {
      const list = await getJSON('http://127.0.0.1:9222/json')
      // 必须显式挑主窗：多窗口后 list 里还有贴纸窗，find(第一个 page)
      // 会随机连到贴纸窗上。判据见 lib/cdp-targets.mjs
      const page = pickMainTarget(list)
      if (page && page.webSocketDebuggerUrl) {
        wsUrl = page.webSocketDebuggerUrl
        break
      }
    } catch {}
  }
  if (!wsUrl) {
    log(false, 'CDP 连接')
    return finish(1, { attach })
  }
  log(true, 'CDP 连接成功')

  const cdp = await CDP.connect(wsUrl)
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable')
  await sleep(1600)

  /* ---------- 1. 首屏 ----------
   * 全部改成「等到条件成立再断言」。这里的四条断言原本紧跟在固定
   * sleep(1600) 之后，在慢一拍的 runner 上必然假失败。
   *
   * 行用 '.list .item' 而不是 '.list > button'：列表窗口化之后多了一层
   * 撑高度的占位容器，行不再是 .list 的直接子元素。别改回 '> button'，
   * 那会让所有计数断言恒为 0。 */
  const ok0 = await waitFor(cdp, "document.querySelectorAll('.list .item').length === 6")
  const n0 = await cdp.eval("document.querySelectorAll('.list .item').length")
  log(ok0 === true, '首屏渲染 6 条示例便笺', `实际 ${n0}`)

  const title0 = await waitFor(cdp, "document.querySelector('.item-title')?.textContent || ''", 5000)
  log(!!title0, '首条便笺有标题', title0)

  log(await waitFor(cdp, "!!document.querySelector('#edBody')", 5000) === true, '编辑区已挂载')

  // 正文要等「首条便笺被选中并载入」—— 这是首屏最后一次 IPC
  const body0 = await waitFor(cdp, "document.querySelector('#edBody')?.value?.slice(0,20) || ''", 5000)
  log(!!body0, '首条正文自动载入编辑区', JSON.stringify(body0))

  await cdp.shot('01-首屏')

  /* ---------- 2. 待办 ---------- */
  await cdp.clickExpr(`(() => {
    const b=[...document.querySelectorAll('.list .item')].find(x=>(x.textContent||'').includes('PPT'));
    if(!b) return false; b.click(); return true;
  })()`)
  await sleep(900)

  // 待办从底部条改成了右侧抽屉（v0.3.2）：底部条是 flex:0 0 auto，
  // 十条待办直接吃掉十行高度，正文被压到两三行 —— 越需要待办越没法写正文。
  // 所以这里先点工具条上的待办按钮把抽屉打开，再看条目。
  await cdp.eval(`(() => {
    const b=[...document.querySelectorAll('.ed-tools .icon-btn')].find(x=>(x.title||'').startsWith('待办'));
    if(b) b.click();
    return !!b;
  })()`)
  await sleep(700)

  const todoRows = await cdp.eval("document.querySelectorAll('.todo-item').length")
  log(todoRows === 3, '待办抽屉解析出 3 项', `实际 ${todoRows}`)

  /* 抽屉里每行只有「勾选框 + 文本」。
   *
   * 以前行尾挂着两个常驻图标（改期 / 删除），在小屏上四行就挤成一片，
   * 而且它们和勾选一样是「一点就改变数据」的动作，紧挨着极易误点。
   * 现在改成右键菜单，行上不该再有任何按钮 —— 这里数一遍，多一个就算回归。 */
  const rowBtns = await cdp.eval(
    "[...document.querySelectorAll('.todo-item')].reduce((n,r)=>n+r.querySelectorAll('button, .icon-btn').length,0).valueOf()",
  )
  log(rowBtns === 0, '待办行右侧没有常驻操作按钮', `实际 ${rowBtns} 个`)

  /* 长待办必须是单行省略。
   *
   * v0.6.0 从「两行 + 自绘气泡」降级成「单行 + 原生 title」：真实库里
   * 33 条待办只有 1 条超两行（2.7%），为它维持一整套浮动定位不划算。
   *
   * 这里查两件事：
   *  1. 视觉上真的只有一行（text-overflow 生效）；
   *  2. 全文没有丢 —— DOM 里的 textContent 与 title 都等于原文。
   * 只查"高 1 行"是不够的：把字符串截断也能做到单行，那才是真正的信息丢失。 */
  const clampInfo = await cdp.eval(`(() => {
    const l = document.querySelector('.todo-label');
    if (!l) return null;
    const cs = getComputedStyle(l);
    return {
      overflow: cs.overflow,
      ellipsis: cs.textOverflow,
      nowrap: cs.whiteSpace,
      lines: Math.round(l.clientHeight / parseFloat(cs.lineHeight || '20')),
      titleLen: (l.getAttribute('title') || '').length,
      textLen: (l.textContent || '').length,
    };
  })()`)
  log(
    !!clampInfo &&
      clampInfo.ellipsis === 'ellipsis' &&
      clampInfo.nowrap === 'nowrap' &&
      clampInfo.lines === 1 &&
      clampInfo.titleLen === clampInfo.textLen,
    '待办文本单行省略且全文可见（title）',
    clampInfo
      ? `行数=${clampInfo.lines} ellipsis=${clampInfo.ellipsis} title=${clampInfo.titleLen}字/正文${clampInfo.textLen}字`
      : '没有 .todo-label',
  )

  // 勾选后的状态变化读 .todo-item.done（外层容器）。勾选框仍是 .todo-box，
  // 但它在抽屉里、和底部条时代同名 —— 断言挂在容器上更能反映「状态变了」。
  const doneBefore = await cdp.eval("document.querySelectorAll('.todo-item.done').length")
  await cdp.eval(`(() => {
    const b=[...document.querySelectorAll('.todo-box')].find(x=>!x.classList.contains('done'));
    if(b) b.click();
    return !!b;
  })()`)
  await sleep(1200)
  const doneAfter = await cdp.eval("document.querySelectorAll('.todo-item.done').length")
  log(doneAfter === doneBefore + 1, '勾选待办改变状态', `${doneBefore} -> ${doneAfter}`)

  // 抽屉是侧栏，不遮挡正文，关掉继续后面的编辑流程
  await cdp.eval(`(() => {
    const b=document.querySelector('.drawer-head button, .drawer .icon-btn');
    if(b) b.click();
    return !!b;
  })()`)
  await sleep(400)
  await cdp.shot('02-待办便笺')

  /* ---------- 3. 自动保存 ---------- */
  await cdp.clickExpr(`(() => {
    const b=[...document.querySelectorAll('.list .item')].find(x=>(x.textContent||'').includes('会议纪要'));
    if(!b) return false; b.click(); return true;
  })()`)
  await sleep(900)

  await cdp.eval("document.querySelector('#edBody').focus()")
  await cdp.eval(
    "(()=>{const el=document.querySelector('#edBody');el.setSelectionRange(el.value.length,el.value.length);})()",
  )
  await cdp.typeText(' E2E自动保存')
  await sleep(1900)

  const saved = await listNotes(cdp, 'E2E自动保存')
  log(
    Array.isArray(saved) && saved.length === 1,
    '自动保存已写入 SQLite',
    saved ? `命中 ${saved.length} 条` : 'IPC 失败',
  )

  const saveHint = await cdp.eval("document.querySelector('.save-state')?.textContent?.trim() || ''")
  log(/已保存|保存/.test(saveHint), '保存状态提示可见', saveHint)
  await cdp.shot('03-自动保存后')

  /* ---------- 3.5 切换便笺不串稿 ----------
   * 回归用例。曾经的 bug：待落盘内容只存字符串、不存所属 id，
   * 切换便笺后 idRef 已指向新便笺，600ms 防抖到点时把 A 的字写进了 B。
   * 这里刻意在防抖窗口内切走，逼出这条路径。 */
  await cdp.clickExpr(`(() => {
    const b=[...document.querySelectorAll('.list .item')].find(x=>(x.textContent||'').includes('会议纪要'));
    if(!b) return false; b.click(); return true;
  })()`)
  await sleep(900)

  const RACE = 'RC' + String(Date.now()).slice(-5)
  await cdp.eval(`(()=>{
    const el=document.querySelector('#edBody');
    el.focus();
    const setter=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set;
    setter.call(el, el.value + '\\n${RACE}');
    el.dispatchEvent(new Event('input',{bubbles:true}));
    // 不留任何间隔，立刻切到另一条（仍在 600ms 防抖窗口内）
    const b=[...document.querySelectorAll('.list .item')].find(x=>(x.textContent||'').includes('客户地址'));
    if(b) b.click();
    return true;
  })()`)
  await sleep(2800)

  const raceA = await listNotes(cdp, RACE)
  log(
    Array.isArray(raceA) && raceA.length === 1 && raceA[0].title.includes('会议纪要'),
    '切走时上一条内容写回自己',
    raceA ? `命中 ${raceA.length} 条${raceA.length ? '：' + raceA.map((n) => n.title).join(',') : ''}` : 'IPC 失败',
  )

  // 串稿的定义是「RACE 也出现在了客户地址那条里」。
  // 注意不能断言 listNotes(RACE).length === 0 —— 会议纪要本来就该含 RACE。
  const leaked = (raceA || []).filter((n) => n.title.includes('客户地址'))
  log(leaked.length === 0, '新便笺没有被写入上一条的文字', `客户地址里含 RACE：${leaked.length} 条`)

  const edNow = await cdp.eval("document.querySelector('#edBody')?.value || ''")
  log(
    edNow.includes('金桥') && !edNow.includes(RACE),
    '切换后编辑区显示的是新便笺自己的内容',
    JSON.stringify(edNow.slice(0, 14)),
  )

  /* ---------- 4. 搜索正文 ---------- */
  await cdp.eval("(()=>{const el=document.querySelector('.search-wrap input');el.focus();el.select();})()")
  await cdp.typeText('金桥')
  await sleep(1000)
  const hit = await cdp.eval("document.querySelectorAll('.list .item').length")
  log(hit === 1, '搜索「金桥」（仅正文含此词）命中 1 条', `实际 ${hit}`)

  const marks = await cdp.eval("document.querySelectorAll('.list mark').length")
  log(marks >= 1, '命中关键词高亮', `mark=${marks}`)
  await cdp.shot('04-搜索')

  // 编辑区必须跟随搜索结果，否则用户会以为「搜到的和正文对不上」
  const edFollow = await cdp.eval("(document.querySelector('#edBody')?.value||'').includes('金桥')")
  log(edFollow, '编辑区自动切到搜索命中的便笺')

  await cdp.eval(`(()=>{
    const el=document.querySelector('.search-wrap input');
    const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
    setter.call(el,''); el.dispatchEvent(new Event('input',{bubbles:true}));
  })()`)
  await sleep(900)
  const back = await cdp.eval("document.querySelectorAll('.list .item').length")
  log(back >= 6, '清空搜索后列表恢复', `${back} 条`)

  /* ---------- 5. Ctrl K 浮层 ---------- */
  await cdp.press('k', 'KeyK', 0x4b, 2)
  await sleep(700)
  const overlay = await cdp.eval("!!document.querySelector('.overlay .capture')")
  log(overlay, 'Ctrl+K 唤起快速记录浮层')
  await cdp.shot('05-浮层')

  if (overlay) {
    await cdp.eval("document.querySelector('.capture textarea').focus()")
    await cdp.typeText('浮层记的一条 E2E')
    await cdp.press('Enter', 'Enter', 0x0d)
    await sleep(1300)
    log(await cdp.eval("!document.querySelector('.overlay')"), 'Enter 后浮层关闭')
    const row = await listNotes(cdp, '浮层记的一条 E2E')
    log(
      Array.isArray(row) && row.length === 1,
      '浮层内容已落库',
      row ? `命中 ${row.length} 条` : 'IPC 失败',
    )
    await cdp.shot('06-浮层保存后')
  }

  /* ---------- 6. 空内容不产生便笺 ---------- */
  const before6 = await cdp.eval("document.querySelectorAll('.list .item').length")
  await cdp.press('k', 'KeyK', 0x4b, 2)
  await sleep(600)
  await cdp.press('Enter', 'Enter', 0x0d)
  await sleep(1000)
  const after6 = await cdp.eval("document.querySelectorAll('.list .item').length")
  log(before6 === after6, '空内容 Enter 不新增便笺', `${before6} -> ${after6}`)

  /* ---------- 7. 设置 + 主题 ---------- */
  await cdp.eval("document.querySelector('.side-actions .icon-btn:last-child')?.click()")
  await sleep(900)
  const drawer = await cdp.eval("!!document.querySelector('.drawer')")
  log(drawer, '设置抽屉打开')
  await cdp.shot('07-设置')

  if (drawer) {
    // 更新区块必须真实出现在设置里。这里不点「检查更新」——
    // 那会打真实网络请求，让 e2e 依赖外网与 GitHub 限流。
    // 只验证「区块渲染出来了、按钮可点、当前版本对得上」。
    //
    // 注意分区标题是「关于与更新」而不是「更新」——两者已合并为一组，
    // 因为它们回答的是同一类问题（什么版本、在哪存数据、怎么更新）。
    // 断言写全称：只找『更新』会漏掉合并后的实际标题。
    const upd = await cdp.eval(`(()=>{
      const secs=[...document.querySelectorAll('.sec .sec-t')];
      const title=secs.find(s=>s.textContent.trim()==='关于与更新');
      if(!title) return {ok:false,reason:'没有「关于与更新」分区'};
      const sec=title.parentElement;
      const btn=[...sec.querySelectorAll('button')].find(b=>b.textContent.trim()==='检查更新');
      if(!btn) return {ok:false,reason:'没有检查更新按钮'};
      if(btn.disabled) return {ok:false,reason:'按钮被禁用'};
      // 版本号必须和 package.json 一致，否则「当前已是最新」的判断会错
      const txt=sec.textContent||'';
      const ver=${JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version)};
      if(!txt.includes(ver)) return {ok:false,reason:'版本号未显示或与 package.json 不一致：期望 ' + ver};
      return {ok:true, reason:''};
    })()`)
    log(upd.ok, '设置里有「关于与更新」区块且检查按钮可用', upd.reason || '')
    await cdp.shot('07b-更新区块')

    const toLight = await cdp.eval(`(()=>{
      const b=[...document.querySelectorAll('.seg button')].find(x=>x.textContent.trim()==='浅色');
      if(!b) return false; b.click(); return true;
    })()`)
    await sleep(1000)
    const theme = await cdp.eval("document.documentElement.dataset.theme")
    log(toLight && theme === 'light', '切换到浅色主题', `theme=${theme}`)
    await cdp.shot('08-浅色主题')

    await cdp.eval(`(()=>{
      const b=[...document.querySelectorAll('.seg button')].find(x=>x.textContent.trim()==='深色');
      if(b) b.click();
    })()`)
    await sleep(700)
    await cdp.press('Escape', 'Escape', 0x1b)
    await sleep(600)
  }

  /* ---------- 8. 颜色标签 ---------- */
  await cdp.eval("document.querySelectorAll('.list .item')[0]?.click()")
  await sleep(800)
  await cdp.eval("document.querySelectorAll('.ed-dot')[2]?.click()")
  await sleep(1100)
  const dotColor = await cdp.eval(`(()=>{
    const a=document.querySelector('.item.active .dot');
    return a?getComputedStyle(a).backgroundColor:'';
  })()`)
  log(/rgb\(/.test(dotColor || ''), '设置颜色标签后列表出现色点', dotColor)

  /* ---------- 9. 置顶 ---------- */
  //
  // 这条断言原来隐含依赖一个副作用：**改色会刷新 updated_at**，
  // 于是第 8 段改过色的那条一定排在最前，点完「置顶」后它仍是第一条。
  //
  // v0.7.1 起改色不再动 updated_at（改色不是内容变更，不该让便笺跳位），
  // 那个副作用消失，原来的写法就变成了「碰巧通过」：
  // 它其实从没验证过置顶本身 —— 便笺本来就在第一位，
  // 无论置顶有没有生效，断言都是绿的。
  //
  // 现在显式验两件事：
  //   1. 按钮语义正确（未置顶时显示「置顶」，点完真的进置顶组）
  //   2. 置顶组内它排第一（pinned DESC 的第一顺位）
  const pinBtn = await cdp.eval(`(()=>{
    const b=[...document.querySelectorAll('.ed-tools .icon-btn')].find(x=>/置顶/.test(x.title||''));
    if(!b) return {found:false};
    // 「取消置顶」也含「置顶」二字，必须先看清当前语义再决定点不点
    const wasPinned = /取消置顶/.test(b.title||'');
    if(wasPinned) return {found:true, wasPinned:true, skipped:true};
    b.click();
    return {found:true, wasPinned:false, clicked:true};
  })()`)

  if (pinBtn.skipped) {
    // 目标本来就是置顶的：说明示例数据里这条是 pinned，先取消再置顶，
    // 否则测的其实是「取消置顶」，断言名与内容对不上。
    await cdp.eval(`(()=>{
      const b=[...document.querySelectorAll('.ed-tools .icon-btn')].find(x=>/取消置顶/.test(x.title||''));
      if(b) b.click();
    })()`)
    await sleep(900)
    await cdp.eval(`(()=>{
      const b=[...document.querySelectorAll('.ed-tools .icon-btn')].find(x=>x.title==='置顶');
      if(b) b.click();
    })()`)
    await sleep(1100)
  } else {
    await sleep(1100)
  }

  const pinnedState = await cdp.eval(`(()=>{
    const items=[...document.querySelectorAll('.list .item')];
    const f=items[0];
    const activeTitle=(document.querySelector('.item.active .item-title')?.textContent||'').slice(0,20);
    return {
      firstIsActive: !!f && f.classList.contains('active'),
      firstHasPinFlag: !!f && /置顶/.test(f.textContent||''),
      activeTitle,
    };
  })()`)
  log(
    pinBtn.found && pinnedState.firstIsActive && pinnedState.firstHasPinFlag,
    '置顶后条目上浮到列表最前',
    `active=${pinnedState.firstIsActive} flag=${pinnedState.firstHasPinFlag} 「${pinnedState.activeTitle}」`,
  )

  /* ---------- 10. 删除 + 撤销 ---------- */
  const cnt0 = await cdp.eval("document.querySelectorAll('.list .item').length")
  // 按 title 找删除按钮，不用序号。原来写的是 `icon-btn[3]`，
  // 而 v0.3.2 在工具条里插入了「待办」按钮，序号整体后移一位 ——
  // 那次改动之后这里实际点到了「历史版本」，测试报的是「删除弹二次确认 失败」，
  // 看起来像删除功能坏了，其实是断言自己指错了目标。
  // 按 title 定位对「工具条加按钮」这类改动免疫。
  const deleteClicked = await cdp.eval(`(() => {
    const b=[...document.querySelectorAll('.ed-tools .icon-btn')].find(x=>(x.title||'').startsWith('删除'));
    if(!b) return false;
    b.click();
    return true;
  })()`)
  log(deleteClicked, '找到删除按钮')
  await sleep(800)
  const hasConfirm = await cdp.eval("!!document.querySelector('.confirm')")
  log(hasConfirm, '删除弹二次确认')

  if (hasConfirm) {
    await cdp.eval("[...document.querySelectorAll('.confirm .cf button')].pop()?.click()")
    await sleep(1400)
    const cnt1 = await cdp.eval("document.querySelectorAll('.list .item').length")
    log(cnt1 === cnt0 - 1, '删除后列表少一条', `${cnt0} -> ${cnt1}`)

    const undoBar = await cdp.eval("!!document.querySelector('.undo-bar')")
    log(undoBar, '出现撤销条')
    await cdp.shot('09-删除后')

    if (undoBar) {
      await cdp.eval("document.querySelector('.undo-bar button')?.click()")
      await sleep(1400)
      const cnt2 = await cdp.eval("document.querySelectorAll('.list .item').length")
      log(cnt2 === cnt0, '撤销后条数恢复', `${cnt1} -> ${cnt2}`)
    }
  }

  /* ---------- 11. 回收站 ---------- */
  /* 先确保回收站非空。
   *
   * 上面第 10 段测了「删除 → 撤销」，撤销把刚删的那条又拿回去了，
   * 到这儿回收站是空的 —— 空回收站本来就不显示「清空」按钮，
   * 于是下面量居中的断言会以「没找到按钮」失败，看起来像按钮丢了。
   * 这里直接走 IPC 把一条便笺挪进回收站，跟 UI 是否稳定无关。 */
  const trashSeed = await cdp.eval(`(async () => {
    const list = await window.__TAURI__.core.invoke('list_notes', { query: '', includeTrash: false });
    if (!list || !list.length) return { ok: false, why: 'no-note' };
    const tail = list[list.length - 1];
    await window.__TAURI__.core.invoke('delete_note', { id: tail.id });
    return { ok: true, id: tail.id, count: list.length };
  })()`)
  log(trashSeed?.ok === true, '回收站里有一条待清空的便笺', JSON.stringify(trashSeed))

  await cdp.eval(
    "[...document.querySelectorAll('.foot-btn')].find(b=>b.textContent.includes('回收站'))?.click()",
  )
  await sleep(1000)
  log(await cdp.eval("!!document.querySelector('.drawer')"), '回收站抽屉打开')

  /* 「清空回收站（N 条）」必须水平居中。
   *
   * 按钮是 .btn.block，display:inline-flex —— 在 inline-flex 上单独写
   * width:100% 是无效的，会退化成内容宽度，文字就贴着左边。这种「看着
   * 只是不居中」的问题 jsdom 量不出来，只能在这里量左右留白。
   *
   * 判据只看左右是否相等，不比宽度：底栏有 padding: 10px 18px，
   * 按钮撑满的是内容盒（399 - 18×2 = 363），拿父容器的 border-box
   * 宽度去比必然差一整个 padding。 */
  const emptyBtn = await cdp.eval(`(() => {
    const b = [...document.querySelectorAll('.drawer button')]
      .find(x => (x.textContent || '').includes('清空回收站'));
    if (!b) return null;
    const r = b.getBoundingClientRect();
    const p = b.parentElement.getBoundingClientRect();
    return {
      left: Math.round(r.left - p.left),
      right: Math.round(p.right - r.right),
      padL: parseFloat(getComputedStyle(b.parentElement).paddingLeft),
      padR: parseFloat(getComputedStyle(b.parentElement).paddingRight),
    };
  })()`)
  log(
    !!emptyBtn && Math.abs(emptyBtn.left - emptyBtn.right) <= 1,
    '「清空回收站」按钮水平居中',
    emptyBtn ? `左 ${emptyBtn.left} / 右 ${emptyBtn.right}（父 padding ${emptyBtn.padL}/${emptyBtn.padR}）` : '没找到按钮',
  )

  await cdp.shot('10-回收站')
  await cdp.press('Escape', 'Escape', 0x1b)
  await sleep(600)

  /* 把刚才为了量按钮而删掉的便笺还回去。
   * 后面 11.7 要断言「便笺总数 = 6 示例 + 1 浮层 + N 导入」，
   * 少这一条会让那条断言凭空差 1 —— 测试自己造出来的偏差最容易误导人。 */
  if (trashSeed?.ok) {
    const putBack = await cdp.eval(`(async () => {
      await window.__TAURI__.core.invoke('restore_note', { id: ${JSON.stringify(trashSeed.id)} });
      return (await window.__TAURI__.core.invoke('list_trash')).length;
    })()`)
    log(putBack === 0, '量完手动把便笺从回收站还原', `回收站剩 ${putBack} 条`)
  }

  /* ---------- 11.5 历史版本：v0.6.0 移除界面，v0.7.1 连后端一起删了 ----------
   *
   * 抽屉在 v0.6.0 删掉（理由见 PRD 16.2 与 release notes），v0.7.0 又停了
   * 「保存时存旧版」的写入。v0.7.1 把 `list_versions` / `restore_version`
   * 两条命令也删了 —— 界面没了、写入停了，命令留着就是一条没人调的公开接口。
   *
   * **这一段原来断言什么**：调 `list_versions` 看返回是不是空数组。命令删掉之后
   * 那个断言变成了恒真 —— `ipc()` 在命令不存在时返回 `{ok:false}`，于是
   * `(vers?.v || []).length === 0` 算出来是 `0 === 0`。它看着通过，其实只是在
   * 验证「一条不存在的命令会报错」。假绿比红更糟。
   *
   * **现在断言什么**：命令**真的不存在了**。方向反过来之后它才有意义 ——
   * 将来谁想"顺手加回来"，这里会红，逼他先过功能预算那道门。
   * 「保存不写版本」这件事本身由 Rust 侧 `save_writes_no_version` 守着
   * （造 5 次保存后直接查表断言行数为 0），那一层够得着数据库，比这里扎实。 */
  {
    const gone = await ipc(cdp, 'list_versions', { id: 'any-id' })
    log(
      gone?.ok === false,
      '历史版本命令已删除（v0.7.1 移除后端，不只是藏界面）',
      gone?.ok === true ? '命令居然还能调通，说明后端没删干净' : '',
    )

    // 界面上不该再有入口 —— 这条防的是「加回来却没过功能预算」
    const noBtn = await cdp.eval(
      "![...document.querySelectorAll('button')].some(b => b.title === '历史版本')",
    )
    log(noBtn, '编辑区已无「历史版本」入口')
  }
  /* ---------- 11.6 导出（FR-12）----------
   *
   * 导出走文件路径参数，不弹系统对话框（e2e 点不了原生对话框）。
   * 导完直接读文件校验内容 —— 只断言「命令返回成功」而不看文件，
   * 会漏掉「路径通了但内容为空」这类问题。
   *
   * 单条导出只有 `.txt` 一种（FR-12 决策：不做 `.md` + front matter，
   * 那条路是给 Obsidian / 版本管理用的，本产品不需要）。
   * 这里除了内容，还要验两条只在 e2e 能验的东西：
   *   - 真的带 UTF-8 BOM（记事本不乱码的前提）
   *   - 真的用 CRLF（记事本不把整段挤成一行）
   * 这两点在 Rust 单测里测的是 render_txt 的返回值，这里测的是
   * 「写进磁盘的那个文件」—— 中间还隔着一次 fs::write。
   */
  const exportPath = path.join(TEST_EXPORT_DIR, 'export-one.txt')
  /* 自己取一条来导出，不依赖别的段落留下的变量。
   * 上一版这里用的是历史版本段落里的 `histList`，那段被删掉之后变量就不存在了 ——
   * 38 条断言全过，脚本却在末尾抛 ReferenceError 退出码 1。
   * 教训：段落之间不要靠"上面定义的变量"耦合，删一段会静默带走另一段的依赖。 */
  const exList = await ipc(cdp, 'list_notes', { query: '', includeTrash: false })
  const exNote = (exList?.v || [])[0]
  if (exNote) {
    const er = await ipc(cdp, 'export_note_txt', { id: exNote.id, path: exportPath })
    log(er?.ok === true, '导出单条 txt 命令成功', er?.ok ? '' : String(er?.e).slice(0, 60))

    if (fs.existsSync(exportPath)) {
      const raw = fs.readFileSync(exportPath)
      log(raw.length > 3, '导出的文件非空', `${raw.length} 字节`)
      log(
        raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf,
        '带 UTF-8 BOM（记事本才不会按 GBK 打开）',
        raw.slice(0, 3).toString('hex'),
      )
      const text = raw.slice(3).toString('utf8')
      log(!text.includes('\uFFFD'), 'BOM 之后是合法 UTF-8，无替换符')
      log(text.includes('\r\n'), '换行已转成 CRLF')
      // 每个 \n 前面都必须紧跟 \r，否则就是残留的裸 LF
      const bareLf = (text.match(/(?<!\r)\n/g) || []).length
      log(bareLf === 0, '无裸 LF 残留', bareLf > 0 ? `${bareLf} 处` : '')
      // 标题为空时 includes('') 恒为 true，那条断言会假绿 —— 先确保标题非空
      const hasTitle = (exNote.title || '').trim().length > 0
      log(
        hasTitle && text.includes(exNote.title),
        '正文含标题',
        hasTitle ? JSON.stringify(text.slice(0, 24)) : '目标便笺标题为空，无法断言',
      )
    } else {
      log(false, '导出文件已生成', exportPath)
    }

    // 不存在的 id 必须报错而不是静默写个空文件
    const bad = await ipc(cdp, 'export_note_txt', {
      id: 'no-such-note-id',
      path: path.join(TEST_EXPORT_DIR, 'never.txt'),
    })
    log(bad?.ok === false, '导出不存在的 id 会报错', bad?.ok ? '竟然成功了' : '')
    log(!fs.existsSync(path.join(TEST_EXPORT_DIR, 'never.txt')), '失败时不留空文件')
  }

  /* ---------- 11.6b 拖放导入 txt / md ----------
   *
   * 拖放本身是系统级 OLE 交互，CDP 造不出真实的文件拖拽。
   * 但「拖放」在代码里的落点是明确的：拿到 paths 之后调 import_files。
   * 所以这里验证那条链路的全部实质：
   *   1. 真实文件（GBK / UTF-8 / BOM）能被正确解码并建出便笺
   *   2. 非 txt/md 会被挡下并给出原因，且不拖累同批的好文件
   *   3. 导入的便笺真的在列表里、内容对得上、标题推导正确
   *
   * 用工程里现成的样本来建文件，避免依赖工作区里手工放的测试文件。
   */
  const impDir = path.join(TEST_EXPORT_DIR, 'import-src')
  fs.mkdirSync(impDir, { recursive: true })

  // GBK 编码的「采购清单」：中文 Windows 上最常见、也最容易读成乱码的一种
  const gbkBody = Buffer.from([
    0xB2, 0xC9, 0xB9, 0xBA, 0xC7, 0xE5, 0xB5, 0xA5, 0x0D, 0x0A, // 采购清单\r\n
    0x0D, 0x0A,
    0x2D, 0x20, 0x5B, 0x20, 0x5D, 0x20, // - [ ] 
    0xB4, 0xF2, 0xD3, 0xA1, 0xD6, 0xBD, // 打印纸
  ])
  const gbkPath = path.join(impDir, '采购清单.txt')
  fs.writeFileSync(gbkPath, gbkBody)

  // UTF-8 with BOM 的 md
  const bomPath = path.join(impDir, '周会记录.md')
  fs.writeFileSync(
    bomPath,
    Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('# 周会记录\n\n1. 排期对齐\n', 'utf8')]),
  )

  // 不该被导入的
  const pngPath = path.join(impDir, 'pic.png')
  fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4E, 0x47]))

  const impR = await ipc(cdp, 'import_files', { paths: [gbkPath, bomPath, pngPath] })
  log(impR?.ok === true, '导入命令可调用', impR?.ok ? '' : String(impR?.e).slice(0, 60))

  const imported = impR?.v?.imported ?? []
  const impErrs = impR?.v?.errors ?? []
  log(imported.length === 2, '两个合法文件各建一条便笺', `实际 ${imported.length} 条`)
  log(impErrs.length === 1, 'png 被挡下并给出原因', JSON.stringify(impErrs).slice(0, 80))

  // GBK 那条：内容必须真的是中文，不是替换符
  const gbkNote = imported.find((x) => x.name === '采购清单.txt')
  if (gbkNote) {
    const full = await ipc(cdp, 'get_note', { id: gbkNote.id })
    const body = full?.v?.content ?? ''
    log(body.includes('采购清单'), 'GBK 正文解码正确', JSON.stringify(body.slice(0, 20)))
    log(body.includes('打印纸'), 'GBK 正文未截断', `${body.length} 字符`)
    log(!body.includes('\uFFFD'), 'GBK 无乱码替换符')
    log(!body.includes('\r'), 'CRLF 已归一为 LF')
    log(gbkNote.title === '采购清单', '标题从首行推导', gbkNote.title)
  } else {
    log(false, 'GBK 文件导入成功', '没找到 采购清单.txt')
  }

  // BOM 那条：BOM 不能进标题
  const bomNote = imported.find((x) => x.name === '周会记录.md')
  if (bomNote) {
    log(bomNote.title === '周会记录', 'BOM 未污染标题', JSON.stringify(bomNote.title))
    const full = await ipc(cdp, 'get_note', { id: bomNote.id })
    log(!(full?.v?.content ?? '').startsWith('\uFEFF'), 'BOM 未进入正文')
  } else {
    log(false, 'md 文件导入成功', '没找到 周会记录.md')
  }

  // 导入的便笺必须真的进列表 —— 只建库不刷新，用户看不到
  await waitFor(cdp, `${JSON.stringify(imported.map((x) => x.title))}.every(t => document.body.innerText.includes(t))`)
  const listAfter = await ipc(cdp, 'list_notes', { query: '', includeTrash: false })
  const titles = (listAfter?.v ?? []).map((n) => n.title)
  log(titles.includes('采购清单') && titles.includes('周会记录'), '导入结果出现在列表里', `${titles.length} 条`)

  /* ---------- 11.7 按颜色筛选（FR-07 的筛选部分）----------
   *
   * 前面第 8 段只验证了「设颜色后出现色点」，没验证筛选能不能用。
   * 筛选是颜色标签功能真正的使用场景 —— 设了色却筛不掉等于没做。
   *
   * 旧断言写的是 `filtered >= 0 && filtered <= 7`：左边恒真，右边只是当时
   * 夹具的条数，筛选完全不生效也能绿。第 8 段点的是 .ed-dot[2]（无颜色 / 黄 / 蓝），
   * 也就是蓝色；现在先从 IPC 取「蓝色」的真实条数，
   * 再精确比对 DOM 行数，并要求它确实小于全部条数（证明筛掉了别的颜色）。
   */
  const allBeforeFilter = await ipc(cdp, 'list_notes', { query: '', includeTrash: false })
  const blueBeforeFilter = await ipc(cdp, 'list_notes', {
    query: '',
    color: 'blue',
    includeTrash: false,
  })
  const expectedFiltered = Array.isArray(blueBeforeFilter?.v) ? blueBeforeFilter.v.length : -1
  const totalBeforeFilter = Array.isArray(allBeforeFilter?.v) ? allBeforeFilter.v.length : -1
  const colorFilter = await cdp.eval(`(()=>{
    const dot = [...document.querySelectorAll('.color-filter .cf-dot')]
      .find(b => b.title === '只看蓝色');
    if (!dot) return { ok: false, reason: '找不到「只看蓝色」筛选控件' };
    dot.click();
    return { ok: true, title: dot.title };
  })()`)
  if (expectedFiltered > 0) {
    await waitFor(
      cdp,
      `document.querySelectorAll('.list .item').length === ${expectedFiltered}`,
      5000,
    )
  }
  const filtered = await cdp.eval("document.querySelectorAll('.list .item').length")
  log(
    colorFilter.ok &&
      blueBeforeFilter?.ok === true &&
      allBeforeFilter?.ok === true &&
      expectedFiltered > 0 &&
      filtered === expectedFiltered &&
      expectedFiltered < totalBeforeFilter,
    '按蓝色筛选后列表条数 = IPC 查询结果（且确实筛掉了其他颜色）',
    colorFilter.ok
      ? `列表 ${filtered} 条 / IPC 蓝色 ${expectedFiltered} 条（全部 ${totalBeforeFilter} 条）`
      : colorFilter.reason,
  )

  /* ---------- 12. 数据一致性 ---------- */
  const live = await listNotes(cdp)
  // 6 条示例 + 浮层新增 1 条 + 11.6b 导入的 2 条 = 9。Ctrl+N 建的空便笺应被自动丢弃。
  // 导入条数从实际结果读，不写死 —— 以后给导入段加样本时不会假失败。
  const expectTotal = 6 + 1 + imported.length
  log(
    Array.isArray(live) && live.length === expectTotal,
    `便笺总数 = 6 示例 + 1 浮层新增 + ${imported.length} 导入（空草稿已丢弃）`,
    live ? `实际 ${live.length} 条` : 'IPC 失败',
  )

  // 空草稿应当根本没被创建 —— 用 openTodos 反推不行（空正文也是 0），
  // 改为直接确认每条便笺都有标题。标题由正文首行提取，空正文必然无标题。
  // 注意 list_notes 的 snippet 只在带搜索词时才有值，不能拿它判空。
  const untitled = (live || []).filter((n) => !n.title || !n.title.trim())
  log(untitled.length === 0, '库存中无空便笺（空草稿被丢弃）', `无标题 ${untitled.length} 条`)

  // 回收站里应还留着本次删除又撤销过的那条 —— 数量 ≥ 0 即结构可用。
  // 原先查 PRAGMA integrity_check；改走 IPC 后没有对应命令，
  // 改为验证「活跃 + 回收站」两个视图都能正常返回，等价于表结构完好。
  const trashed = await ipc(cdp, 'list_trash')
  log(Array.isArray(trashed?.v), '回收站视图可正常读取', trashed?.ok ? `${trashed.v.length} 条` : trashed?.e)

  // ---------- 键盘流与搜索命中定位（v0.3.0）----------
  //
  // 目标：「不碰鼠标走完 搜索 → 选中 → 改 → 存」。
  // 造一条长便笺，把关键词放在很靠后的位置 —— 短文本根本测不出「定位」，
  // 因为 scrollTop 永远是 0，那种断言是假绿。
  const longId = await cdp.eval(`(async () => {
    const filler = '这是用于占位的正文句子，长度接近真实便笺。'
    const lines = []
    for (let i = 0; i < 80; i++) lines.push(filler)
    const content = '长文检索' + String.fromCharCode(10) + lines.join(String.fromCharCode(10)) + String.fromCharCode(10) + '目标词XYZ' + String.fromCharCode(10) + lines.join(String.fromCharCode(10))
    return await window.__TAURI__.core.invoke('create_note', { content, color: null, allowEmpty: true })
  })()`)
  log(!!longId, '造了一条长便笺用于定位测试')

  const kb = await cdp.eval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    // 前面的用例点过颜色筛选，不清掉的话这里搜不到任何东西 ——
    // 列表为空，方向键与回车自然什么都不做，四项断言全会假失败。
    const on = document.querySelector('.cf-dot.on, .cf-none.on')
    if (on) on.click()
    await sleep(350)

    const inp = document.querySelector('.search-wrap input')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(inp, '目标词XYZ')
    inp.dispatchEvent(new Event('input', { bubbles: true }))
    await sleep(450)   // 搜索有 140ms 防抖，等它过
    inp.focus()

    // ① 搜索框按 ↓：焦点进入列表
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await sleep(250)
    const focusInList = !!document.activeElement?.classList?.contains('item')
    const focusedRow = document.activeElement?.dataset?.id ?? null

    // ② 回车：焦点交给正文，并滚到命中处
    inp.focus()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await sleep(400)
    const ta = document.getElementById('edBody')
    return {
      focusInList,
      focusedRow,
      activeIsBody: document.activeElement?.id === 'edBody',
      scrollTop: ta ? Math.round(ta.scrollTop) : -1,
      selectionAt: ta ? ta.selectionStart : -1,
      hasMatchAtCaret: ta ? ta.value.slice(ta.selectionStart, ta.selectionStart + 5) === '目标词XY' : false,
    }
  })()`)

  log(kb.focusInList, '搜索框按 ↓ 进入列表', kb.focusedRow ? `焦点在 ${kb.focusedRow}` : '')
  log(kb.activeIsBody, '回车把焦点交给正文')
  log(kb.scrollTop > 200, '长便笺打开后滚到命中处', `scrollTop=${kb.scrollTop}px`)
  log(kb.hasMatchAtCaret, '命中文字被选中', `光标在 ${kb.selectionAt}`)

  // ③ Ctrl+; 插入时间戳
  const stamp = await cdp.eval(`(async () => {
    const ta = document.getElementById('edBody')
    if (!ta) return { head: '', missing: true }
    ta.focus()
    ta.setSelectionRange(0, 0)
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: ';', code: 'Semicolon', ctrlKey: true, bubbles: true }))
    await new Promise((r) => setTimeout(r, 200))
    return { head: ta.value.slice(0, 20), missing: false }
  })()`)
  log(
    !stamp.missing && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} /.test(stamp.head),
    'Ctrl+; 在光标处插入时间戳',
    stamp.missing ? '正文框不存在' : stamp.head,
  )

  // 清掉搜索，恢复全量列表
  await cdp.eval(`(async () => {
    const inp = document.querySelector('.search-wrap input')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(inp, '')
    inp.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  await new Promise((r) => setTimeout(r, 400))

  // GitHub 同步：默认未登录、未绑定仓库。这里只读本地状态，不联网；
  // 命令没注册或状态结构变了会在这里红。
  const gs = await ipc(cdp, 'github_status')
  log(
    gs?.ok && gs.v?.loggedIn === false && gs.v?.repo === null,
    'GitHub 同步默认未登录且未绑定仓库',
    gs?.ok ? `configured=${gs.v.configured} noteCount=${gs.v.noteCount}` : gs?.e,
  )

  // ---------- 规模压测（仅 --scale）----------
  //
  // 平时不跑：往测试库里灌 5000 条要十几秒，绝大多数改动不需要它。
  // 但它回答一个平时答不出的问题 —— 「便笺攒到几千条，这个应用还可用吗」。
  //
  // 只打印数字、不做断言：性能跟机器强相关，断言会把 e2e 变成随机变红的
  // 性能测试。这里要的是每次改动能看到趋势。
  if (process.argv.includes('--scale')) {
    console.log('\n===== 规模压测（5000 条）=====')
    const tSeed = Date.now()
    const seeded = await cdp.eval(`(async () => {
      const inv = window.__TAURI__.core.invoke
      const t = performance.now()
      for (let i = 0; i < 5000; i++) {
        await inv('create_note', {
          // 这里不要用反斜杠转义写换行：整段代码包在模板字符串里，
          // 转义会被提前解释成真换行，注入过去就是「字符串未闭合」的 SyntaxError。
          content: '压测便笺 ' + i + String.fromCharCode(10) + '这是一段用于测列表与搜索的正文，长度接近真实便笺。',
          color: null,
          allowEmpty: true,
        })
      }
      return performance.now() - t
    })()`)
    console.log(`  写入 5000 条          ${Math.round(seeded)} ms（含 IPC 往返，端到端 ${Date.now() - tSeed} ms）`)

    // 先确认这批数据真的进了库（否则后面的「1 行」全是假象）
    const all = await ipc(cdp, 'list_notes', { query: '', includeTrash: false })
    console.log(`  库中总条数            ${all?.ok ? all.v.length : '读取失败'}`)

    // 前面有用例点过颜色筛选，不清掉的话列表只剩那一条 —— 量出来的是
    // 「筛完的结果有多快」，不是「几千条有多快」。
    await cdp.eval(`(() => {
      const on = document.querySelector('.cf-dot.on, .cf-none.on')
      if (on) on.click()
      return true
    })()`)
    await new Promise((r) => setTimeout(r, 400))

    // 搜索与清空都走 UI 输入事件，测的是「用户感知到的延迟」：IPC + 结果渲染。
    //
    // 采样判据要两步，缺一不可：
    //   1. 先等行数**从初始值发生变化** —— 列表刷新是异步的（IPC 回来才 setState），
    //      只用「连续 N 帧不变」会把刷新前的旧值当成已稳定。上一版就是这么测出
    //      「渲染 1 行」的假数字。
    //   2. 变化后再等连续 3 帧不变，确认渲染落定（React 可能分多次提交）。
    const drive = (value) => cdp.eval(`(async () => {
      const inp = document.querySelector('.search-wrap input')
      if (!inp) return null
      const count = () => document.querySelectorAll('.item').length
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      const initial = count()
      const t = performance.now()
      set.call(inp, ${JSON.stringify(value)})
      inp.dispatchEvent(new Event('input', { bubbles: true }))
      let changed = false
      let last = initial
      let stable = 0
      while (performance.now() - t < 5000) {
        await new Promise((r) => requestAnimationFrame(r))
        const n = count()
        if (!changed) {
          if (n !== initial) changed = true
          last = n
          continue
        }
        if (n === last) {
          if (++stable >= 3) break
        } else {
          stable = 0
          last = n
        }
      }
      return { ms: Math.round(performance.now() - t), rows: last, changed }
    })()`)

    const search = await drive('压测便笺 4999')
    if (search) console.log(`  搜索到出结果          ${search.ms} ms（命中 ${search.rows} 行）`)

    const list = await drive('')
    if (list) console.log(`  清空搜索→全量列表     ${list.ms} ms（渲染 ${list.rows} 行）`)

    // 滚到底：等到最后一帧，看长列表滚动是否还有响应
    const scroll = await cdp.eval(`(async () => {
      const box = document.querySelector('.list')
      if (!box) return null
      const t = performance.now()
      box.scrollTop = box.scrollHeight
      let last = -1
      let stable = 0
      while (performance.now() - t < 3000) {
        await new Promise((r) => requestAnimationFrame(r))
        const y = Math.round(box.scrollTop)
        if (y === last) {
          if (++stable >= 3) break
        } else {
          stable = 0
          last = y
        }
      }
      return { ms: Math.round(performance.now() - t), top: last, h: Math.round(box.scrollHeight) }
    })()`)
    if (scroll) console.log(`  滚动到底              ${scroll.ms} ms（内容高 ${scroll.h}px）`)

    /* ---------- 结构性断言（不是性能断言）----------
     *
     * 只断「窗口化还在生效」，不断耗时：耗时跟机器强相关，断言它会把 e2e
     * 变成会随机变红的性能测试 —— 这个仓库明确不干那种事。
     * 能挡住的是真会把功能弄坏的回归：全量渲染回来（节点数暴涨）、
     * 占位高度算错（拖到底落不到底）、最后一行被裁。
     */
    const st = await cdp.eval(`(async () => {
      const box = document.querySelector('.list')
      const rows = () => [...document.querySelectorAll('.item')]
      const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const cs = getComputedStyle(box)
      const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
      box.scrollTop = 0
      await raf()
      const top = rows().map((el) => el.getBoundingClientRect())
      const rowH = top.length ? top[0].height : 0
      box.scrollTop = box.scrollHeight
      await raf()
      const br = box.getBoundingClientRect()
      const all = rows().map((el) => el.getBoundingClientRect())
      const shown = all.filter((r) => r.bottom > br.top && r.top < br.bottom)
      const last = shown[shown.length - 1]
      return {
        topRows: top.length,
        rowH: Math.round(rowH * 100) / 100,
        content: Math.round(box.scrollHeight - pad),
        scrollTop: Math.round(box.scrollTop),
        maxScroll: Math.round(box.scrollHeight - box.clientHeight),
        lastBottom: last ? Math.round(last.bottom) : null,
        boxBottom: Math.round(br.bottom),
        notes: Number((document.querySelector('.foot-count')?.textContent || '').replace(/[^0-9]/g, '')),
      }
    })()`)
    if (st) {
      console.log(`  结构断言             顶部挂 ${st.topRows} 行、行高 ${st.rowH}px、内容高 ${st.content}px、共 ${st.notes} 条`)
      log(st.topRows > 4 && st.topRows <= 60, '顶部只挂一屏的行（窗口化生效）', `${st.topRows} 行 / 共 ${st.notes} 条`)
      const expect = st.notes * st.rowH
      log(
        expect > 0 && Math.abs(st.content - expect) / expect < 0.01,
        '占位高度 ≈ 条数 × 均行高',
        `${st.content} vs ${Math.round(expect)}（容差 1%）`,
      )
      log(Math.abs(st.scrollTop - st.maxScroll) <= 2, '滚动条能到底', `${st.scrollTop} / ${st.maxScroll}`)
      log(
        st.lastBottom !== null && st.lastBottom <= st.boxBottom + 1,
        '最后一行完整可见（没被裁）',
        `底 ${st.lastBottom} / 视口 ${st.boxBottom}`,
      )
    }
  }

  await cdp.shot('11-最终')

  // ---------- 性能基线 ----------
  //
  // 不做断言（不同机器差异太大，断言会把 e2e 变成"性能测试"而频繁变红），
  // 只把数字打出来，让人每次都看到。数字来自 src/lib/perf.ts 的打点：
  //   boot       依赖与 CSS 加载完、首次渲染前
  //   ready      frontendReady 之前（窗口就是在这一步之后显示的）
  //   switch:*   切换便笺的起止（遮罩撤掉、正文就位）
  //
  // 这些是「本机实测」，不是估算值；换机器会变，所以只作趋势参考。
  try {
    const marks = await cdp.eval('window.__perf ? JSON.stringify(window.__perf) : null')
    if (marks) {
      const list = JSON.parse(marks)
      const at = (n) => list.find((e) => e.name === n)?.t ?? null
      const gap = (a, b) => {
        const x = at(a)
        const y = at(b)
        return x === null || y === null ? null : y - x
      }
      console.log('\n===== 性能基线（本机实测，非断言）=====')
      console.log(`  boot → ready        ${gap('boot', 'ready') ?? '—'} ms（脚本就绪到界面可用）`)
      const switches = []
      for (let i = 0; i < list.length; i++) {
        if (list[i].name !== 'switch:start') continue
        const end = list.slice(i + 1).find((e) => e.name === 'switch:end')
        if (end) switches.push(end.t - list[i].t)
      }
      if (switches.length) {
        const avg = Math.round(switches.reduce((a, b) => a + b, 0) / switches.length)
        console.log(`  切换便笺            ${switches.length} 次，均值 ${avg} ms，最大 ${Math.max(...switches)} ms`)
      } else {
        console.log('  切换便笺            本次无切换记录')
      }
    }
  } catch {
    /* 打点读不到不影响验收结论 */
  }

  cdp.close()

  return finish(0, { attach })
}

function finish(code, opts = {}) {
  // attach 模式不要杀进程 —— 那个实例是别人（dev 编排脚本）启动的，
  // 由它自己回收。这里杀了会让编排脚本以为应用崩溃。
  // 传入实际 EXE：用 --exe 驱动 release / 自定义产物时，默认 debug 路径匹配不到它。
  if (!opts.attach) killTestApp(EXE)
  console.log('\n===== 汇总 =====')
  const passed = results.filter((r) => r.ok).length
  console.log(`${passed}/${results.length} 通过`)
  for (const r of results) if (!r.ok) console.log(`  FAIL: ${r.name}  ${r.detail || ''}`)
  process.exit(code === 0 && passed === results.length ? 0 : 1)
}

main().catch((e) => {
  console.error('FATAL', e)
  finish(1, { attach: process.argv.includes('--attach') })
})
