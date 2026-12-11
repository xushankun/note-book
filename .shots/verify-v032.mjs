/**
 * 本轮改动的视觉与交互核对。
 *
 * 覆盖这几件事，都是 jsdom 测不出来的（没有布局引擎、没有真实字体解码）：
 *   1. 空状态图标是否与文字水平居中
 *   1b. 标题栏 logo 是否真的画出来了、与「便笺」是否垂直居中
 *   2. 待办按钮的徽标位置是否贴在图标角上（不是跑到工具条右侧）
 *   3. 待办抽屉能否打开、条目顺序是否与正文一致
 *   4. 点待办条目 = 勾选（不是跳转），且勾选后位置不变
 *   4b. 悬停的「定位」按钮才跳正文
 *   5. Ctrl+Enter 是否把当前行变成待办，而不是往下插一行
 *   5b. 选中多行时 Ctrl+Enter 是否每一行都变待办（真实选区，非模拟）
 *   6. 预设字体未装时是否当场提示（含真机字体探测）
 *
 * 用法：node .shots/verify-v032.mjs
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { fileURLToPath } from 'node:url'
import { resetTestDataDir, childEnv, ROOT, prepareTestApp, killTestApp } from './lib/testenv.mjs'
import { pickMainTarget } from './lib/cdp-targets.mjs'
import { resolveExe } from './lib/exe.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const EXE = resolveExe()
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
      // 只连主窗：贴纸窗也满足「localhost + page」，条件里不排除它会连错。
      const page = pickMainTarget(list)
      if (page && page.webSocketDebuggerUrl) return page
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

  /* ---------- 1b. 标题栏 logo ----------
   *
   * jsdom 能断言"SVG 存在"，但断不了「它是否真的画出来了」——
   * clipPath 引用写错、渐变 id 撞车、viewBox 尺寸不对，在单测里全绿，
   * 在真机上却是一块空白或一个被裁掉一半的图形。这里量它的实际像素盒
   * 和绘制结果：getBBox 有尺寸 + 截图里那块不是纯背景色。
   */
  console.log('\n--- 1b. 标题栏 logo ---')
  const logoBox = await cdp.eval(`(() => {
    const brand = document.querySelector('.tb-brand');
    const svg = brand?.querySelector('svg.tb-logo');
    const bar = document.querySelector('.titlebar');
    if (!brand) return { err: 'no .tb-brand' };
    if (!svg) return { err: 'no svg.tb-logo' };
    if (!bar) return { err: 'no .titlebar' };
    const s = svg.getBoundingClientRect();
    const b = brand.getBoundingClientRect();
    const t = bar.getBoundingClientRect();
    const name = brand.querySelector('.tb-name');
    const n = name ? name.getBoundingClientRect() : null;
    // 图形本身有没有内容：clipPath 里那条 path 的实际包围盒
    let clipBox = null;
    try {
      const p = svg.querySelector('clipPath path');
      const bb = p ? p.getBBox() : null;
      clipBox = bb ? { w: Math.round(bb.width), h: Math.round(bb.height) } : null;
    } catch (e) { clipBox = { err: String(e) }; }
    return {
      svgW: s.width, svgH: s.height,
      // 图标与名字的垂直中心差：并排排版最常见的毛病就是差 1~2px
      iconCenterY: s.top + s.height / 2,
      nameCenterY: n ? n.top + n.height / 2 : null,
      // 图标必须完整落在标题栏内（不能被 34px 的高度裁掉）
      insideBar: s.top >= t.top - 0.5 && s.bottom <= t.bottom + 0.5,
      // 图标在名字左侧
      leftOfName: n ? s.right <= n.left + 0.5 : null,
      brandW: b.width,
      clipBox,
      gradientStops: svg.querySelectorAll('linearGradient stop').length,
    };
  })()`)

  if (logoBox.err) {
    check('标题栏有 logo', false, logoBox.err)
  } else {
    check(
      '标题栏 logo 真的渲染出尺寸',
      logoBox.svgW >= 14 && logoBox.svgH >= 14,
      `${logoBox.svgW.toFixed(1)}×${logoBox.svgH.toFixed(1)}px`,
    )
    check(
      '图标与「便笺」垂直居中',
      logoBox.nameCenterY !== null && Math.abs(logoBox.iconCenterY - logoBox.nameCenterY) <= 1.5,
      `图标中心 ${logoBox.iconCenterY.toFixed(1)} / 文字中心 ${logoBox.nameCenterY?.toFixed(1)}`,
    )
    check('图标完整落在标题栏内', logoBox.insideBar === true)
    check('图标在文字左侧', logoBox.leftOfName === true)
    // clipPath 的那条 path 若写坏了，getBBox 会是 0×0（或直接抛），
    // 表现就是一个空白方块；这里守一道。
    check(
      '折角裁切路径有实际形状',
      !!logoBox.clipBox && logoBox.clipBox.w > 10 && logoBox.clipBox.h > 10,
      JSON.stringify(logoBox.clipBox),
    )
    check('纸张渐变有起止两档', logoBox.gradientStops === 2, `${logoBox.gradientStops} 个 stop`)

    /* 折角方向 —— getBBox 证明不了这件事。
     *
     * 上一版把折角三角写成了缺口**上方**那一半（`M16 1.2 H22.8 V7.92 Z`），
     * 那个三角整个落在剪影之外，被 clipPath 裁得干干净净：
     * getBBox 照样有尺寸、渐变照样两档、单测照样全绿，
     * 而真机上就是「右上角缺了一块，露出窗口背景」。
     * 这种"每个断言都过、东西却没画出来"的缺陷只能靠几何判。
     *
     * 判法是取折角三角形的重心，问 SVG 自己的 hit-test 它到底在不在可见区内：
     * isPointInFill 对剪影路径为真、且该处不该被裁掉。
     */
    const fold = await cdp.eval(`(() => {
      const svg = document.querySelector('.tb-brand svg.tb-logo');
      // 按 fill 找折角，不按 DOM 顺序 —— 顺序变了不该让断言失效
      const foldPath = [...svg.querySelectorAll('g[clip-path] path')]
        .find(p => (p.getAttribute('fill') || '').toUpperCase() === '#FFF4D6');
      const clipPathEl = svg.querySelector('clipPath path');
      if (!foldPath) return { err: '没找到 fill=#FFF4D6 的折角 path' };
      if (!clipPathEl) return { err: '没找到剪影 path' };

      // 折角三角的三个顶点（从 d 里取，避免脚本里再抄一份坐标）
      const nums = (foldPath.getAttribute('d').match(/-?\\d+(\\.\\d+)?/g) || []).map(Number);
      if (nums.length < 6) return { err: 'bad fold d: ' + foldPath.getAttribute('d') };
      const [x1, y1, x2, y2, x3, y3] = nums;
      const cx = (x1 + x2 + x3) / 3, cy = (y1 + y2 + y3) / 3;

      // 重心是否在剪影内（用剪影路径自己的判定，不是自己复刻一套几何）
      const inSilhouette = clipPathEl.isPointInFill(new DOMPoint(cx, cy));

      // 折角必须与剪影的真实边贴合：重心到剪影边界应当很近，
      // 但不能在剪影外。这里用「重心在剪影内」+「折角本身不是满幅三角」两条。
      const bb = foldPath.getBBox();
      return {
        centroid: { x: +cx.toFixed(2), y: +cy.toFixed(2) },
        inSilhouette,
        foldW: +bb.width.toFixed(2), foldH: +bb.height.toFixed(2),
        fill: foldPath.getAttribute('fill'),
      };
    })()`)

    if (fold.err) {
      check('折角三角形可解析', false, fold.err)
    } else {
      check(
        '折角三角形的重心落在纸张剪影内（没被裁掉）',
        fold.inSilhouette === true,
        `重心 (${fold.centroid.x}, ${fold.centroid.y})，剪影内=${fold.inSilhouette}`,
      )
      check(
        '折角是亮色三角且尺寸合理（约 28%）',
        fold.fill?.toUpperCase() === '#FFF4D6' &&
          fold.foldW > 4 &&
          fold.foldW < 9 &&
          Math.abs(fold.foldW - fold.foldH) < 0.6,
        `fill=${fold.fill} ${fold.foldW}×${fold.foldH}`,
      )
    }
  }
  await cdp.shot('v032-1b-titlebar-logo')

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
    // 顺序必须与正文一致：已完成项**留在原位**，不沉底。
    // 旧实现会排成「未做 | 未做 | 已做」，那是"连点勾错"的根源 ——
    // 勾掉一项，下面整体上移，鼠标还在原地就指到了下一项。
    check(
      '已完成项留在原位（不重排）',
      drawer.items.map((i) => i.text).join('|') === '买牛奶|交周报|修打印机',
      drawer.items.map((i) => `${i.text}${i.done ? '(done)' : ''}`).join(' | '),
    )
    check('中间那项是已完成的', drawer.items[1]?.done === true)
    check('进度条有宽度', !!drawer.fillWidth, drawer.fillWidth)
    check('底部写明还剩几项', drawer.footN === '还剩 2 项', drawer.footN)
    // 底部条必须彻底消失，否则正文还是被挤
    check('底部待办条已移除', drawer.hasStrip === false)
  }
  await cdp.shot('v032-3-todo-drawer')

  /* ---------- 4. 点待办条目 = 勾选（不是跳转） ----------
   *
   * v0.3.4 把主点击从「跳回正文」改成了「切换勾选」：勾选是最高频动作，
   * 不该只绑在左边 15px 的小方块上。跳转降级成悬停出现的「定位」按钮。
   * 这段就是钉住这个分工 —— 点文字必须勾上，且**不能**顺带走。
   */
  console.log('\n--- 4. 点待办勾选（不跳转） ---')
  const beforeClick = await cdp.eval(`(() => {
    const items = [...document.querySelectorAll('.todo-item')];
    const target = items.find(el => el.querySelector('.todo-label')?.textContent === '买牛奶');
    return { done: target?.classList.contains('done'), btnCount: document.querySelectorAll('.todo-act').length };
  })()`)

  await cdp.eval(`(() => {
    const label = [...document.querySelectorAll('.todo-label')].find(el => el.textContent === '买牛奶');
    label && label.click();
  })()`)
  await sleep(800)

  const afterClick = await cdp.eval(`(() => {
    const ta = document.querySelector('#edBody');
    const drawer = document.querySelector('.drawer');
    const items = [...document.querySelectorAll('.todo-item')];
    const target = items.find(el => el.querySelector('.todo-label')?.textContent === '买牛奶');
    return {
      beenDone: target?.classList.contains('done'),
      // 顺序不能因为勾选而变化 —— 位置恒定
      order: items.map(el => el.querySelector('.todo-label')?.textContent),
      drawerStillOpen: !!drawer,
      selection: ta ? ta.value.slice(ta.selectionStart, ta.selectionEnd) : null,
      bodyHasX: ta ? ta.value.includes('- [x] 买牛奶') : false,
    };
  })()`)

  check(
    '点文字 = 勾选，写进正文',
    beforeClick.done === false && afterClick.beenDone === true && afterClick.bodyHasX,
    `${beforeClick.done} -> ${afterClick.beenDone}，正文含 [x]：${afterClick.bodyHasX}`,
  )
  check('勾选后抽屉不关（不再被拽走）', afterClick.drawerStillOpen === true)
  check(
    '勾选不跳转（正文没有选中文字）',
    !afterClick.selection,
    `选中 "${afterClick.selection ?? ''}"`,
  )
  check(
    '勾选后条目位置不变',
    afterClick.order.join('|') === '买牛奶|交周报|修打印机',
    afterClick.order.join(' | '),
  )
  // v0.4.1 撤掉了行侧的「复制 / 定位」：它们常驻占 44px 宽，
  // 让长待办更早被挤到第三行，而两个动作都低频、也都有更顺手的替代。
  check('行内不再有复制 / 定位按钮', beforeClick.btnCount === 0, `${beforeClick.btnCount} 个`)

  // 取消勾选：再点一次回到未完成，用来验"勾错了能当场改回来"
  await cdp.eval(`(() => {
    const label = [...document.querySelectorAll('.todo-label')].find(el => el.textContent === '买牛奶');
    label && label.click();
  })()`)
  await sleep(800)
  const untoggled = await cdp.eval(`(() => {
    const items = [...document.querySelectorAll('.todo-item')];
    const target = items.find(el => el.querySelector('.todo-label')?.textContent === '买牛奶');
    return { done: target?.classList.contains('done'), order: items.map(el => el.querySelector('.todo-label')?.textContent) };
  })()`)
  check('再点一次取消勾选，位置仍不变', untoggled.done === false && untoggled.order.join('|') === '买牛奶|交周报|修打印机')
  await cdp.shot('v032-4-toggle')

  /* ---------- 4c. 可访问名没被行内按钮污染 ----------
   *
   * `role="checkbox"` 的默认可访问名会把**所有后代文本**拼进来，于是
   * 每条待办被读成「买牛奶 复制这一条 跳到正文这一行」—— 听起来像
   * 这一项叫「复制这一条」。加 aria-label 后名字才是干净的。
   *
   * 这里查的是**浏览器的无障碍树**而不是 DOM 属性：属性写对了但仍被
   * 后代替换掉的情况，只有树能反映出来。
   */
  const ax = await cdp.send('Accessibility.getFullAXTree')
  const axNodes = ax?.nodes || []
  const cbNodes = axNodes.filter((n) => n.role?.value === 'checkbox' && !n.ignored)
  const names = cbNodes.map((n) => (n.name?.value || '').trim())
  check('无障碍树里有三条待办', cbNodes.length === 3, `${cbNodes.length} 个`)
  check(
    '可访问名就是待办文字（不含「复制这一条」等按钮标签）',
    names.length === 3 && names.every((n) => !n.includes('复制') && !n.includes('跳到正文')),
    JSON.stringify(names),
  )
  // 行内已经没有任何次要动作按钮，无障碍树里也不该残留
  const actButtons = axNodes.filter(
    (n) => n.role?.value === 'button' && ['复制这一条', '跳到正文这一行'].includes(n.name?.value),
  )
  check('无障碍树里也没有这两个按钮', actButtons.length === 0, `${actButtons.length} 个`)

  /* ---------- 4b. 行内只剩勾选框与两行文字 ----------
   *
   *  v0.4.1 撤掉了「复制 / 定位」两个悬停按钮。这段钉两件事：
   * 撤干净（DOM 与样式都不留残骸），以及文字真的拿到整行宽度。
   *
   *  「被截断时悬停浮出全文」靠 scrollHeight/clientHeight 判断，
   *  真实布局下由 TodoDrawer.test.tsx 注入尺寸覆盖；这里验样式侧。
   */
  console.log('\n--- 4b. 行内只剩勾选框与两行文字 ---')
  const inline = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('.todo-item')];
    const label = rows[0]?.querySelector('.todo-label');
    const cs = label ? getComputedStyle(label) : null;
    return {
      acts: document.querySelectorAll('.todo-act').length,
      clamp: cs ? cs.webkitLineClamp : null,
      labelW: label ? label.getBoundingClientRect().width : 0,
      rowW: rows[0] ? rows[0].getBoundingClientRect().width : 0,
      hasTitle: !!(rows[0] && rows[0].getAttribute('title')),
    };
  })()`)
  check('行内没有次要动作按钮', inline.acts === 0, `${inline.acts} 个`)
  check('待办文字最多两行', inline.clamp === '2', String(inline.clamp))
  // 抽屉 400px 宽，扣掉 6px 内缩、15px 勾选框与 10px 间距，文字区应当接近整行；
  // 若还给动作按钮留了位，这个比例会明显偏小。
  check(
    '文字拿到整行宽度',
    inline.labelW > inline.rowW * 0.85,
    `${Math.round(inline.labelW)} / ${Math.round(inline.rowW)}`,
  )
  check('行上不再挂原生 title（悬停改由气泡负责）', inline.hasTitle === false)
  await cdp.shot('v032-4b-inline')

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

  /* ---------- 5b. Ctrl+Enter：选中多行，每行都变待办 ---------- */
  console.log('\n--- 5b. Ctrl+Enter 多行选区 ---')
  // 上一段只验了单行。选中多行时若只看 selectionStart，就只有第一行被改造，
  // 用户最自然的用法（框住三行记事，一次全变待办）会静默少做两行。
  const multiBefore = `第一行记事\n第二行记事\n- [x] 已经是待办\n第四行记事`
  await cdp.eval(`(() => {
    const ta = document.querySelector('#edBody');
    if (!ta) return 'no textarea';
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(multiBefore)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return 'ok';
  })()`)
  await sleep(1000)

  const multi = await cdp.eval(`(() => {
    const ta = document.querySelector('#edBody');
    if (!ta) return { err: 'no textarea' };
    ta.focus();
    // 真实多行选区：从第一行行首开始，框到第三行末尾（跨 3 行，中间那行是已待办）
    const from = 0;
    const to = ta.value.indexOf('已经是待办') + '已经是待办'.length;
    ta.setSelectionRange(from, to);
    const selBefore = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    return { from, to, selBefore };
  })()`)
  await sleep(700)

  const multiAfter = await cdp.eval(`(() => {
    const ta = document.querySelector('#edBody');
    if (!ta) return { err: 'no textarea' };
    return {
      value: ta.value,
      lines: ta.value.split('\\n'),
      sel: ta.value.slice(ta.selectionStart, ta.selectionEnd),
      selLen: ta.selectionEnd - ta.selectionStart,
      focused: document.activeElement === ta,
    };
  })()`)

  if (multi.err || multiAfter.err) {
    check('Ctrl+Enter 多行改造', false, multi.err || multiAfter.err)
  } else {
    // 失败排查时把现场打出来：单单一句「第 1 行变待办 ""」看不出是
    // 选区没设上、还是 draft 被回填覆盖了。
    if (multiAfter.lines.length !== 4 || !multiAfter.lines[0]?.includes('第一行记事')) {
      console.log('  [诊断] 送进去的选区 =', JSON.stringify(multi.selBefore))
      console.log('  [诊断] 编辑器实际值 =', JSON.stringify(multiAfter.value))
      console.log('  [诊断] 行数 =', multiAfter.lines.length)
    }
    const L = multiAfter.lines
    check('第 1 行变待办', L[0] === '- [ ] 第一行记事', JSON.stringify(L[0]))
    check('第 2 行变待办', L[1] === '- [ ] 第二行记事', JSON.stringify(L[1]))
    // 已是待办的行不能被叠成 "- [ ] - [x] ..."
    check('已待办的行原样保留', L[2] === '- [x] 已经是待办', JSON.stringify(L[2]))
    // 选区之外的第四行不能被波及
    check('选区外的行不受影响', L[3] === '第四行记事', JSON.stringify(L[3]))
    check('行数没变', L.length === 4, `${L.length} 行`)
    // 改造后选区仍框住这三行，用户能接着连续操作（比如再按 Ctrl+Enter 之外的键）
    check(
      '改造后选区仍框住这三行',
      multiAfter.selLen > 0 &&
        multiAfter.sel.startsWith('- [ ] 第一行记事') &&
        multiAfter.sel.includes('- [x] 已经是待办'),
      JSON.stringify(multiAfter.sel.slice(0, 40)),
    )
    check('焦点仍在正文', multiAfter.focused)
  }
  await cdp.shot('v032-5b-multiline')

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

  /* ---------- 6b. 字体探测：真的能测出本机有没有某个字体 ----------
   *
   * 这段只能在真 WebView2 里跑 —— jsdom 没有 canvas 布局引擎，
   * 单测那边是靠假 canvas 验逻辑，这里验的是「浏览器真的按宽度区分出来了」。
   */
  console.log('\n--- 6b. 字体探测 ---')
  const detect = await cdp.eval(`(async () => {
    // 直接调用应用里那份探测代码，不再在这里抄一遍。
    // 抄一份的后果是踩过的：源码里族名加引号的修复没有同步到脚本，
    // 脚本继续把哨兵名当裸标识符写进 font 简写，被浏览器静默丢弃，
    // 两次测量都落在默认字体上 —— 于是「微软雅黑未安装」这种假故障
    // 在修好产品代码之后仍然报红。验的必须是被测对象本身。
    if (typeof __nbHasLocalFont !== 'function') return { err: '探测器未暴露' };
    const r = (f) => __nbHasLocalFont(f);
    return {
      ghost: r('绝对不存在的字体名-zzz-999'),
      yahei: r('Microsoft YaHei'),
      kaiti: r('LXGW WenKai'),
      source: r('Source Han Sans SC'),
      sys: r('Segoe UI'),
    };
  })()`)

  if (detect.err) {
    check('字体探测可用', false, detect.err)
  } else {
    // 这四种返回值的含义要分开看：
    //   false —— 确定没装；true —— 确定装了；null —— 测不了，不表态。
    // 全部返回 null 是最危险的一种「绿」：提示不会出现、下拉也不加字，
    // 看着一切正常，其实探测链路整个是断的。所以要显式断言「至少能表态」。
    check(
      '探测器能对本机字体给出结论',
      detect.ghost === false && detect.yahei === true,
      `幽灵=${detect.ghost} 微软雅黑=${detect.yahei}`,
    )

    // 两档预设：只记录实测结论，不做真假断言 —— 跑测试的机器装没装都有可能
    const verdict = (v) => (v === true ? '已装' : v === false ? '未装' : '测不了')
    console.log(
      `  实测：霞鹜文楷 ${verdict(detect.kaiti)}` +
        ` / 思源黑体 ${verdict(detect.source)}` +
        ` / Segoe UI ${verdict(detect.sys)}`,
    )

    // 页面上的提示必须与实测一致：这是「探测 → 界面」这条链路是否接对了的验证
    const ui = await cdp.eval(`(async () => {
      const sel = document.querySelector('.sel');
      if (!sel) return { err: 'no select' };
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      // 切到霞鹜文楷，看提示出不出来
      setter.call(sel, 'kaiti');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise(r => setTimeout(r, 600));
      const warn = document.querySelector('.font-warn');
      const opt = [...sel.options].find(o => o.value === 'kaiti');
      return {
        warnShown: !!warn,
        warnText: warn ? warn.textContent : null,
        optText: opt ? opt.textContent : null,
      };
    })()`)

    if (ui.err) {
      check('字体提示联动', false, ui.err)
    } else {
      const installed = detect.kaiti === true
      check(
        '提示是否出现与实测一致',
        ui.warnShown === !installed,
        `实测${installed ? '已装' : '未装'}，提示${ui.warnShown ? '出现' : '未出现'}`,
      )
      if (ui.warnShown) {
        check('提示里写明了字体名', (ui.warnText || '').includes('霞鹜文楷'))
        check('提示里给了下载地址', (ui.warnText || '').includes('github.com'))
        check('提示里有导入入口', (ui.warnText || '').includes('导入'))
      }
      // 下拉文案也要跟着实测走，不能永远挂着「需自行安装」
      check(
        '下拉文案与实测一致',
        installed ? !(ui.optText || '').includes('需自行安装') : (ui.optText || '').includes('需自行安装'),
        JSON.stringify(ui.optText),
      )
    }
    await cdp.shot('v032-6b-font-detect')
  }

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
