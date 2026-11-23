/**
 * 利用者ごとの、一定時間あたりの回数・容量の上限(③-A51)。依頼者(gembase の requester なら誰でも)が、
 * ファイルや依頼を上げ続けてボードの PC のディスク・統括の画面・gembase の受付を埋めるのを止める。
 *
 * 保存先はプロセス内メモリ(再起動で数え直し。1 台構成)。上限の確認と確保は同期で行うので、同時に来た要求も抜け道にならない。
 */
export const QUOTA_WINDOW_MS = 3600_000

export type Reservation =
  | {
      ok: true
      /** 実際の大きさが分かったとき、確保した分との差を足す。上限を超えたら false(確保は戻さない) */
      settle(actualBytes: number): boolean
      /** 確保を取り消す(形式で断った・空だったなど、受け入れなかった物を枠に数えない) */
      release(): void
    }
  | { ok: false; retryAfterSec: number }

interface Entry {
  t: number
  bytes: number
}

export class HourlyQuota {
  private readonly byKey = new Map<string, Entry[]>()
  private lastSweep = 0

  /**
   * @param maxCount 窓の間に許す回数
   * @param maxBytes 窓の間に許す合計バイト数(回数だけ数えるなら Infinity)
   */
  constructor(
    private readonly maxCount: number,
    private readonly maxBytes: number = Number.POSITIVE_INFINITY,
    private readonly windowMs: number = QUOTA_WINDOW_MS,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * 1 回分を確保する。回数か容量(declaredBytes を足したとき)が上限を超えるなら、確保せずに断る。
   * declaredBytes は宣言された大きさ(Content-Length。無ければ 0)。実際に読んだあとの大きさは settle で足す
   */
  reserve(key: string, declaredBytes = 0): Reservation {
    const t = this.now()
    this.sweep(t)
    const list = this.live(key, t)
    const used = list.reduce((n, e) => n + e.bytes, 0)
    if (list.length + 1 > this.maxCount || used + declaredBytes > this.maxBytes) {
      // 窓から最も古い物が出るまでが、やり直せるまでの目安
      const oldest = list[0]?.t ?? t
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - t) / 1000)) }
    }
    const entry: Entry = { t, bytes: declaredBytes }
    list.push(entry)
    this.byKey.set(key, list)
    return {
      ok: true,
      settle: (actualBytes) => {
        entry.bytes = Math.max(entry.bytes, actualBytes)
        return this.live(key, this.now()).reduce((n, e) => n + e.bytes, 0) <= this.maxBytes
      },
      release: () => {
        const cur = this.byKey.get(key)
        const i = cur ? cur.indexOf(entry) : -1
        if (cur && i >= 0) cur.splice(i, 1)
      }
    }
  }

  private live(key: string, t: number): Entry[] {
    const list = (this.byKey.get(key) ?? []).filter((e) => e.t > t - this.windowMs)
    this.byKey.set(key, list)
    return list
  }

  /** 使われなくなった利用者の分を、たまに捨てる(メモリが増え続けないように) */
  private sweep(t: number): void {
    if (t - this.lastSweep < 60_000) return
    this.lastSweep = t
    for (const [key, list] of this.byKey) {
      if (list.every((e) => e.t <= t - this.windowMs)) this.byKey.delete(key)
    }
  }
}
