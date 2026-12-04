/** 提醒相关的纯逻辑，从 useReminders 里抽出来便于测试。
 *
 *  为什么单独放：useReminders 是个 React hook，里面混了轮询、通知、
 *  store 依赖，没法直接断言。但"超时多久该补发、多久该标记错过"
 *  是纯粹的时间判断，值得单独测。
 */

/** 超过这个时长就不打扰用户，只打「已错过」标记 */
export const LATE_OK_MS = 30 * 60 * 1000

/** 超过这个时长才在通知标题里标注「原定 HH:mm」，避免正常触发也加噪声 */
export const LATE_TAG_MS = 60 * 1000

export type RemindAction = 'fire' | 'missed'

/** 决定到点的提醒该怎么处理：正常补发，还是判为错过。 */
export function decideRemindAction(now: number, remindAt: number): RemindAction {
  const late = now - remindAt
  return late > LATE_OK_MS ? 'missed' : 'fire'
}

/** 通知标题里的「原定 HH:mm」后缀，迟到不足一分钟时为空。 */
export function lateTag(now: number, remindAt: number): string {
  const late = now - remindAt
  if (late <= LATE_TAG_MS) return ''
  return `（原定 ${hhmm(remindAt)}）`
}

export function hhmm(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 通知正文：优先标题，其次正文前 80 字，兜底一句话。 */
export function remindBody(title: string, content: string): string {
  return title || content.slice(0, 80) || '查看这条便笺'
}
