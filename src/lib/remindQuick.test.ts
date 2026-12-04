import { describe, expect, it } from 'vitest'
import {
  atHour,
  in1Hour,
  in20Min,
  nextWeekSameTime,
  quickPicks,
  toLocalInput,
  tomorrow9,
  tonight,
} from './remindQuick'

/** 用本地时区构造时间戳，测试不依赖运行机器的时区。 */
const at = (
  y: number, mo: number, d: number, h = 0, mi = 0, s = 0,
): number => new Date(y, mo - 1, d, h, mi, s, 0).getTime()

const parts = (ts: number) => {
  const d = new Date(ts)
  return {
    y: d.getFullYear(),
    mo: d.getMonth() + 1,
    d: d.getDate(),
    h: d.getHours(),
    mi: d.getMinutes(),
    s: d.getSeconds(),
    ms: d.getMilliseconds(),
  }
}

/* ---------------------------------------------------------------- atHour */

describe('atHour', () => {
  it('返回当天指定整点，分秒毫秒归零', () => {
    const r = atHour(at(2026, 3, 15, 13, 47, 33), 9)
    expect(parts(r)).toEqual({ y: 2026, mo: 3, d: 15, h: 9, mi: 0, s: 0, ms: 0 })
  })

  it('dayOffset=1 落在次日', () => {
    const r = atHour(at(2026, 3, 15, 23, 59), 9, 1)
    expect(parts(r)).toMatchObject({ y: 2026, mo: 3, d: 16, h: 9 })
  })

  it('月末 +1 正确跨月（3/31 → 4/1）', () => {
    const r = atHour(at(2026, 3, 31, 8), 9, 1)
    expect(parts(r)).toMatchObject({ y: 2026, mo: 4, d: 1, h: 9 })
  })

  it('年末 +1 正确跨年（12/31 → 次年 1/1）', () => {
    const r = atHour(at(2026, 12, 31, 20), 9, 1)
    expect(parts(r)).toMatchObject({ y: 2027, mo: 1, d: 1, h: 9 })
  })

  it('闰年 2/28 +1 落到 2/29', () => {
    // 2028 是闰年
    const r = atHour(at(2028, 2, 28, 8), 9, 1)
    expect(parts(r)).toMatchObject({ y: 2028, mo: 2, d: 29, h: 9 })
  })

  it('平年 2/28 +1 落到 3/1', () => {
    // 2026 不是闰年
    const r = atHour(at(2026, 2, 28, 8), 9, 1)
    expect(parts(r)).toMatchObject({ y: 2026, mo: 3, d: 1, h: 9 })
  })

  it('h=0 得到当天零点', () => {
    const r = atHour(at(2026, 6, 10, 18, 30), 0)
    expect(parts(r)).toEqual({ y: 2026, mo: 6, d: 10, h: 0, mi: 0, s: 0, ms: 0 })
  })

  it('h=23 是当天最后一小时而非次日零点', () => {
    const r = atHour(at(2026, 6, 10, 3), 23)
    expect(parts(r)).toMatchObject({ mo: 6, d: 10, h: 23 })
  })
})

/* -------------------------------------------------------------- today+20 */

describe('in20Min / in1Hour', () => {
  it('20 分钟 = 1200000 毫秒', () => {
    expect(in20Min(1000) - 1000).toBe(1_200_000)
  })

  it('1 小时 = 3600000 毫秒', () => {
    expect(in1Hour(1000) - 1000).toBe(3_600_000)
  })

  it('跨零点仍只是单纯加法，不做取整', () => {
    const now = at(2026, 3, 15, 23, 55)
    expect(parts(in20Min(now))).toMatchObject({ d: 16, h: 0, mi: 15 })
  })
})

/* --------------------------------------------------------------- tonight */

describe('tonight', () => {
  it('上午 10 点 → 当天 20:00', () => {
    const r = tonight(at(2026, 3, 15, 10))
    expect(parts(r)).toEqual({ y: 2026, mo: 3, d: 15, h: 20, mi: 0, s: 0, ms: 0 })
  })

  it('19:59 → 仍是当天 20:00', () => {
    const r = tonight(at(2026, 3, 15, 19, 59))
    expect(parts(r)).toMatchObject({ d: 15, h: 20 })
  })

  it('正好 20:00 → 顺延到次日（等于当前时刻视为已过）', () => {
    const r = tonight(at(2026, 3, 15, 20, 0, 0))
    expect(parts(r)).toMatchObject({ d: 16, h: 20 })
  })

  it('20:00 过 1 秒 → 次日 20:00', () => {
    const r = tonight(at(2026, 3, 15, 20, 0, 1))
    expect(parts(r)).toMatchObject({ d: 16, h: 20 })
  })

  it('23:30 深夜 → 次日 20:00', () => {
    const r = tonight(at(2026, 3, 15, 23, 30))
    expect(parts(r)).toMatchObject({ d: 16, h: 20 })
  })

  it('月末顺延正确跨月（3/31 21:00 → 4/1 20:00）', () => {
    const r = tonight(at(2026, 3, 31, 21))
    expect(parts(r)).toMatchObject({ mo: 4, d: 1, h: 20 })
  })

  it('年末顺延正确跨年（12/31 22:00 → 次年 1/1 20:00）', () => {
    const r = tonight(at(2026, 12, 31, 22))
    expect(parts(r)).toMatchObject({ y: 2027, mo: 1, d: 1, h: 20 })
  })

  it('结果一定晚于 now，不会给出过去时间', () => {
    for (const h of [0, 7, 12, 19, 20, 21, 23]) {
      const now = at(2026, 5, 20, h, 30)
      expect(tonight(now)).toBeGreaterThan(now)
    }
  })
})

/* ------------------------------------------------------------- tomorrow9 */

describe('tomorrow9', () => {
  it('恒定返回次日 09:00', () => {
    const r = tomorrow9(at(2026, 7, 4, 15, 22))
    expect(parts(r)).toEqual({ y: 2026, mo: 7, d: 5, h: 9, mi: 0, s: 0, ms: 0 })
  })

  it('凌晨也返回次日而非当天', () => {
    const r = tomorrow9(at(2026, 7, 4, 0, 5))
    expect(parts(r)).toMatchObject({ d: 5, h: 9 })
  })

  it('深夜 23:59 返回次日 09:00', () => {
    const r = tomorrow9(at(2026, 7, 4, 23, 59))
    expect(parts(r)).toMatchObject({ d: 5, h: 9 })
  })
})

/* ------------------------------------------------------ nextWeekSameTime */

describe('nextWeekSameTime', () => {
  it('保留当前的时与分（20:15 → 7 天后 20:15）', () => {
    const r = nextWeekSameTime(at(2026, 3, 15, 20, 15))
    expect(parts(r)).toEqual({ y: 2026, mo: 3, d: 22, h: 20, mi: 15, s: 0, ms: 0 })
  })

  it('不把时间写死成 9:00 —— 这是原实现的 bug', () => {
    const r = nextWeekSameTime(at(2026, 3, 15, 7, 42))
    expect(parts(r).h).toBe(7)
    expect(parts(r).mi).toBe(42)
  })

  it('跨月 +7 天正确（3/28 → 4/4）', () => {
    const r = nextWeekSameTime(at(2026, 3, 28, 14, 5))
    expect(parts(r)).toMatchObject({ mo: 4, d: 4, h: 14, mi: 5 })
  })

  it('跨年 +7 天正确（12/28 → 次年 1/4）', () => {
    const r = nextWeekSameTime(at(2026, 12, 28, 10, 30))
    expect(parts(r)).toMatchObject({ y: 2027, mo: 1, d: 4, h: 10, mi: 30 })
  })

  it('闰年 2/25 +7 天落到 3/3', () => {
    const r = nextWeekSameTime(at(2028, 2, 25, 8, 0))
    expect(parts(r)).toMatchObject({ mo: 3, d: 3, h: 8 })
  })

  it('秒与毫秒归零，避免出现 20:15:37', () => {
    const r = nextWeekSameTime(at(2026, 3, 15, 20, 15, 37))
    expect(parts(r).s).toBe(0)
    expect(parts(r).ms).toBe(0)
  })

  it('恰好比 now 晚 7 天的整分差（不因秒归零而偏移超过 1 分钟）', () => {
    const now = at(2026, 3, 15, 20, 15, 37)
    const diff = nextWeekSameTime(now) - now
    expect(diff).toBeGreaterThanOrEqual(7 * 86_400_000 - 60_000)
    expect(diff).toBeLessThanOrEqual(7 * 86_400_000 + 60_000)
  })
})

/* ----------------------------------------------------------- toLocalInput */

describe('toLocalInput', () => {
  it('输出 datetime-local 需要的 YYYY-MM-DDTHH:mm', () => {
    expect(toLocalInput(at(2026, 3, 5, 9, 7))).toBe('2026-03-05T09:07')
  })

  it('月/日/时/分都补零', () => {
    expect(toLocalInput(at(2026, 1, 2, 3, 4))).toBe('2026-01-02T03:04')
  })

  it('用本地时区，不是 UTC —— 东八区不该早 8 小时', () => {
    const ts = at(2026, 6, 15, 22, 30)
    // 本地 22:30 在任何时区都必须回显成 22:30
    expect(toLocalInput(ts)).toBe('2026-06-15T22:30')
  })

  it('午夜 00:00 输出 00:00 而非 24:00', () => {
    expect(toLocalInput(at(2026, 6, 15, 0, 0))).toBe('2026-06-15T00:00')
  })

  it('与 Date 本地字段逐项一致', () => {
    for (const t of [
      at(2026, 1, 1, 0, 0),
      at(2026, 12, 31, 23, 59),
      at(2024, 2, 29, 12, 34),
    ]) {
      const d = new Date(t)
      const pad = (n: number) => String(n).padStart(2, '0')
      const want =
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
        `T${pad(d.getHours())}:${pad(d.getMinutes())}`
      expect(toLocalInput(t)).toBe(want)
    }
  })

  it('能被 new Date() 解析回同一分钟（可往返）', () => {
    const ts = at(2026, 8, 9, 17, 45)
    const back = new Date(toLocalInput(ts)).getTime()
    expect(back).toBe(ts)
  })
})

/* ------------------------------------------------------------- quickPicks */

describe('quickPicks', () => {
  it('返回 5 个快捷项，顺序稳定', () => {
    const q = quickPicks(at(2026, 3, 15, 10))
    expect(q.map((x) => x[0])).toEqual([
      '20 分钟后',
      '1 小时后',
      '今晚 20:00',
      '明早 9:00',
      '下周同一时间',
    ])
  })

  it('每个时间都严格晚于 now —— 不允许出现过去的提醒', () => {
    for (const h of [0, 6, 12, 19, 21, 23]) {
      const now = at(2026, 9, 9, h, 30)
      for (const [, ts] of quickPicks(now)) {
        expect(ts).toBeGreaterThan(now)
      }
    }
  })

  it('时间为严格递增，UI 上不会出现乱序', () => {
    const now = at(2026, 9, 9, 10)
    const ts = quickPicks(now).map((x) => x[1])
    for (let i = 1; i < ts.length; i++) {
      expect(ts[i]!).toBeGreaterThan(ts[i - 1]!)
    }
  })

  it('传入的 now 真正生效，不偷读系统时钟', () => {
    const a = quickPicks(at(2026, 3, 15, 10))
    const b = quickPicks(at(2030, 3, 15, 10))
    expect(a[0]![1]).not.toBe(b[0]![1])
    expect(parts(b[2]![1]).y).toBe(2030)
  })
})
