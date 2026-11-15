/**
 * ボードのカード ⇔ gembase の受付(intake)の同期。受付を作る・カードの変更を送る・gembase の状態を読み戻す・ボードから外した受付の board_url を消す。
 *
 * 受付番号はボードで採番せず、gembase が付けた receipt_no をカードに写す。送り直しても二重にならないよう、
 * clientKey はカード(部屋 id と図形 id)から決まる値で、サーバーを作り直しても同じ(clientKeyFor)。
 * 送信待ちの印はカードの syncState に残るので、落ちたあとの起動時にも同じ clientKey で送り直せる。
 *
 * 部屋ごとに同時に 1 本の巡回(作成・board_url・読み戻し)だけが走る(実行中に来た契機は、終わったあとにもう一巡する)。
 * サーバー起点の書込(番号・gembaseId・状態・読み戻し)は契機にならない(Room.onClientUpdate はクライアント起点だけ)。
 *
 * 変更の送信: 受付に紐付いたカードの両方向の欄を直すと、すぐ syncState = 更新待ち にして(読み戻しに上書きされない)、
 * 2 秒まとめてから、変わった欄だけを、変えた人のセッションの bearer で送る。比べる元(base)は gembase にあるはずの値
 * (最後に読んだ・送った値)で、サーバーの書込のあとはカードと同じにするので、読み戻しの書込が送信を呼ぶことはない。
 * 欄の変更はボード用トークンでは送らない(トークンは lock を通り抜ける)。セッションが無ければ変更を捨てて gembase の値に戻す。
 */
import type { Auth, SessionUser } from '../auth'
import type { Room, RoomManager } from '../rooms'
import type { RequestCardShape } from '../../../shared/shapes'
import type { SyncState } from '../../../shared/vocab'
import { GembaseError, type Credential, type GembaseClient } from './client'
import {
  boardUrl,
  cardToIntake,
  changedFields,
  clientKeyFor,
  intakeToCardPatch,
  intakeUpdateFor,
  isItemField,
  itemRowsOf,
  twoWayOf,
  validateCard,
  type GembaseRecord,
  type ItemRow,
  type TwoWay
} from './mapping'

/** 時計の差し替え口。fn を ms 後に 1 回呼ぶ(fn が Promise を返すなら、試験はそれを待てる)。返す関数で取り消す */
export type SetTimer = (fn: () => void | Promise<void>, ms: number) => () => void

/** 本番の setTimer。プロセスを止めない(unref) */
export const realSetTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(() => {
    void Promise.resolve(fn()).catch(() => undefined)
  }, ms)
  t.unref()
  return () => clearTimeout(t)
}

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
  /** clientKey の HMAC の鍵(data/secret) */
  secret: Buffer
  now: () => number
  setTimer: SetTimer
}

export interface BoardSync {
  /** 契機の登録(クライアントの更新・定期)を始め、全部屋を一巡して読み戻す。終わると解決する */
  start(): Promise<void>
  /** 契機を止め、走っている巡回・送信が終わるのを待つ */
  stop(): Promise<void>
  /** その部屋を巡回する(受付の作成・board_url)。クライアントの更新が来たとき。巡回が落ち着くと解決する */
  kick(roomId: string): Promise<void>
  /** その部屋のカードを gembase から読み戻す。終わると解決する */
  pull(roomId: string): Promise<void>
}

const DEFAULT_RETRY_SEC = 30
const DEFAULT_PULL_SEC = 60
/** 変更を送るまでの待ち(ミリ秒)。続けて直した分は 1 回にまとめる */
const DEBOUNCE_MS = 2000
/** 1 回の検索に入れる受付の数 */
const PULL_CHUNK = 100
const MAX_ERROR_TEXT = 300

const MSG_TOKEN_UNUSABLE = 'ボード用トークンが使えません'
const MSG_UNSENT = '送れなかった変更を元に戻しました'
const MSG_CONFLICT = 'ほかで変わったので読み直しました'
const MSG_MULTI_ROW = '複数行の受付は朝の画面で直してください'
const MSG_NOT_FOUND = 'gembase に受付が見つかりません'
const msgRefused = (message: string): string => `gembase が変更を断りました: ${message}`.slice(0, MAX_ERROR_TEXT)

interface RoomLoop {
  /** 実行中に来た契機。巡回の最後に見て、立っていればもう一巡する */
  sweep: boolean
  /** 定期の契機(送れなかった物の待ちを無視して送り直す) */
  force: boolean
  /** 読み戻しの契機 */
  pull: boolean
  promise: Promise<void> | null
}

/** 受付を作る対象か。gembaseId が空・ボードに出ている・古い QC- の番号でない(送れたカードは外れるので、巡回は終わる) */
const needsCreate = (card: RequestCardShape): boolean => card.gembaseId === '' && !card.archived && card.syncState !== '旧番号'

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
function describeErrors(errors: unknown[], fallback: string): string {
  const text = errors.map(errorText).filter((t) => t !== '').join('、')
  return (text || fallback).slice(0, MAX_ERROR_TEXT)
}

/** kintone のクエリの文字列リテラル("…"。" と \ は \ で escape) */
const quote = (id: string): string => `"${id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const idList = (ids: readonly string[]): string => ids.map(quote).join(',')

const fieldText = (rec: GembaseRecord, code: string): string => {
  const v = rec[code]?.value
  return v === undefined || v === null ? '' : String(v)
}

const sigOf = (t: TwoWay): string => JSON.stringify(t)
const errName = (e: unknown): string => (e instanceof Error ? e.name : typeof e)

/** 読み戻しで読んだ 1 まとまり */
interface Pulled {
  intakes: Map<string, GembaseRecord>
  /** 受付の $id → 依頼。依頼を読めなかったときは null(依頼の状態は書き換えない) */
  requests: Map<string, GembaseRecord[]> | null
}

export function createBoardSync(deps: BoardSyncDeps): BoardSync {
  const retryMs = (deps.config.retrySec !== undefined && deps.config.retrySec > 0 && Number.isFinite(deps.config.retrySec) ? deps.config.retrySec : DEFAULT_RETRY_SEC) * 1000
  const pullMs = (deps.config.pullSec !== undefined && deps.config.pullSec > 0 && Number.isFinite(deps.config.pullSec) ? deps.config.pullSec : DEFAULT_PULL_SEC) * 1000
  const loops = new Map<string, RoomLoop>()
  /** 作成が飛んでいるカード(部屋 id + 図形 id)。同じカードの作成を重ねない */
  const inFlight = new Set<string>()
  /** この時刻より前は、クライアントの更新では送り直さない(届かなかった物・ボード用トークンの失敗)。定期の契機は待たずに送り直す */
  const waitUntil = new Map<string, number>()
  /** gembase に断られたときの送る中身。同じ中身は、クライアントが直すまで送り直さない */
  const refusedBody = new Map<string, string>()
  let running = false
  let cancelTimer: (() => void) | null = null
  let cancelPullTimer: (() => void) | null = null
  let tokenFailureLogged = false

  // ---- 変更の送信・読み戻しの状態(カードごと。キーは keyOf) ----
  /** gembase にあるはずの両方向の欄(最後に読んだ・送った値)。変更の有無はこれとの差で決める */
  const base = new Map<string, TwoWay>()
  /** 最後に読んだ受付の明細の行(明細を送るとき行の id と、ボードの知らない列を残すために使う) */
  const rows = new Map<string, ItemRow[]>()
  /** 最後に「直された」と見た両方向の欄の署名と、その人のセッション。署名が変わったときだけ、人を入れ替えて待ちを仕切り直す */
  const editSig = new Map<string, string>()
  const editorSid = new Map<string, string>()
  /** invalid で断られた中身の署名。同じ中身は直されるまで送り直さない(エラーのまま、読み戻しにも上書きさせない) */
  const refused = new Map<string, string>()
  /** 2 秒の待ち(取り消す関数) */
  const debounce = new Map<string, () => void>()
  /** 変更を送れなかった(届かない)カードの、送り直しを許す時刻 */
  const pushWait = new Map<string, number>()
  /** ボードから外した/戻した受付で board_url を書き直すカード。書けるまで残り、定期で送り直す */
  const urlPending = new Set<string>()
  const urlWait = new Map<string, number>()
  /** 最後に見たカードの archived(false → true / true → false の変化を見つける) */
  const archivedSeen = new Map<string, boolean>()
  /** カードごとの書込の順番待ち(変更の送信と board_url は同じ受付を同時に書かない) */
  const queue = new Map<string, Promise<void>>()
  /** まだ始まっていない変更の送信(重ねない)。force は定期の契機が合流したとき */
  const pushQueued = new Map<string, { force: boolean }>()
  /** 同じ原因の失敗のログは続けて出さない */
  const logged = new Set<string>()

  const keyOf = (roomId: string, shapeId: string): string => `${roomId}\n${shapeId}`
  const forget = (key: string): void => {
    waitUntil.delete(key)
    refusedBody.delete(key)
  }
  const board = (): { cred: Credential; isBoard: boolean } => ({ cred: { token: deps.config.intakeToken }, isBoard: true })
  const intakeCred = (): Credential => ({ token: deps.config.intakeToken })
  const requestCred = (): Credential => ({ token: deps.config.requestToken })

  function logOnce(topic: string, text: string): void {
    if (logged.has(topic)) return
    logged.add(topic)
    console.error(text)
  }

  /** 作った人(カードを最後に書いたクライアント)のセッションが生きていればその人の bearer、無ければボード用トークン */
  async function creatorCredential(room: Room, shapeId: string): Promise<{ cred: Credential; isBoard: boolean }> {
    const sid = editorSid.get(keyOf(room.id, shapeId)) ?? room.writerSid(shapeId)
    if (sid) {
      const c = await bearerOf(sid)
      if (c) return { cred: c, isBoard: false }
    }
    return board()
  }

  async function bearerOf(sid: string): Promise<{ bearer: string } | null> {
    try {
      const c = await deps.auth.credentialFor(sid)
      return c ? { bearer: c.bearer } : null
    } catch {
      return null // 取れなければ無いものとして扱う
    }
  }

  function mark(room: Room, shapeId: string, syncState: SyncState, syncError: string): void {
    room.setServerFields(shapeId, { syncState, syncError })
  }

  // ---- 受付の作成 ------------------------------------------------------------
  function failed(room: Room, shapeId: string, key: string, body: string, e: unknown, isBoard: boolean): void {
    if (!(e instanceof GembaseError)) {
      // 想定外(通信の失敗は GembaseError になる)。送信待ちのまま次の定期で送り直す。文は載せない(値が入りうる)
      console.error(`[sync] 受付の作成で想定外の失敗(${errName(e)})`)
      waitUntil.set(key, deps.now() + retryMs)
      return
    }
    if (e.kind === 'unavailable') {
      waitUntil.set(key, deps.now() + retryMs)
      return
    }
    if (e.kind === 'invalid') {
      mark(room, shapeId, 'エラー', describeErrors(e.errors, e.message))
      refusedBody.set(key, body)
      return
    }
    // rejected(権限・ロック・見つからない)・conflict(作成では来ないはずだが、同じ扱い)
    if (isBoard && (e.status === 401 || e.status === 403)) {
      mark(room, shapeId, 'エラー', MSG_TOKEN_UNUSABLE)
      waitUntil.set(key, deps.now() + retryMs)
      if (!tokenFailureLogged) {
        tokenFailureLogged = true
        console.error(`[sync] ボード用トークンが使えません(HTTP ${e.status})。.env の QC_GEMBASE_INTAKE_TOKEN を確かめてください`)
      }
      return
    }
    mark(room, shapeId, 'エラー', msgRefused(e.message))
    refusedBody.set(key, body)
  }

  /** 1 枚のカードを gembase へ送る。送れる状態でなければ印だけ付ける */
  async function processCard(room: Room, shapeId: string, force: boolean): Promise<void> {
    const key = keyOf(room.id, shapeId)
    if (inFlight.has(key)) return
    const card = room.getCard(shapeId)
    if (!card || !needsCreate(card)) {
      forget(key)
      return
    }
    const problems = validateCard(card)
    if (problems.length > 0) {
      forget(key)
      mark(room, shapeId, '下書き', problems.join('、'))
      return
    }
    const body = cardToIntake(card, { boardUrl: boardUrl(deps.config.publicUrl, room.id, shapeId) })
    const text = JSON.stringify(body.record)
    if (refusedBody.get(key) === text) return
    refusedBody.delete(key)
    if (!force && (waitUntil.get(key) ?? 0) > deps.now()) return

    inFlight.add(key)
    // 送っている間に直されたかを、返ったあとの比べる元にする(直した人は onClientUpdate が editorSid に残す)
    const sent = twoWayOf(card)
    editSig.set(key, sigOf(sent))
    editorSid.delete(key)
    let linked = false
    try {
      // ボード用トークンの失敗で エラー のまま再送するときは、送信待ち を書かない(状態が行き来して履歴が増える)
      if (!(card.syncState === 'エラー' && card.syncError === MSG_TOKEN_UNUSABLE)) mark(room, shapeId, '送信待ち', '')
      const clientKey = clientKeyFor(deps.secret, room.id, shapeId)
      let who = await creatorCredential(room, shapeId)
      for (;;) {
        try {
          const res = await deps.gembase.create('intake', body.record, clientKey, who.cred)
          // 作成が返ったら、番号と受付の id をカードに写す(再送で既にあった受付でも同じ番号が返る)
          const patch: Parameters<Room['setServerFields']>[1] = {
            gembaseId: res.id,
            gembaseRevision: res.revision,
            intakeState: '確定',
            status: '受付',
            syncState: '',
            syncError: ''
          }
          if (res.receiptNo !== undefined) patch.no = res.receiptNo
          // 作成の間に直された分は、送った中身との差で見つける。あれば 更新待ち にして、直した人のセッションで送る
          const current = room.getCard(shapeId)
          const dirty = current !== null && changedFields(twoWayOf(current), sent).length > 0
          if (dirty) patch.syncState = '更新待ち'
          base.set(key, sent)
          rows.delete(key)
          archivedSeen.set(key, current?.archived === true)
          room.setServerFields(shapeId, patch)
          linked = true
          // 作成が飛んでいる間にボードから外された。作った受付の board_url は、外れたものとして空にする
          if (current?.archived) urlPending.add(key)
          if (dirty) armDebounce(room, shapeId)
          forget(key)
          tokenFailureLogged = false
          return
        } catch (e) {
          // 作った人のセッションが無くなっていた(401)・その人の権限で断られた(403)。この作成だけボード用トークンで送る(変更の送信はしない)
          if (e instanceof GembaseError && (e.status === 401 || e.status === 403) && !who.isBoard) {
            who = board()
            continue
          }
          failed(room, shapeId, key, text, e, who.isBoard)
          return
        }
      }
    } finally {
      inFlight.delete(key)
      if (!linked) {
        editSig.delete(key)
        editorSid.delete(key)
      }
    }
  }

  // ---- 変更の送信 ------------------------------------------------------------
  /** カードごとの書込を順に並べる(同じ受付を同時に書かない) */
  function enqueue(key: string, fn: () => Promise<void>): Promise<void> {
    const prev = queue.get(key) ?? Promise.resolve()
    const p: Promise<void> = prev
      .then(fn)
      .catch((e) => {
        console.error(`[sync] 書込に失敗(${errName(e)})`)
      })
      .finally(() => {
        if (queue.get(key) === p) queue.delete(key)
      })
    queue.set(key, p)
    return p
  }

  /** 変更の送信を 2 秒後に仕切り直す(続けて直した分は 1 回にまとまる) */
  function armDebounce(room: Room, shapeId: string): void {
    if (!running) return
    const key = keyOf(room.id, shapeId)
    debounce.get(key)?.()
    debounce.set(
      key,
      deps.setTimer(() => {
        debounce.delete(key)
        return pushCard(room, shapeId, false)
      }, DEBOUNCE_MS)
    )
  }

  /** 直す途中の印(待ち・直した人・断られた中身)を全部捨てる */
  function forgetEdit(key: string): void {
    debounce.get(key)?.()
    debounce.delete(key)
    editSig.delete(key)
    editorSid.delete(key)
    refused.delete(key)
    pushWait.delete(key)
  }

  /** クライアントがカードを直した。両方向の欄が gembase の値と違えば 更新待ち にして送りを仕切り直し、archived の変化は board_url の書き直しに回す */
  function noteClientEdit(room: Room, shapeId: string, user: SessionUser): void {
    const card = room.getCard(shapeId)
    if (!card) return
    const key = keyOf(room.id, shapeId)
    const sig = sigOf(twoWayOf(card))
    if (card.gembaseId === '') {
      // 受付がまだ無い。作成が飛んでいる間の編集なら、直した人を覚える(作成が返ったあとに、その人のセッションで送る)
      if (inFlight.has(key) && editSig.get(key) !== sig) {
        editSig.set(key, sig)
        editorSid.set(key, user.sid)
      }
      return
    }

    // ボードから外した/戻した(クライアント起点の変化だけ)。外すと board_url を空に、戻すと書き直す
    const wasArchived = archivedSeen.get(key) ?? false
    archivedSeen.set(key, card.archived)
    if (card.archived !== wasArchived) urlPending.add(key)

    const b = base.get(key)
    const dirty = b === undefined || changedFields(twoWayOf(card), b).length > 0
    if (!dirty) {
      // 元の値に戻した(送るものが無い)。待ちを畳む
      if (card.syncState === '更新待ち' || refused.has(key)) {
        forgetEdit(key)
        mark(room, shapeId, '', '')
      } else {
        editSig.delete(key)
      }
      return
    }
    if (card.syncState === 'エラー' && refused.get(key) === sig) return // この中身は断られ済み
    const changedNow = editSig.get(key) !== sig
    if (changedNow) {
      editSig.set(key, sig)
      editorSid.set(key, user.sid)
      refused.delete(key)
    }
    const wasPending = card.syncState === '更新待ち'
    if (!wasPending || card.syncError !== '') mark(room, shapeId, '更新待ち', '')
    // 動かした・大きさを変えたなどボードだけの変更は、待ちを仕切り直さない(送る人も変えない)
    if (changedNow || !wasPending) armDebounce(room, shapeId)
  }

  function pushCard(room: Room, shapeId: string, force: boolean): Promise<void> {
    if (!running) return Promise.resolve()
    const key = keyOf(room.id, shapeId)
    const queued = pushQueued.get(key)
    if (queued) {
      // まだ始まっていない送信がある。それが始まるときに最新のカードを見るので合流する
      if (force) queued.force = true
      return queue.get(key) ?? Promise.resolve()
    }
    pushQueued.set(key, { force })
    return enqueue(key, async () => {
      const mine = pushQueued.get(key)
      pushQueued.delete(key)
      await doPush(room, shapeId, key, mine?.force ?? force)
    })
  }

  /** 比べる元(base)と明細の行が無いとき、受付を 1 件読んで補う。base は無いときだけ入れる(送る前の値を守る) */
  async function ensureIntake(room: Room, shapeId: string, gembaseId: string): Promise<'ok' | 'retry' | 'gone'> {
    const key = keyOf(room.id, shapeId)
    let intakes: Map<string, GembaseRecord>
    try {
      intakes = await fetchIntakes([gembaseId])
    } catch (e) {
      logPullFailure(e)
      return 'retry'
    }
    const intake = intakes.get(gembaseId)
    if (!intake) return 'gone'
    rows.set(key, itemRowsOf(intake))
    const card = room.getCard(shapeId)
    if (card && !base.has(key)) base.set(key, twoWayOf({ ...card, ...intakeToCardPatch(intake, []) }))
    return 'ok'
  }

  async function doPush(room: Room, shapeId: string, key: string, force: boolean): Promise<void> {
    if (!running) return
    const linkedAndPending = (c: RequestCardShape | null): c is RequestCardShape => c !== null && c.gembaseId !== '' && c.syncState === '更新待ち'
    let card = room.getCard(shapeId)
    if (!linkedAndPending(card)) return
    if (!force && (pushWait.get(key) ?? 0) > deps.now()) return

    // 送る人: 変えた人のセッション。無ければ送らず、gembase の値に戻す(ボード用トークンで欄は送らない)
    const sid = editorSid.get(key) ?? room.writerSid(shapeId) ?? ''
    const who = sid ? await bearerOf(sid) : null
    if (!running) return
    if (!who) {
      if (!(await revert(room, shapeId, MSG_UNSENT))) pushWait.set(key, deps.now() + retryMs)
      return
    }

    if (!base.has(key) || !rows.has(key)) {
      const got = await ensureIntake(room, shapeId, card.gembaseId)
      if (!running) return
      if (got === 'retry') {
        pushWait.set(key, deps.now() + retryMs)
        return
      }
      if (got === 'gone') {
        forgetEdit(key)
        mark(room, shapeId, 'エラー', MSG_NOT_FOUND)
        return
      }
    }

    // ここから送るまで await を挟まない(読んだカードと送る中身を食い違わせない)
    card = room.getCard(shapeId)
    const b = base.get(key)
    if (!linkedAndPending(card) || !b) return
    const now = twoWayOf(card)
    const changed = changedFields(now, b)
    if (changed.length === 0) {
      forgetEdit(key)
      mark(room, shapeId, '', '')
      return
    }
    // 今回の変更で新しく生じた不備だけで止める(受付が元から持つ不備のせいで、ほかの欄の変更まで止めない)
    const before = new Set(validateCard({ ...card, ...(b as Partial<RequestCardShape>) }))
    const fresh = validateCard(card).filter((p) => !before.has(p))
    if (fresh.length > 0) {
      mark(room, shapeId, '更新待ち', fresh.join('、').slice(0, MAX_ERROR_TEXT))
      return
    }
    const plan = intakeUpdateFor(card, changed, rows.get(key) ?? [])
    const sentFields = changed.filter((f) => !(plan.itemsBlocked && isItemField(f)))
    if (plan.itemsBlocked) {
      // 明細が 2 行以上の受付はボードでは直せない。明細の欄は gembase の値に戻す
      const back: Partial<RequestCardShape> = {}
      for (const f of changed) if (isItemField(f)) Object.assign(back, { [f]: b[f] })
      room.setServerFields(shapeId, back)
      if (sentFields.length === 0) {
        forgetEdit(key)
        mark(room, shapeId, '', MSG_MULTI_ROW)
        return
      }
    }

    let revision: string
    try {
      const res = await deps.gembase.update('intake', card.gembaseId, plan.record, card.gembaseRevision || null, who)
      revision = res.revision
    } catch (e) {
      await updateFailed(room, shapeId, key, e, sigOf(now))
      return
    }
    // 送れた。送った欄を比べる元に入れ、送っている間に直された分が残っていれば 更新待ち のまま次の送りに回す
    const sentBase: TwoWay = { ...b }
    for (const f of sentFields) sentBase[f] = now[f]
    base.set(key, sentBase)
    pushWait.delete(key)
    refused.delete(key)
    const after = room.getCard(shapeId)
    const dirtyAfter = after !== null && changedFields(twoWayOf(after), sentBase).length > 0
    room.setServerFields(shapeId, {
      gembaseRevision: revision,
      syncState: dirtyAfter ? '更新待ち' : '',
      syncError: dirtyAfter || !plan.itemsBlocked ? '' : MSG_MULTI_ROW
    })
    if (dirtyAfter) armDebounce(room, shapeId)
    else forgetEdit(key)
  }

  async function updateFailed(room: Room, shapeId: string, key: string, e: unknown, sentSig: string): Promise<void> {
    if (!(e instanceof GembaseError)) {
      console.error(`[sync] 変更の送信で想定外の失敗(${errName(e)})`)
      pushWait.set(key, deps.now() + retryMs)
      return
    }
    if (e.kind === 'unavailable') {
      pushWait.set(key, deps.now() + retryMs) // 更新待ち のまま。定期で送り直す
      return
    }
    if (e.kind === 'invalid') {
      const cur = room.getCard(shapeId)
      if (cur && sigOf(twoWayOf(cur)) !== sentSig) {
        armDebounce(room, shapeId) // 送っている間にまた直された。直した中身で送り直す
        return
      }
      refused.set(key, sentSig)
      debounce.get(key)?.()
      debounce.delete(key)
      mark(room, shapeId, 'エラー', describeErrors(e.errors, e.message))
      return
    }
    if (e.kind === 'conflict') {
      // ほかで変わった。読み直して上書きする(読めなければ 更新待ち のまま、定期で送り直す)
      if (!(await refreshCard(room, shapeId, MSG_CONFLICT))) pushWait.set(key, deps.now() + retryMs)
      return
    }
    // rejected。401 = その人のセッションが無くなった(送れなかった変更を元に戻す)、ほかは gembase の断り
    if (!(await revert(room, shapeId, e.status === 401 ? MSG_UNSENT : msgRefused(e.message)))) pushWait.set(key, deps.now() + retryMs)
  }

  /** 送れなかった変更を捨てて gembase の値に戻し、文を付ける。読めなければ、比べる元の値に戻す。どちらもできなければ false(直しは残す) */
  async function revert(room: Room, shapeId: string, message: string): Promise<boolean> {
    if (await refreshCard(room, shapeId, message)) return true
    const key = keyOf(room.id, shapeId)
    const b = base.get(key)
    if (!b) return false
    room.setServerFields(shapeId, { ...(b as Partial<RequestCardShape>), syncState: '', syncError: message })
    forgetEdit(key)
    return true
  }

  // ---- 読み戻し --------------------------------------------------------------
  function logPullFailure(e: unknown): void {
    if (e instanceof GembaseError) {
      if (e.status === 401 || e.status === 403) {
        logOnce('pull-token', `[sync] ボード用トークンで受付を読めません(HTTP ${e.status})。.env の QC_GEMBASE_INTAKE_TOKEN を確かめてください`)
      } else {
        logOnce('pull-failed', `[sync] gembase から受付を読めません(${e.kind}、HTTP ${e.status})。次の定期でやり直します`)
      }
    } else {
      logOnce('pull-failed', `[sync] gembase から受付を読めません(${errName(e)})`)
    }
  }

  async function fetchIntakes(gembaseIds: string[]): Promise<Map<string, GembaseRecord>> {
    const records = await deps.gembase.query('intake', `$id in (${idList(gembaseIds)})`, intakeCred())
    const out = new Map<string, GembaseRecord>()
    for (const r of records) {
      const id = fieldText(r, '$id')
      if (id !== '') out.set(id, r)
    }
    logged.delete('pull-token')
    logged.delete('pull-failed')
    return out
  }

  /** 依頼の状態。読めなければ null(状態の書き換えを諦めるだけで、受付の欄は読み戻す) */
  async function fetchRequests(gembaseIds: string[]): Promise<Map<string, GembaseRecord[]> | null> {
    try {
      const records = await deps.gembase.query('request', `intake_id in (${idList(gembaseIds)})`, requestCred())
      const out = new Map<string, GembaseRecord[]>()
      for (const r of records) {
        const id = fieldText(r, 'intake_id')
        if (id === '') continue
        const list = out.get(id) ?? []
        list.push(r)
        out.set(id, list)
      }
      logged.delete('request-failed')
      return out
    } catch (e) {
      const status = e instanceof GembaseError ? ` HTTP ${e.status}` : ''
      logOnce('request-failed', `[sync] 依頼の状態を読めません(${e instanceof GembaseError ? e.kind : errName(e)}${status})。.env の QC_GEMBASE_REQUEST_TOKEN を確かめてください`)
      return null
    }
  }

  async function fetchPulled(gembaseIds: string[]): Promise<Pulled> {
    const intakes = await fetchIntakes(gembaseIds)
    return { intakes, requests: await fetchRequests(gembaseIds) }
  }

  /** 読んだ受付をカードへ書く。比べる元・明細の行も合わせる。extra は同じ書込に足す欄 */
  function writeIntake(room: Room, shapeId: string, card: RequestCardShape, intake: GembaseRecord, requests: GembaseRecord[] | null, extra: Partial<RequestCardShape>): void {
    const key = keyOf(room.id, shapeId)
    const patch = intakeToCardPatch(intake, requests ?? [])
    // 依頼を読めなかったときの状態は、受付だけで決まる 取消・差戻し のほかは変えない
    if (requests === null && patch.intakeState !== '取消' && patch.intakeState !== '差戻し') delete patch.status
    room.setServerFields(shapeId, { ...patch, ...extra })
    const after = room.getCard(shapeId)
    if (after) base.set(key, twoWayOf(after))
    rows.set(key, itemRowsOf(intake))
    if (!archivedSeen.has(key)) archivedSeen.set(key, card.archived)
  }

  /** 1 枚のカードに、読んだ受付を当てる。更新待ち・断られた直しのあるカードと、読んでいる間に書込のあったカードは飛ばす */
  function applyPulled(room: Room, shapeId: string, gembaseId: string, startRevision: string, got: Pulled): void {
    const card = room.getCard(shapeId)
    if (!card || card.gembaseId !== gembaseId) return
    const key = keyOf(room.id, shapeId)
    const intake = got.intakes.get(gembaseId)
    if (!intake) {
      if (card.syncState !== '更新待ち') mark(room, shapeId, 'エラー', MSG_NOT_FOUND)
      return
    }
    const b = base.get(key)
    const held = card.syncState === '更新待ち' || (refused.has(key) && b !== undefined && changedFields(twoWayOf(card), b).length > 0)
    if (held) {
      // 直しは残す。送るときの比べる元と明細の行だけ補う
      rows.set(key, itemRowsOf(intake))
      if (!b) base.set(key, twoWayOf({ ...card, ...intakeToCardPatch(intake, []) }))
      return
    }
    if (card.gembaseRevision !== startRevision) return // 読んでいる間に送った(古い値で上書きしない)
    const clearsNotFound = card.syncState === 'エラー' && card.syncError === MSG_NOT_FOUND
    writeIntake(room, shapeId, card, intake, got.requests?.get(gembaseId) ?? (got.requests ? [] : null), clearsNotFound ? { syncState: '', syncError: '' } : {})
  }

  /** 部屋の、受付に紐付いたカードを 100 件ずつ読み戻す */
  async function pullRoom(room: Room): Promise<void> {
    pruneRoom(room)
    const targets: Array<{ shapeId: string; gembaseId: string; revision: string }> = []
    for (const { id } of room.linkedCards()) {
      const card = room.getCard(id)
      if (card && card.gembaseId !== '') targets.push({ shapeId: id, gembaseId: card.gembaseId, revision: card.gembaseRevision })
    }
    for (let i = 0; i < targets.length; i += PULL_CHUNK) {
      if (!running) return
      const part = targets.slice(i, i + PULL_CHUNK)
      let got: Pulled
      try {
        got = await fetchPulled([...new Set(part.map((t) => t.gembaseId))])
      } catch (e) {
        logPullFailure(e)
        return
      }
      if (!running) return
      for (const t of part) applyPulled(room, t.shapeId, t.gembaseId, t.revision, got)
    }
  }

  /** そのカード 1 枚を gembase の値で上書きする(直しは捨てる)。文は syncError に載せる。読めなければ false */
  async function refreshCard(room: Room, shapeId: string, message: string): Promise<boolean> {
    const card = room.getCard(shapeId)
    if (!card || card.gembaseId === '') return true
    const key = keyOf(room.id, shapeId)
    let got: Pulled
    try {
      got = await fetchPulled([card.gembaseId])
    } catch (e) {
      logPullFailure(e)
      return false
    }
    const current = room.getCard(shapeId)
    if (!current || current.gembaseId !== card.gembaseId) return true
    forgetEdit(key)
    const intake = got.intakes.get(card.gembaseId)
    if (!intake) {
      mark(room, shapeId, 'エラー', MSG_NOT_FOUND)
      return true
    }
    writeIntake(room, shapeId, current, intake, got.requests?.get(card.gembaseId) ?? (got.requests ? [] : null), { syncState: '', syncError: message })
    return true
  }

  /** 消えたカードの覚えを捨てる */
  function pruneRoom(room: Room): void {
    const prefix = `${room.id}\n`
    const alive = (k: string): boolean => !k.startsWith(prefix) || room.shapes.has(k.slice(prefix.length))
    for (const m of [base, rows, editSig, editorSid, refused, pushWait, urlWait, archivedSeen] as Array<Map<string, unknown>>) {
      for (const k of [...m.keys()]) if (!alive(k)) m.delete(k)
    }
    for (const k of [...debounce.keys()]) {
      if (!alive(k)) {
        debounce.get(k)?.()
        debounce.delete(k)
      }
    }
    for (const k of [...urlPending]) if (!alive(k)) urlPending.delete(k)
  }

  /** 開いたばかりの部屋: 保存済みの(同期済みの)カードの値を、比べる元の仮の値にする。読み戻しが来れば本当の値に直る */
  function seedRoom(room: Room): void {
    for (const { id, syncState } of room.linkedCards()) {
      const key = keyOf(room.id, id)
      const card = room.getCard(id)
      if (!card) continue
      if (!base.has(key) && syncState !== '更新待ち') base.set(key, twoWayOf(card))
      if (!archivedSeen.has(key)) archivedSeen.set(key, card.archived)
    }
  }

  // ---- board_url -------------------------------------------------------------
  /** ボードから外したら board_url を空に、戻したら書き直す。ボード用トークンで書く(失敗は残して定期で送り直す) */
  async function writeBoardUrl(room: Room, shapeId: string, key: string): Promise<void> {
    const card = room.getCard(shapeId)
    if (!card || card.gembaseId === '') {
      urlPending.delete(key)
      return
    }
    const archived = card.archived
    const want = archived ? '' : boardUrl(deps.config.publicUrl, room.id, shapeId)
    try {
      const res = await deps.gembase.update('intake', card.gembaseId, { board_url: { value: want } }, card.gembaseRevision || null, intakeCred())
      room.setServerFields(shapeId, { gembaseRevision: res.revision })
      urlWait.delete(key)
      logged.delete('url-token')
      if (room.getCard(shapeId)?.archived === archived) urlPending.delete(key) // 書いている間にまた変えられたら残す
    } catch (e) {
      urlWait.set(key, deps.now() + retryMs)
      if (e instanceof GembaseError && (e.status === 401 || e.status === 403)) {
        logOnce('url-token', `[sync] ボード用トークンで board_url を書けません(HTTP ${e.status})。.env の QC_GEMBASE_INTAKE_TOKEN を確かめてください`)
      } else if (!(e instanceof GembaseError)) {
        console.error(`[sync] board_url の書込で想定外の失敗(${errName(e)})`)
      }
    }
  }

  async function reconcileUrls(room: Room, force: boolean): Promise<void> {
    const prefix = `${room.id}\n`
    for (const key of [...urlPending]) {
      if (!key.startsWith(prefix)) continue
      if (!force && (urlWait.get(key) ?? 0) > deps.now()) continue
      const shapeId = key.slice(prefix.length)
      await enqueue(key, () => writeBoardUrl(room, shapeId, key))
    }
  }

  /** 送れていない変更(2 秒の待ちが無い 更新待ち)を、定期の巡回で送り直す */
  async function retryUpdates(room: Room): Promise<void> {
    for (const c of room.linkedCards()) {
      if (c.syncState !== '更新待ち') continue
      if (debounce.has(keyOf(room.id, c.id))) continue
      await pushCard(room, c.id, true)
    }
  }

  // ---- 巡回 ------------------------------------------------------------------
  async function sweepRoom(room: Room, force: boolean): Promise<void> {
    for (const id of room.unlinkedCardIds()) {
      if (!running) return
      try {
        await processCard(room, id, force)
      } catch (e) {
        console.error(`[sync] カードの処理に失敗(${errName(e)})`)
      }
    }
    if (!running) return
    await reconcileUrls(room, force)
    if (force) await retryUpdates(room)
  }

  async function runLoop(roomId: string, loop: RoomLoop): Promise<void> {
    try {
      const room = await deps.rooms.get(roomId)
      if (!room) return
      while ((loop.sweep || loop.pull) && running) {
        const { sweep, force, pull } = loop
        loop.sweep = false
        loop.force = false
        loop.pull = false
        try {
          if (sweep) await sweepRoom(room, force)
          if (pull && running) await pullRoom(room)
        } catch (e) {
          console.error(`[sync] 部屋の巡回に失敗(${errName(e)})`)
        }
      }
    } catch (e) {
      console.error(`[sync] 部屋の巡回に失敗(${errName(e)})`)
    } finally {
      // await を挟まずに空ける(判定のあとに来た契機を取りこぼさない)
      loop.promise = null
    }
  }

  function request(roomId: string, what: { sweep?: boolean; force?: boolean; pull?: boolean }): Promise<void> {
    if (!running) return Promise.resolve()
    let loop = loops.get(roomId)
    if (!loop) {
      loop = { sweep: false, force: false, pull: false, promise: null }
      loops.set(roomId, loop)
    }
    if (what.sweep) loop.sweep = true
    if (what.force) loop.force = true
    if (what.pull) loop.pull = true
    const pass = loop.promise ?? runLoop(roomId, loop)
    loop.promise = pass
    return pass
  }

  async function sweepAll(what: { force?: boolean; pull?: boolean; sweep?: boolean }): Promise<void> {
    const metas = await deps.rooms.list()
    await Promise.all(metas.map((m) => request(m.id, what)))
  }

  function arm(): void {
    if (!running) return
    cancelTimer = deps.setTimer(async () => {
      cancelTimer = null
      try {
        await sweepAll({ sweep: true, force: true })
      } catch (e) {
        console.error(`[sync] 定期の巡回に失敗(${errName(e)})`)
      } finally {
        arm()
      }
    }, retryMs)
  }

  function armPull(): void {
    if (!running) return
    cancelPullTimer = deps.setTimer(async () => {
      cancelPullTimer = null
      try {
        await sweepAll({ pull: true })
      } catch (e) {
        console.error(`[sync] 読み戻しの巡回に失敗(${errName(e)})`)
      } finally {
        armPull()
      }
    }, pullMs)
  }

  const onClientUpdate = (roomId: string, shapeIds: string[], user: SessionUser, room: Room): void => {
    if (!running) return
    for (const id of shapeIds) {
      try {
        noteClientEdit(room, id, user)
      } catch (e) {
        console.error(`[sync] カードの変更の確認に失敗(${errName(e)})`)
      }
    }
    void request(roomId, { sweep: true })
  }

  /** 版の復元のあと: 受付の作成と読み戻しをやり直す(復元で古い値に戻ったカードを gembase の値に直す) */
  const onRestored = (roomId: string): void => {
    void request(roomId, { sweep: true, pull: true })
  }

  return {
    async start() {
      if (running) return
      running = true
      deps.rooms.onClientUpdate = onClientUpdate
      deps.rooms.onRestored = onRestored
      deps.rooms.onOpen = seedRoom
      arm()
      armPull()
      await sweepAll({ sweep: true, force: true, pull: true })
    },
    async stop() {
      running = false
      cancelTimer?.()
      cancelTimer = null
      cancelPullTimer?.()
      cancelPullTimer = null
      for (const cancel of debounce.values()) cancel()
      debounce.clear()
      if (deps.rooms.onClientUpdate === onClientUpdate) deps.rooms.onClientUpdate = null
      if (deps.rooms.onRestored === onRestored) deps.rooms.onRestored = null
      if (deps.rooms.onOpen === seedRoom) deps.rooms.onOpen = null
      await Promise.all([...loops.values()].map((l) => l.promise))
      while (queue.size > 0) await Promise.all([...queue.values()])
    },
    kick(roomId) {
      return request(roomId, { sweep: true })
    },
    pull(roomId) {
      return request(roomId, { pull: true })
    }
  }
}
