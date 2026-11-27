/**
 * gembase 同期の共有部分: 設定・依存の型、画面に出す文、カードごとの状態(CardState)とそれを持つ SyncContext。
 * create.ts / push.ts / pull.ts / board-url.ts はこの文脈を受け取って動き、sync.ts が巡回と契機を束ねる。
 *
 * カードごとの覚えは CardState 1 つにまとめ(キーは部屋 id + 図形 id)、消すのは次の 3 つだけ:
 *   resetCreate(作成の再送の待ち)/ resetEdit(直す途中の印)/ drop(全部。ボードから消えたカード)
 * 覚えを足すときは CardState に欄を足し、この 3 つのどれかに入れる(別の場所に消す処理を書かない)。
 */
import type { Auth } from '../auth'
import type { Room, RoomManager } from '../rooms'
import type { SyncState } from '../../../shared/vocab'
import { GembaseError, type Credential, type GembaseClient } from './client'
import type { ItemRow, TwoWay } from './mapping'

/** 時計の差し替え口。fn を ms 後に 1 回呼ぶ(fn が Promise を返すなら、試験はそれを待てる)。返す関数で取り消す */
export type SetTimer = (fn: () => void | Promise<void>, ms: number) => () => void

export interface BoardSyncConfig {
  /** ボード用トークン(intake の view/add/edit)。作った人のセッションが無いときの作成・読み戻し・board_url に使う */
  intakeToken: string
  /** 依頼の状態を読むトークン(request の view) */
  requestToken: string
  /** この図面ボードの公開 URL(末尾の / なし)。受付の board_url の元 */
  publicUrl: string
  /** 送り直しの間隔(秒)。省略・0 以下・数でないときは 30 */
  retrySec?: number
  /** 読み戻しの間隔(秒)。省略・0 以下・数でないときは 60 */
  pullSec?: number
}

export interface BoardSyncDeps {
  rooms: RoomManager
  gembase: GembaseClient
  auth: Pick<Auth, 'credentialFor'>
  config: BoardSyncConfig
  /** clientKey の HMAC の鍵(data/client-key。Cookie の鍵 data/secret とは別で、バックアップに入る。変えると送信待ちのカードが二重に作られうる) */
  clientKey: Buffer
  now: () => number
  setTimer: SetTimer
}

/** 同じ原因の失敗のログを、直らないまま再掲する間隔(ミリ秒) */
export const RELOG_MS = 3600_000
/** 読み戻しの失敗がこれだけ続いたら /api/health を ok:false にする(一時の失敗では止めない) */
export const PULL_FAIL_GRACE_MS = 5 * 60_000

export const DEFAULT_RETRY_SEC = 30
export const DEFAULT_PULL_SEC = 60
/** 変更を送るまでの待ち(ミリ秒)。続けて直した分は 1 回にまとめる */
export const DEBOUNCE_MS = 2000
export const MAX_ERROR_TEXT = 300

export const MSG_TOKEN_UNUSABLE = 'ボード用トークンが使えません'
export const MSG_UNSENT = '送れなかった変更を元に戻しました'
export const MSG_CONFLICT = 'ほかで変わったので読み直しました'
export const MSG_MULTI_ROW = '複数行の受付は朝の画面で直してください'
export const MSG_WAITING = 'gembase に届かないので待っています'
export const MSG_NOT_FOUND = 'gembase に受付が見つかりません'
export const MSG_SORTED = '仕分け後は朝の画面で直してください'
export const msgRefused = (message: string): string => `gembase が変更を断りました: ${message}`.slice(0, MAX_ERROR_TEXT)
/** 作った人の資格での受付の作成を断られた。管理者に見せる固定の文と HTTP の状態だけ(gembase の返した文は入れない。依頼者には card-view.ts の固定の文) */
export const msgCreatorRefused = (status: number): string =>
  `確認が必要: 送った人の権限では、gembase が受付を作れませんでした(HTTP ${status})。アカウントと権限を確かめて『gembase へ送る』を押してください`

export const errName = (e: unknown): string => (e instanceof Error ? e.name : typeof e)
export const sigOf = (t: TwoWay): string => JSON.stringify(t)

function errorText(e: unknown): string {
  if (typeof e === 'string') return e
  if (e !== null && typeof e === 'object') {
    const o = e as Record<string, unknown>
    const message = typeof o['message'] === 'string' ? o['message'] : ''
    const field = typeof o['field'] === 'string' ? o['field'] : ''
    if (message !== '') return field !== '' ? `${field}: ${message}` : message
  }
  return ''
}

/** gembase の errors(文字列の並び、または { field, message })を 1 つの文にする。空なら fallback */
export function describeErrors(errors: unknown[], fallback: string): string {
  const text = errors.map(errorText).filter((t) => t !== '').join('、')
  return (text || fallback).slice(0, MAX_ERROR_TEXT)
}

/** カード 1 枚についての、同期の覚え(どれも無ければ undefined = 既定の振る舞い) */
export interface CardState {
  // ---- 受付の作成 ----
  /** 作成が飛んでいる。同じカードの作成を重ねない */
  creating: boolean
  /** この時刻より前は、クライアントの更新では作成を送り直さない(届かなかった物・ボード用トークンの失敗)。定期の契機は待たずに送り直す */
  createWait?: number
  /** gembase に断られたときの送る中身。同じ中身は、クライアントが直すまで送り直さない */
  createRefused?: string
  // ---- 変更の送信・読み戻し ----
  /** gembase にあるはずの両方向の欄(最後に読んだ・送った値)。変更の有無はこれとの差で決める */
  base?: TwoWay
  /** 最後に読んだ受付の明細の行(明細を送るとき行の id と、ボードの知らない列を残すために使う) */
  rows?: ItemRow[]
  /** 最後に「直された」と見た両方向の欄の署名と、その人のセッション。署名が変わったときだけ、人を入れ替えて待ちを仕切り直す */
  editSig?: string
  editorSid?: string
  /** invalid で断られた中身の署名。同じ中身は直されるまで送り直さない(エラーのまま、読み戻しにも上書きさせない) */
  refusedSig?: string
  /** 2 秒の待ち(取り消す関数) */
  cancelDebounce?: () => void
  /** 変更を送れなかった(届かない)ときの、送り直しを許す時刻 */
  pushWait?: number
  /** まだ始まっていない変更の送信(重ねない)。force は定期の契機が合流したとき */
  pushQueued?: { force: boolean }
  // ---- board_url ----
  /** ボードから外した/戻した受付で board_url を書き直す。書けるまで残り、定期で送り直す */
  urlPending: boolean
  urlWait?: number
  /** 書けない理由(404・409)のログを、カードごとに 1 回だけ出すための印 */
  urlFailLogged: boolean
  /** 最後に見たカードの archived(false → true / true → false の変化を見つける) */
  archivedSeen?: boolean
  // ---- 書込の順番待ち ----
  /** カードごとの書込の列(変更の送信と board_url は同じ受付を同時に書かない) */
  queue?: Promise<void>
}

/** 読み戻しの失敗の印: 種類(token = 401・403、ほかは GembaseError の kind、通信以外の失敗は error)と、続けて失敗し始めた時刻 */
export interface PullFailure {
  kind: string
  since: number
}

/** /api/health に出す、読み戻しの状態(トークン・URL・本文は入れない)。時刻は ISO(UTC) */
export interface SyncHealth {
  ok: boolean
  /** 受付を最後に読めた時刻。まだ一度も読んでいなければ null */
  lastPullOkAt: string | null
  pullFailing: boolean
  pullFailKind: string | null
  pullFailingSince: string | null
  requestFailing: boolean
  requestFailKind: string | null
  requestFailingSince: string | null
}

/** 読み戻しの失敗の種類。トークンの失効(401・403)は直し方が違うので分ける */
export function failureKind(e: unknown): string {
  if (e instanceof GembaseError) return e.status === 401 || e.status === 403 ? 'token' : e.kind
  return 'error'
}

/** 資格の取れ方。bearer = 使える / unavailable = セッションはあるが今は取れない(待てば取れる)/ null = セッションが無い */
export type Bearer = { bearer: string } | 'unavailable' | null

export class SyncContext {
  /** start から stop まで true。false の間は契機も書込も止まる */
  running = false
  readonly retryMs: number
  readonly pullMs: number
  private readonly states = new Map<string, CardState>()
  /** 同じ原因の失敗のログは続けて出さない(出した時刻。RELOG_MS たっても直らなければ、もう 1 回出す) */
  private readonly logged = new Map<string, number>()
  /** 受付を最後に読めた時刻(0 = まだ無い) */
  private lastPullOkAt = 0
  /** 受付・依頼の今の失敗。範囲(scope = 部屋 id)ごとに持つ: 別の部屋が読めても、その部屋の失敗は消えない */
  private readonly intakeFailures = new Map<string, PullFailure>()
  private readonly requestFailures = new Map<string, PullFailure>()

  constructor(readonly deps: BoardSyncDeps) {
    const sec = (v: number | undefined, fallback: number): number => (v !== undefined && v > 0 && Number.isFinite(v) ? v : fallback)
    this.retryMs = sec(deps.config.retrySec, DEFAULT_RETRY_SEC) * 1000
    this.pullMs = sec(deps.config.pullSec, DEFAULT_PULL_SEC) * 1000
  }

  // ---- カードの覚え ----
  keyOf(roomId: string, shapeId: string): string {
    return `${roomId}\n${shapeId}`
  }

  /** 部屋のカードのキーから図形 id を取り出す */
  shapeIdOf(room: Room, key: string): string {
    return key.slice(room.id.length + 1)
  }

  peek(key: string): CardState | undefined {
    return this.states.get(key)
  }

  state(key: string): CardState {
    let st = this.states.get(key)
    if (!st) {
      st = { creating: false, urlPending: false, urlFailLogged: false }
      this.states.set(key, st)
    }
    return st
  }

  /** その部屋の、覚えのあるカードのキー */
  keysOf(room: Room): string[] {
    const prefix = `${room.id}\n`
    return [...this.states.keys()].filter((k) => k.startsWith(prefix))
  }

  /** 作成の再送の待ち・断られた中身を捨てる */
  resetCreate(key: string): void {
    const st = this.states.get(key)
    if (!st) return
    st.createWait = undefined
    st.createRefused = undefined
  }

  /** 直す途中の印(2 秒の待ち・直した人・断られた中身・送り直しの待ち)を捨てる。比べる元(base)は残す */
  resetEdit(key: string): void {
    const st = this.states.get(key)
    if (!st) return
    st.cancelDebounce?.()
    st.cancelDebounce = undefined
    st.editSig = undefined
    st.editorSid = undefined
    st.refusedSig = undefined
    st.pushWait = undefined
  }

  /** そのカードの覚えを全部捨てる(ボードから消えたカード)。作成・書込が飛んでいるときは残し、次の機会に捨てる */
  drop(key: string): void {
    const st = this.states.get(key)
    if (!st || st.creating || st.queue) return
    st.cancelDebounce?.()
    this.states.delete(key)
  }

  cancelDebounces(): void {
    for (const st of this.states.values()) {
      st.cancelDebounce?.()
      st.cancelDebounce = undefined
    }
  }

  /** 飛んでいる書込(止めるとき待つ) */
  pendingWrites(): Promise<void>[] {
    return [...this.states.values()].flatMap((st) => (st.queue ? [st.queue] : []))
  }

  /** カードごとの書込を順に並べる(同じ受付を同時に書かない) */
  enqueue(key: string, fn: () => Promise<void>): Promise<void> {
    const st = this.state(key)
    const prev = st.queue ?? Promise.resolve()
    const p: Promise<void> = prev
      .then(fn)
      .catch((e) => {
        console.error(`[sync] 書込に失敗(${errName(e)})`)
      })
      .finally(() => {
        if (st.queue === p) st.queue = undefined
      })
    st.queue = p
    return p
  }

  // ---- 書込・ログ・資格 ----
  mark(room: Room, shapeId: string, syncState: SyncState, syncError: string): void {
    room.setServerFields(shapeId, { syncState, syncError })
  }

  logOnce(topic: string, text: string): void {
    const now = this.deps.now()
    const at = this.logged.get(topic)
    if (at !== undefined && now - at < RELOG_MS) return
    this.logged.set(topic, now)
    console.error(text)
  }

  clearLog(topic: string): void {
    this.logged.delete(topic)
  }

  // ---- 読み戻しの見える化(/api/health・画面の知らせ) ----
  noteIntakeRead(scope: string, e?: unknown): void {
    if (e === undefined) {
      this.lastPullOkAt = this.deps.now()
      this.intakeFailures.delete(scope)
    } else this.intakeFailures.set(scope, { kind: failureKind(e), since: this.intakeFailures.get(scope)?.since ?? this.deps.now() })
  }

  noteRequestRead(scope: string, e?: unknown): void {
    if (e === undefined) this.requestFailures.delete(scope)
    else this.requestFailures.set(scope, { kind: failureKind(e), since: this.requestFailures.get(scope)?.since ?? this.deps.now() })
  }

  /**
   * 部屋の読み戻しが、全部の塊(chunks 個)を読み終えたあとの片付け。失敗の印は塊ごと(`<部屋>#<番号>`)とカード 1 枚の読み(`<部屋>#c`)にあり、
   * 成功した塊は自分の印だけを消す(1 つ目の塊が読めても、読めない 2 つ目の塊の「いつから」を戻さない)。
   * ここでは、塊が減って読まなくなった番号の印と、カード 1 枚の読みの印を消す(全部の塊の受付が読めたので、受付の印は残さない。
   * 依頼の塊の失敗が残っているときは、カード 1 枚の依頼の印も残す)。chunks が 0(読むものが無い)なら、その部屋の印は全部消える
   */
  settleRoom(roomId: string, chunks: number): void {
    const stale = (key: string): boolean => {
      if (!key.startsWith(`${roomId}#`)) return false
      const n = Number(key.slice(roomId.length + 1))
      return key.endsWith('#c') || (Number.isInteger(n) && n >= chunks)
    }
    for (const key of [...this.intakeFailures.keys()]) if (stale(key)) this.intakeFailures.delete(key)
    const requestChunkFailing = [...this.requestFailures.keys()].some((k) => k.startsWith(`${roomId}#`) && !k.endsWith('#c') && Number(k.slice(roomId.length + 1)) < chunks)
    for (const key of [...this.requestFailures.keys()]) if (stale(key) && !(key.endsWith('#c') && requestChunkFailing)) this.requestFailures.delete(key)
  }

  /** 巡回の対象(いま一覧にある部屋)から外れた部屋の失敗の印を消す。残すとバナーがいつまでも消えない */
  dropRoomsExcept(liveRoomIds: ReadonlySet<string>): void {
    const gone = (key: string): boolean => !liveRoomIds.has(key.slice(0, Math.max(0, key.lastIndexOf('#'))))
    for (const key of [...this.intakeFailures.keys()]) if (gone(key)) this.intakeFailures.delete(key)
    for (const key of [...this.requestFailures.keys()]) if (gone(key)) this.requestFailures.delete(key)
  }

  health(): SyncHealth {
    const now = this.deps.now()
    const iso = (ms: number): string => new Date(ms).toISOString()
    // 部屋ごとの失敗のうち、一番古い物(始まりが最も早い)を代表にする
    const oldest = (m: Map<string, PullFailure>): PullFailure | null => [...m.values()].reduce<PullFailure | null>((a, b) => (a === null || b.since < a.since ? b : a), null)
    const f = oldest(this.intakeFailures)
    const r = oldest(this.requestFailures)
    const long = (x: PullFailure | null): boolean => x !== null && now - x.since >= PULL_FAIL_GRACE_MS
    return {
      ok: !long(f) && !long(r),
      lastPullOkAt: this.lastPullOkAt > 0 ? iso(this.lastPullOkAt) : null,
      pullFailing: f !== null,
      pullFailKind: f?.kind ?? null,
      pullFailingSince: f ? iso(f.since) : null,
      requestFailing: r !== null,
      requestFailKind: r?.kind ?? null,
      requestFailingSince: r ? iso(r.since) : null
    }
  }

  boardCred(): Credential {
    return { token: this.deps.config.intakeToken }
  }

  intakeCred(): Credential {
    return { token: this.deps.config.intakeToken }
  }

  requestCred(): Credential {
    return { token: this.deps.config.requestToken }
  }

  /** その人の資格。取れなかった(throw)のは、セッションが無いと決めつけず「今は取れない」として扱う */
  async bearerOf(sid: string): Promise<Bearer> {
    try {
      const c = await this.deps.auth.credentialFor(sid)
      if (c === null) return null
      return 'bearer' in c ? { bearer: c.bearer } : 'unavailable'
    } catch {
      return 'unavailable'
    }
  }
}

