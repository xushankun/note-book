/**
 * 桌面贴纸窗的多窗口验收。
 *
 * 这是「多窗口」这件事唯一能自动验证的地方：jsdom 里没有第二个窗口，
 * 单测再全也证明不了贴纸窗真的开出来了、真的能勾、关掉真的少一个。
 *
 * 验十件事：
 *   1. 贴纸窗作为独立 CDP target 出现，尺寸与内容都对
 *   2. 主窗开着同一条 → 贴纸只读，点不动
 *   3. 主窗切走 → 贴纸转为可写，勾一下真的写进正文
 *   4. 勾选结果对主窗可见（跨窗口同步）
 *   5. 移动贴纸后位置落盘，且**主窗自己的窗口记录没被改动**
 *   6. 主窗收进托盘 → 贴纸解锁且真能写；叫回来后重新只读
 *      （这条防的是 WebView2 隐藏时不发 visibilitychange 导致的「永久只读」）
 *   7. 贴纸跟随主题变浅变深，且圆角真的生效（body 透明 + radius 非 0）
 *   8. 点贴纸的 × → target 数真的少一个（不是变隐藏）
 *   9. 便笺进回收站 → 贴纸窗消失，记录留下（恢复后能贴回来）
 *  10. 重启后贴纸连同位置一起贴回来
 *
 * Alt+Tab 是否出现、置顶的 z-order、无边框拖拽手感这三项 CDP 读不到，
 * 只能人工确认，不在这里假装覆盖。同理「圆角在桌面上看起来对不对」
 * 也只能读配置到位，真实观感要人眼确认。
 *
 * 用法：node .shots/probe-sticker.mjs
 */

import { spawn } from 'node:child_process'
import { resetTestDataDir, childEnv, ROOT, prepareTestApp, killTestApp } from './lib/testenv.mjs'
import { pickMainTarget, pickStickerTarget, countStickerTargets } from './lib/cdp-targets.mjs'
import { resolveExe } from './lib/exe.mjs'

const EXE = resolveExe()
const PORT = 9222
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? 'OK ' : '!! '} ${name}${detail ? ` — ${detail}` : ''}`)
}

let mid = 0
class CDP {
  constructor(ws) {
    this.ws = ws
    this.pending = new Map()
    ws.addEventListener('close', () => {
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error('CDP 连接断开'))
      }
      this.pending.clear()
    })
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data)
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject, timer } = this.pending.get(m.id)
        clearTimeout(timer)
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
  send(method, params = {}, timeoutMs = 15000) {
    const id = ++mid
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`CDP 超时（${timeoutMs}ms）: ${method}`))
        }
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e)
      }
    })
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    })
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
    return r.result?.value
  }
}

const listTargets = () =>
  fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(3000) }).then((r) =>
    r.json(),
  )

async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const l = await listTargets().catch(() => [])
    const v = fn(l)
    if (v) return v
    await sleep(200)
  }
  return null
}

const INVOKE = 'window.__TAURI_INTERNALS__.invoke'

async function main() {
  prepareTestApp(EXE)
  resetTestDataDir()
  const child = spawn(EXE, [], { env: childEnv(), stdio: 'ignore' })

  const mainTarget = await waitFor(pickMainTarget, 40000)
  if (!mainTarget) throw new Error('主窗 CDP 未就绪')
  const main = await CDP.connect(mainTarget.webSocketDebuggerUrl)
  await main.send('Runtime.enable')
  await main.send('Page.enable')
  await sleep(1800)

  console.log('\n--- 1. 建便笺并贴到桌面 ---')
  await main.eval(`(() => {
    const b = [...document.querySelectorAll('button')].find(x => (x.title||'').includes('新建') || x.title === '新建一条');
    if (b) b.click();
  })()`)
  await sleep(900)
  await main.eval(`(() => {
    const ta = document.querySelector('#edBody');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '- [ ] ZZ待办甲\\n- [x] ZZ待办乙\\n普通一行');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await sleep(1500)

  const ids = await main.eval(`(async () => {
    const notes = await ${INVOKE}('list_notes', { query: '', includeTrash: false });
    const hit = notes.find(n => (n.title || '').includes('ZZ待办甲'));
    return hit ? { id: hit.id, count: notes.length } : null;
  })()`)
  check('便笺建好并能按标题找到', !!ids, ids ? `id=${ids.id}，共 ${ids.count} 条` : '没找到')
  if (!ids) throw new Error('建便笺失败')

  const menuOk = await main.eval(`(() => {
    const rows = [...document.querySelectorAll('.list .item')];
    const row = rows.find(r => (r.textContent || '').includes('ZZ待办甲')) || rows[0];
    if (!row) return 'no row';
    const b = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: b.x + 12, clientY: b.y + 12 }));
    return 'sent';
  })()`)
  await sleep(500)
  const clicked = await main.eval(`(() => {
    const it = [...document.querySelectorAll('.ctx-item, .ctx button, .ctxmenu button, [role="menuitem"]')]
      .find(e => (e.textContent || '').includes('贴到桌面'));
    if (!it) return 'no item';
    it.click();
    return 'clicked';
  })()`)
  check('右键菜单含「贴到桌面」且可点', clicked === 'clicked', `${menuOk}/${clicked}`)

  const stList = await waitFor((l) => (countStickerTargets(l) > 0 ? l : null), 15000)
  check('贴纸窗作为独立 target 出现', !!stList, stList ? `${countStickerTargets(stList)} 个` : '超时')
  if (!stList) throw new Error('贴纸窗没开出来，后续无从验证')

  const stickerTarget = pickStickerTarget(stList, ids.id) || pickStickerTarget(stList)
  const sticker = await CDP.connect(stickerTarget.webSocketDebuggerUrl)
  await sticker.send('Runtime.enable')
  await sleep(1400)

  // Tauri 自定义命令已在 build.rs 进 AppManifest，贴纸 capability 只放行实际用到的那几条。
  // 这里从贴纸窗直接调用主窗命令，必须被 ACL 拒绝（证明「只读」不再只是约定）。
  const aclDenied = await sticker.eval(`(async () => {
    try {
      await ${INVOKE}('list_notes', { query: '', includeTrash: false });
      return { denied: false, msg: 'command unexpectedly succeeded' };
    } catch (e) {
      return { denied: true, msg: String(e).slice(0, 160) };
    }
  })()`)
  check('贴纸窗不能调用主窗的 list_notes（ACL 默认拒绝）',
    aclDenied && aclDenied.denied === true, aclDenied?.msg || '')

  const info = await sticker.eval(`(() => ({
    w: Math.round(window.outerWidth), h: Math.round(window.outerHeight),
    rows: document.querySelectorAll('.sk-todo').length,
    plain: (document.body.innerText || '').includes('普通一行'),
    title: (document.querySelector('.sk-title') || {}).textContent || '',
  }))()`)
  check('贴纸窗渲染了标题、2 条待办与普通行',
    info.rows === 2 && info.plain && info.title.includes('ZZ待办甲'), JSON.stringify(info))
  check('贴纸窗尺寸在合理范围', info.w >= 180 && info.w <= 700 && info.h >= 140 && info.h <= 1000,
    `${info.w}×${info.h}`)

  /* 顶栏三个动作的命中区。
   *
   * 这条是「太小了点不准」反复回归的地方：20px/13px → 26px/16px → 30px/18px，
   * 每次都是同一句反馈。尺寸只写在 CSS 里，改样式时没人会想起有这个约束，
   * 所以在这里钉一个下限 —— 命中区 < 28 就是又退回去了。
   * 图标按 24 栅格算，小于 17px 时笔画会细到在壁纸上糊掉。 */
  const acts = await sticker.eval(`(() => {
    return [...document.querySelectorAll('.sk-act')].map(b => {
      const r = b.getBoundingClientRect();
      const svg = b.querySelector('svg');
      const ic = svg ? svg.getBoundingClientRect() : null;
      return {
        label: b.getAttribute('aria-label') || b.title || '',
        w: Math.round(r.width), h: Math.round(r.height),
        sw: ic ? Math.round(ic.width) : 0,
      };
    });
  })()`)
  const actsOk = acts.length === 3 && acts.every((a) => a.w >= 28 && a.h >= 28 && a.sw >= 17)
  check('贴纸顶栏三个动作的命中区 ≥28px、图标 ≥17px', actsOk,
    acts.map((a) => `${a.w}×${a.h}/${a.sw}`).join(' '))

  console.log('\n--- 2. 主窗开着同一条 → 只读 ---')
  const locked = await sticker.eval(`(() => {
    const row = document.querySelector('.sk-todo');
    const before = row.className;
    row.click();
    return { hasLock: !!document.querySelector('.sk-lock'), before, after: row.className };
  })()`)
  check('主窗开着同一条时贴纸显示只读提示', locked.hasLock === true)
  check('只读态下点击不改变勾选', locked.before === locked.after)

  console.log('\n--- 3. 主窗切走 → 可写，并能勾 ---')
  await main.eval(`(() => {
    const rows = [...document.querySelectorAll('.list .item')];
    const other = rows.find(r => !(r.textContent || '').includes('ZZ待办甲'));
    if (other) other.click();
  })()`)
  await sleep(1800)

  const unlocked = await sticker.eval(`!document.querySelector('.sk-lock')`)
  check('主窗切走后贴纸转为可写', unlocked === true)

  const toggled = await sticker.eval(`(async () => {
    const row = document.querySelector('.sk-todo');
    row.click();
    await new Promise(r => setTimeout(r, 1000));
    return { done: row.className.includes('done') };
  })()`)
  check('贴纸窗勾上第一项待办', toggled.done === true)

  const synced = await main.eval(`(async () => {
    const notes = await ${INVOKE}('list_notes', { query: '', includeTrash: false });
    const hit = notes.find(n => (n.title || '').includes('ZZ待办甲'));
    if (!hit) return 'not found';
    const full = await ${INVOKE}('get_note', { id: hit.id });
    return { openTodos: hit.openTodos, first: (full.content || '').split('\\n')[0] };
  })()`)
  // 两项待办都勾完了，未完成数应当是 0（不是 1）；正文首行要变成 [x]
  check('勾选结果对主窗可见（跨窗口同步）',
    !!synced && synced.openTodos === 0 && String(synced.first).includes('[x]'), JSON.stringify(synced))

  console.log('\n--- 4. 移动贴纸后位置落盘，且不动主窗记录 ---')
  const mainGeomBefore = await main.eval(`({ w: Math.round(window.outerWidth), h: Math.round(window.outerHeight), x: Math.round(window.screenX), y: Math.round(window.screenY) })`)
  // 落点必须按**当前屏幕**算。
  //
  // 曾经写死 (1234,321)：本机屏幕 2560 宽时没问题，CI runner 屏幕小，
  // 那个点落在屏幕外 —— 而 read_valid_geometry 会**故意**拒绝保存屏幕外的
  // 坐标（防「窗口跑到看不见的地方，下次启动还原不回来」）。
  // 那是正确行为，错的是这个测试假设了大屏幕。
  const moved = await sticker.eval(`(async () => {
    const w = window.__TAURI__.window;
    const x = 60;
    const y = 140;
    await w.getCurrentWindow().setPosition(new w.PhysicalPosition(x, y));
    await new Promise(r => setTimeout(r, 900));
    return { x, y };
  })()`)
  await sleep(1300)

  const authored = await main.eval(`(async () => {
    const rows = await ${INVOKE}('list_stickers');
    return rows.map(r => ({ id: r.noteId, x: r.x, y: r.y }));
  })()`)
  const mine = Array.isArray(authored) ? authored.find((g) => g.id === ids.id) : null
  // 位置落盘可能被节流推迟，允许再等一轮
  const settled = mine && mine.x === moved.x && mine.y === moved.y
    ? mine
    : await main.eval(`(async () => {
        await new Promise(r => setTimeout(r, 800));
        const rows = await ${INVOKE}('list_stickers');
        const hit = rows.find(r => r.noteId === ${JSON.stringify(ids.id)});
        return hit ? { id: hit.noteId, x: hit.x, y: hit.y } : null;
      })()`)
  check('贴纸位置已落盘', !!settled && settled.x === moved.x && settled.y === moved.y,
    `期望 ${JSON.stringify(moved)}，实得 ${JSON.stringify(settled ?? mine)}`)

  const mainGeomAfter = await main.eval(`({ w: Math.round(window.outerWidth), h: Math.round(window.outerHeight), x: Math.round(window.screenX), y: Math.round(window.screenY) })`)
  check('移动贴纸没有动到主窗的尺寸与位置',
    JSON.stringify(mainGeomBefore) === JSON.stringify(mainGeomAfter),
    `${JSON.stringify(mainGeomBefore)} → ${JSON.stringify(mainGeomAfter)}`)

  console.log('\n--- 5. 主窗收进托盘 → 贴纸必须解锁 ---')
  // 这一段防的是「主窗藏起来了，贴纸却永远显示主窗正在编辑」。
  // 真实原因是 WebView2 在 hide() 之后不触发 visibilitychange，
  // 所以「藏起来了」只能由后端发事件 —— 这里验的就是那条链路真的通了。
  await main.eval(`(async () => {
    // 先把主窗切回这条便笺，制造「主窗正在编辑」的局面
    const rows = [...document.querySelectorAll('.list .item')];
    const hit = rows.find(r => (r.textContent || '').includes('ZZ待办甲'));
    if (hit) hit.click();
  })()`)
  await sleep(1500)
  const lockedBeforeHide = await sticker.eval(`!!document.querySelector('.sk-lock')`)
  check('前提：主窗正看着这条时贴纸是只读的', lockedBeforeHide === true)

  await main.eval(`(async () => {
    // 必须走命令，不能 window.hide()：后者绕过后端，
    // 贴纸收不到「主窗藏了」的通知 —— 那正是这条验收要防的 bug。
    await ${INVOKE}('hide_main_window');
  })()`)
  await sleep(3000)

  const unlockedAfterHide = await sticker.eval(`!document.querySelector('.sk-lock')`)
  check('主窗收进托盘后贴纸转为可写（不是永远锁死）', unlockedAfterHide === true)

  // 真的能勾 —— 「看起来解锁了」和「实际能写」是两件事
  const writeAfterHide = await sticker.eval(`(async () => {
    const row = document.querySelector('.sk-todo');
    const before = row.className;
    row.click();
    await new Promise(r => setTimeout(r, 1200));
    return { changed: row.className !== before };
  })()`)
  check('解锁后勾选真的写进去了', writeAfterHide.changed === true)

  // 叫回主窗：它重新获得焦点时必须重新声明，贴纸重新变只读。
  // 用 show + set_focus 走真实唤出路径 —— 与托盘、Alt+Tab、点任务栏图标
  // 殊途同归（前端就是靠焦点判断「我又在前台了」）。
  await main.eval(`(async () => {
    const w = window.__TAURI__.window.getCurrentWindow();
    await w.show();
    await w.setFocus();
  })()`)
  await sleep(3000)
  const backToLocked = await sticker.eval(`!!document.querySelector('.sk-lock')`)
  check('主窗重新显示后贴纸恢复只读', backToLocked === true)

  console.log('\n--- 6. 贴纸跟随主题，且圆角真的生效 ---')
  // 浅色用户贴出来是一块深色板子 —— 那是贴纸窗完全没应用主题。
  // 这里直接切到浅色再看根节点的 data-theme 与背景色。
  await main.eval(`(async () => {
    const s = await ${INVOKE}('get_settings');
    s.theme = 'light';
    await ${INVOKE}('update_settings', { settings: s });
  })()`)
  await sleep(1200)

  const lightLook = await sticker.eval(`(() => {
    const cs = getComputedStyle(document.body);
    const card = getComputedStyle(document.querySelector('.sticker'));
    return {
      theme: document.documentElement.dataset.theme,
      bodyBg: cs.backgroundColor,
      radius: card.borderTopLeftRadius,
      transparentBody: cs.backgroundColor === 'rgba(0, 0, 0, 0)',
    };
  })()`)
  check('主窗切成浅色后贴纸跟随变浅', lightLook.theme === 'light', JSON.stringify(lightLook))
  check('贴纸 body 透明（圆角要能露出来）', lightLook.transparentBody === true)

  // 圆角只在 body 透明 + 窗口 transparent 时才有视觉效果。
  // CDP 读不到「桌面透出来」这件事，但能确认两处配置都到位：
  // border-radius 非 0，且 body 确实透明。
  check('贴纸圆角已生效（radius 非 0 且 body 透明）',
    lightLook.radius !== '0px' && lightLook.transparentBody === true,
    `radius=${lightLook.radius}`)

  // 切回深色，确认也是双向跟随而不是只认一边
  await main.eval(`(async () => {
    const s = await ${INVOKE}('get_settings');
    s.theme = 'dark';
    await ${INVOKE}('update_settings', { settings: s });
  })()`)
  await sleep(1200)
  const darkLook = await sticker.eval(`(() => ({
    theme: document.documentElement.dataset.theme,
    bg: getComputedStyle(document.querySelector('.sticker')).backgroundColor,
  }))()`)
  check('切回深色贴纸也跟着变深', darkLook.theme === 'dark', JSON.stringify(darkLook))

  console.log('\n--- 7. 点 × 撕掉：target 真的少一个 ---')
  const beforeCount = countStickerTargets(await listTargets())
  await sticker.eval(`(() => {
    const b = [...document.querySelectorAll('.sk-act')].find(e => (e.getAttribute('aria-label') || '').includes('撕掉'));
    b.click();
  })()`)
  const afterList = await waitFor((l) => (countStickerTargets(l) < beforeCount ? l : null), 8000)
  check('点 × 后贴纸 target 消失', !!afterList,
    `${beforeCount} → ${afterList ? countStickerTargets(afterList) : '?'}`)

  const rowsLeft = await main.eval(`(async () => (await ${INVOKE}('list_stickers')).length)()`)
  check('撕掉后记录也删了（不是只关窗）', rowsLeft === 0, `剩 ${rowsLeft} 条`)

  console.log('\n--- 8. 回收站联动 ---')
  await main.eval(`(async () => { await ${INVOKE}('open_sticker', { noteId: ${JSON.stringify(ids.id)} }) })()`)
  const reopenedList = await waitFor((l) => (countStickerTargets(l) > 0 ? l : null), 10000)
  check('再次贴同一条能开出来', !!reopenedList)

  await main.eval(`(async () => { await ${INVOKE}('delete_note', { id: ${JSON.stringify(ids.id)} }) })()`)
  const goneAfterTrash = await waitFor((l) => (countStickerTargets(l) === 0 ? l : null), 8000)
  check('便笺进回收站后贴纸窗关闭', !!goneAfterTrash)

  const keptRows = await main.eval(`(async () => (await ${INVOKE}('list_stickers')).length)()`)
  check('进回收站时记录保留（恢复后能贴回来）', keptRows === 1, `剩 ${keptRows} 条`)

  await main.eval(`(async () => { await ${INVOKE}('restore_note', { id: ${JSON.stringify(ids.id)} }) })()`)
  const back = await waitFor((l) => (countStickerTargets(l) > 0 ? l : null), 10000)
  check('从回收站恢复后贴纸自动贴回来', !!back)

  console.log('\n--- 9. 重启后贴纸自动贴回来（落盘的核心承诺）---')
  // 先把这一张贴纸挪到一个可辨认的位置，重启后用它验证「位置也记住了」
  await sleep(600)
  const stNow = pickStickerTarget(await listTargets(), ids.id) || pickStickerTarget(await listTargets())
  if (stNow) {
    const st = await CDP.connect(stNow.webSocketDebuggerUrl)
    await st.send('Runtime.enable')
    await sleep(800)
    await st.eval(`(async () => {
      const w = window.__TAURI__.window;
      const x = 80;
      const y = 160;
      await w.getCurrentWindow().setPosition(new w.PhysicalPosition(x, y));
      await new Promise(r => setTimeout(r, 900));
    })()`)
    await sleep(600)
  }

  // 关掉整个进程（不是撕掉贴纸），再重新启动 —— 记录必须还在
  killTestApp(EXE)
  await sleep(1500)

  const child2 = spawn(EXE, [], { env: childEnv(), stdio: 'ignore' })
  try {
    const mainAfter = await waitFor(pickMainTarget, 40000)
    check('重启后主窗正常起来', !!mainAfter)
    const restored = await waitFor((l) => (countStickerTargets(l) > 0 ? l : null), 20000)
    check('重启后贴纸窗自动贴回来', !!restored,
      restored ? `${countStickerTargets(restored)} 个` : '超时')

    if (restored) {
      const rMain = await CDP.connect(mainAfter.webSocketDebuggerUrl)
      await rMain.send('Runtime.enable')
      await sleep(1200)
      const rows = await rMain.eval(`(async () => {
        const list = await ${INVOKE}('list_stickers');
        return list.map(r => ({ id: r.noteId, x: r.x, y: r.y }));
      })()`)
      const hit = Array.isArray(rows) ? rows.find((r) => r.id === ids.id) : null
      // 重启前挪到 (80,160)，这两个数同样是按「任何屏幕都在屏内」选的
      check('重启后位置也记住了', !!hit && hit.x === 80 && hit.y === 160, JSON.stringify(hit))

      // 重启后主窗默认选中第一条 —— 如果贴纸那条恰好是第一条，它就会被
      // 判成「主窗正在编辑」，这条断言跟着假红。实测踩过（2026-12-12）：
      // 同一份代码上一次跑绿、下一次跑红，差别只是种子便笺的排序。
      // 所以这里先**明确**把主窗切到另一条，再验「贴纸解锁」这条规则本身。
      const switched = await rMain.eval(`(() => {
        const rows = [...document.querySelectorAll('.item')].filter(e => e.dataset.id !== ${JSON.stringify(ids.id)});
        if (!rows.length) return { ok: false, why: '只有贴纸那一条便笺' };
        rows[0].click();
        return { ok: true, id: rows[0].dataset.id };
      })()`)
      check('重启后能把主窗切到别的便笺（为下一条断言准备）', switched?.ok === true, JSON.stringify(switched))
      await sleep(1000)

      const st2t = pickStickerTarget(restored, ids.id) || pickStickerTarget(restored)
      const st2 = await CDP.connect(st2t.webSocketDebuggerUrl)
      await st2.send('Runtime.enable')
      await sleep(900)
      const stillTogglable = await st2.eval(`!document.querySelector('.sk-lock')`)
      check('重启后贴纸仍可勾选（没有被误判为主窗正在编辑）', stillTogglable === true)
    }
  } finally {
    killTestApp(EXE)
  }

  console.log('\n===== 汇总 =====')
  const bad = results.filter((r) => !r.ok)
  console.log(`${results.length - bad.length}/${results.length} 通过`)
  for (const b of bad) console.log(`  未通过：${b.name}`)
  process.exit(bad.length ? 1 : 0)
}

main().catch((e) => {
  console.error('失败：', e.message)
  killTestApp(EXE)
  process.exit(1)
})
