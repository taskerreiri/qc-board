/**
 * 失敗回数の制限(ログインの総当たり対策)。
 *
 * 方針: 「失敗」だけを数える。成功したら即座に忘れるので、正しく使っている人には当たらない。
 * 保存先はプロセス内メモリのみ(再起動で消える)。1 台構成のため外部ストアは持たない。
 * 多重化するときは、この層を Redis 等に差し替える。
 */

export interface LimitState {
  /** false なら拒否。retryAfterSec 秒後に再試行できる */
  ok: boolean
  retryAfterSec: number
}

interface Entry {
  fails: number
  /** 最初の失敗時刻(ミリ秒)。ここから windowMs で失敗数をリセットする */
  since: number
  /** ロック解除時刻(ミリ秒)。0 ならロックしていない */
  until: number
}

const OK: LimitState = { ok: true, retryAfterSec: 0 }

export class AttemptLimiter {
  private readonly entries = new Map<string, Entry>()
  private lastSweep = 0

  /**
   * @param max      windowMs 内に許す失敗回数
   * @param windowMs 失敗回数を数える期間
   * @param blockMs  上限に達したときロックする時間
   */
  constructor(
    private readonly max = 8,
    private readonly windowMs = 10 * 60_000,
    private readonly blockMs = 10 * 60_000,
  ) {}

  /** ロック中かどうかを見るだけ。失敗は数えない */
  check(key: string, now = Date.now()): LimitState {
    this.sweep(now)
    const e = this.entries.get(key)
    if (!e || e.until <= now) return OK
    return { ok: false, retryAfterSec: Math.ceil((e.until - now) / 1000) }
  }

  /** 複数のキー(IP と アカウント名など)をまとめて見る。1 つでもロック中なら拒否 */
  checkAll(keys: string[], now = Date.now()): LimitState {
    let worst = OK
    for (const k of keys) {
      const s = this.check(k, now)
      if (!s.ok && s.retryAfterSec > worst.retryAfterSec) worst = s
    }
    return worst
  }

  /** 失敗を 1 回数える。上限に達したらロックする */
  fail(key: string, now = Date.now()): void {
    const e = this.entries.get(key)
    if (!e || now - e.since > this.windowMs) {
      this.entries.set(key, { fails: 1, since: now, until: 0 })
      return
    }
    e.fails++
    if (e.fails >= this.max) {
      e.until = now + this.blockMs
      // ロック解除後は数え直す(解除直後に 1 回で再ロックされないように)
      e.fails = 0
      e.since = e.until
    }
  }

  failAll(keys: string[], now = Date.now()): void {
    for (const k of keys) this.fail(k, now)
  }

  /** 成功したので忘れる */
  reset(key: string): void {
    this.entries.delete(key)
  }

  resetAll(keys: string[]): void {
    for (const k of keys) this.reset(k)
  }

  /** 期限切れの項目を捨てる(メモリを無制限に増やさないため。1 分に 1 回で足りる) */
  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return
    this.lastSweep = now
    for (const [k, e] of this.entries) {
      const expired = e.until <= now && now - e.since > this.windowMs
      if (expired) this.entries.delete(k)
    }
  }

  /** 試験・管理画面用 */
  size(): number {
    return this.entries.size
  }
}

/** リクエスト元 IP。プロキシ配下では express の trust proxy が X-Forwarded-For を解決する */
export function clientIp(req: { ip?: string; socket?: { remoteAddress?: string | undefined } }): string {
  return req.ip ?? req.socket?.remoteAddress ?? 'unknown'
}
