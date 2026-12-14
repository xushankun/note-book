/** 自动保存的核心逻辑，从 useAutosave 里抽出来。
 *
 *  为什么值得单独抽：
 *  这段代码承担了三个容易出错、且出错代价很高的职责：
 *    1. 防抖计时（停止输入 600ms 才写盘）
 *    2. 队列式消费（保存期间继续输入的内容不能丢）
 *    3. 内容与便笺 id 绑定（切走后不能把 A 的正文写进 B）
 *
 *  历史上第 3 点真的出过 bug：pending 只存字符串时，切换便笺后
 *  防抖到点，A 的文字写进了 B。所以这里把 id 和 content 打包成一个
 *  不可分的 Job，从类型上杜绝这种串稿。
 */

export const DEBOUNCE_MS = 600
export const MAX_RETRY = 3
export const RETRY_DELAY_MS = 2000

export interface SaveJob {
  id: string
  content: string
}

/** 待落盘队列：永远持有「最新一份」内容，且与它所属的便笺 id 绑定。
 *
 *  只用一份而非数组，是因为中间态没有价值——用户连续打字时，
 *  只有最后那次内容需要落盘。队列的语义是「覆盖」，不是「追加」。
 */
export class PendingQueue {
  private job: SaveJob | null = null

  /** 入队。返回 false 表示没有有效便笺 id，调用方应忽略这次输入。 */
  push(id: string | null, content: string): boolean {
    if (!id) return false
    this.job = { id, content }
    return true
  }

  /** 取出并清空。取出的 job 自带 id，写回时不会串稿。 */
  take(): SaveJob | null {
    const job = this.job
    this.job = null
    return job
  }

  /** 失败后放回队尾（仅当期间没有更新的内容时才需要）。 */
  restore(job: SaveJob): void {
    if (this.job === null) this.job = job
  }

  has(): boolean {
    return this.job !== null
  }

  /** 只读观察队列当前内容，不消费。
   *
   *  生产路径只经 take()/restore()，这个方法的存在只为让单测能断言
   *  「push 与 restore 到底把哪一份留在了队列里」—— 用 take() 观察会
   *  把状态清掉，同一个用例里就断言不了第二次。
   */
  peek(): SaveJob | null {
    return this.job
  }
}

/** 重试退避：第 1 次失败等 300ms，第 2 次 600ms。 */
export function retryDelay(attempt: number): number {
  return 300 * (attempt + 1)
}

/** 是否还应继续重试（attempt 从 0 开始）。 */
export function shouldRetry(attempt: number): boolean {
  return attempt < MAX_RETRY - 1
}

/** 保存成功后是否该回填 UI：只有仍停留在这条便笺时才回填，
 *  否则会把用户已经切过去的新便笺覆盖掉。 */
export function shouldPatchCurrent(currentId: string | null, jobId: string): boolean {
  return currentId === jobId
}
