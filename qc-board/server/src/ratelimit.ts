/**
 * 失敗回数の制限(ログインの総当たり対策)。
 *
 * 方針: 「失敗」だけを数える。何を鍵にし、成功でどれを忘れるかは使う側(routes/auth.ts)が決める。
 * 結果がまだ分からない試行(送っている最中の分)は、reserve で取り置き、結果が出たら release する。取り置きは上限の判定に
 * 足すので、同時に送られても「失敗 + 送っている最中」は上限を超えない。
 * 保存先はプロセス内メモリのみ(再起動で消える)。1 台構成のため外部ストアは持たない。
 * 多重化するときは、この層を Redis 等に差し替える。
 */
import { BlockList, isIP } from 'node:net'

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

/** 送っている最中の分で上限が埋まって断るときに、待たせる秒数(まだロックしていない。返事が戻れば空くか、ロックになる) */
const PENDING_RETRY_SEC = 5

export class AttemptLimiter {
  private readonly entries = new Map<string, Entry>()
  /** 鍵ごとの取り置きの数。0 になった鍵は消すので、大きさは処理中の要求の数まで(maxEntries では忘れない) */
  private readonly pending = new Map<string, number>()
  private lastSweep = 0

  /**
   * @param max        windowMs 内に許す失敗回数
   * @param windowMs   失敗回数を数える期間
   * @param blockMs    上限に達したときロックする時間
   * @param maxEntries 覚える鍵の数の上限。鍵が送り手の入力(利用者名)のとき、増え続けないようにする
   */
  constructor(
    private readonly max = 8,
    private readonly windowMs = 10 * 60_000,
    private readonly blockMs = 10 * 60_000,
    private readonly maxEntries = Infinity,
  ) {}

  /** ロック中か、失敗と取り置きで上限が埋まっているかを見るだけ。失敗は数えない */
  check(key: string, now = Date.now()): LimitState {
    this.sweep(now)
    const e = this.entries.get(key)
    if (e && e.until > now) return { ok: false, retryAfterSec: Math.ceil((e.until - now) / 1000) }
    const fails = e && now - e.since <= this.windowMs ? e.fails : 0
    if (fails + (this.pending.get(key) ?? 0) >= this.max) return { ok: false, retryAfterSec: PENDING_RETRY_SEC }
    return OK
  }

  /** 試行を 1 回取り置く。check が通ったあと、間に await を挟まずに呼び、必ず release と対にする(finally) */
  reserve(key: string): void {
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1)
  }

  /** 取り置きを 1 回戻す。失敗に数えるときは、戻すのと同じ処理の流れの中で fail を呼ぶ */
  release(key: string): void {
    const left = (this.pending.get(key) ?? 0) - 1
    if (left > 0) this.pending.set(key, left)
    else this.pending.delete(key)
  }

  /** 失敗を 1 回数える。上限に達したらロックする */
  fail(key: string, now = Date.now()): void {
    let e = this.entries.get(key)
    if (!e || now - e.since > this.windowMs) {
      if (!e && this.entries.size >= this.maxEntries) this.evictOne(now)
      e = { fails: 0, since: now, until: 0 }
      this.entries.set(key, e)
    }
    e.fails++
    if (e.fails >= this.max) {
      e.until = now + this.blockMs
      // ロック解除後は数え直す(解除直後に 1 回で再ロックされないように)
      e.fails = 0
      e.since = e.until
    }
  }

  /** 成功したので、失敗の数とロックを忘れる(ほかの試行の取り置きは残る) */
  reset(key: string): void {
    this.entries.delete(key)
  }

  /** 上限まで覚えているときに 1 つ忘れる。古い順に、ロック中でない物から(全部がロック中なら一番古い物) */
  private evictOne(now: number): void {
    let victim = this.entries.keys().next().value
    for (const [k, e] of this.entries) {
      if (e.until <= now) {
        victim = k
        break
      }
    }
    if (victim !== undefined) this.entries.delete(victim)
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

/** 前段(逆プロキシ)が居る場所: この端末の中・LAN・コンテナのネットワーク */
const NEAR = new BlockList()
for (const [net, prefix] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16]] as const) {
  NEAR.addSubnet(net, prefix, 'ipv4')
}
NEAR.addAddress('::1', 'ipv6')
for (const [net, prefix] of [['fc00::', 7], ['fe80::', 10]] as const) NEAR.addSubnet(net, prefix, 'ipv6')

/**
 * express の trust proxy(QC_BEHIND_HTTPS_PROXY=1 のとき)。信じるのは前段 1 段だけで、直前の相手が NEAR のアドレスのときだけ。
 * 外から直に来た要求の X-Forwarded-For は読まない(送り手が IP の鍵を好きに変えられないように)。
 * 端末内・LAN から前段を通らずに来る要求は見分けられない
 */
export function trustFrontProxy(address: string, hop: number): boolean {
  const family = isIP(address)
  return hop === 0 && family !== 0 && NEAR.check(address, family === 6 ? 'ipv6' : 'ipv4')
}
