/**
 * ボードのカード ⇔ gembase の受付(intake)の同期。ここでは「受付を作る」ところまで(変更の送信・読み戻しは続きの仕事)。
 *
 * 受付番号はボードで採番せず、gembase が付けた receipt_no をカードに写す。送り直しても二重にならないよう、
 * clientKey はカード(部屋 id と図形 id)から決まる値で、サーバーを作り直しても同じ(clientKeyFor)。
 * 送信待ちの印はカードの syncState に残るので、落ちたあとの起動時にも同じ clientKey で送り直せる。
 *
 * 部屋ごとに同時に 1 本の巡回だけが走る(実行中に来た契機は、終わったあとにもう一巡する)。
 * サーバー起点の書込(番号・gembaseId・状態)は契機にならない(Room.onClientUpdate はクライアント起点だけ)。
 */
import type { Auth } from '../auth'
import type { Room, RoomManager } from '../rooms'
import type { RequestCardShape } from '../../../shared/shapes'
import type { SyncState } from '../../../shared/vocab'
import { GembaseError, type Credential, type GembaseClient } from './client'
import { boardUrl, cardToIntake, clientKeyFor, validateCard } from './mapping'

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
  /** ボード用トークン(intake の view/add/edit)。作った人のセッションが無いときの作成に使う */
  intakeToken: string
  /** この図面ボードの公開 URL(末尾の / なし)。受付の board_url の元 */
  publicUrl: string
  /** 送り直しの間隔(秒)。省略・0 以下・数でないときは 30 */
  retrySec?: number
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
  /** 契機の登録(クライアントの更新・定期)を始め、全部屋を一巡する。一巡が終わると解決する */
  start(): Promise<void>
  /** 契機を止め、走っている巡回が終わるのを待つ */
  stop(): Promise<void>
  /** その部屋を巡回する(クライアントの更新が来たとき)。巡回が落ち着くと解決する */
  kick(roomId: string): Promise<void>
}

const DEFAULT_RETRY_SEC = 30
const MSG_TOKEN_UNUSABLE = 'ボード用トークンが使えません'
const MAX_ERROR_TEXT = 300

interface RoomLoop {
  /** 実行中に来た契機。巡回の最後に見て、立っていればもう一巡する */
  requested: boolean
  /** 定期の契機(送れなかった物の待ちを無視して送り直す) */
  force: boolean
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

export function createBoardSync(deps: BoardSyncDeps): BoardSync {
  const retryMs = (deps.config.retrySec !== undefined && deps.config.retrySec > 0 && Number.isFinite(deps.config.retrySec) ? deps.config.retrySec : DEFAULT_RETRY_SEC) * 1000
  const loops = new Map<string, RoomLoop>()
  /** 作成が飛んでいるカード(部屋 id + 図形 id)。同じカードの作成を重ねない */
  const inFlight = new Set<string>()
  /** この時刻より前は、クライアントの更新では送り直さない(届かなかった物・ボード用トークンの失敗)。定期の契機は待たずに送り直す */
  const waitUntil = new Map<string, number>()
  /** gembase に断られたときの送る中身。同じ中身は、クライアントが直すまで送り直さない */
  const refusedBody = new Map<string, string>()
  let running = false
  let cancelTimer: (() => void) | null = null
  let tokenFailureLogged = false

  const keyOf = (roomId: string, shapeId: string): string => `${roomId}\n${shapeId}`
  const forget = (key: string): void => {
    waitUntil.delete(key)
    refusedBody.delete(key)
  }
  const board = (): { cred: Credential; isBoard: boolean } => ({ cred: { token: deps.config.intakeToken }, isBoard: true })

  /** 作った人(カードを最後に書いたクライアント)のセッションが生きていればその人の bearer、無ければボード用トークン */
  async function creatorCredential(room: Room, shapeId: string): Promise<{ cred: Credential; isBoard: boolean }> {
    const sid = room.writerSid(shapeId)
    if (sid) {
      try {
        const c = await deps.auth.credentialFor(sid)
        if (c) return { cred: { bearer: c.bearer }, isBoard: false }
      } catch {
        /* 取れなければボード用トークン */
      }
    }
    return board()
  }

  function mark(room: Room, shapeId: string, syncState: SyncState, syncError: string): void {
    room.setServerFields(shapeId, { syncState, syncError })
  }

  function failed(room: Room, shapeId: string, key: string, body: string, e: unknown, isBoard: boolean): void {
    if (!(e instanceof GembaseError)) {
      // 想定外(通信の失敗は GembaseError になる)。送信待ちのまま次の定期で送り直す。文は載せない(値が入りうる)
      console.error(`[sync] 受付の作成で想定外の失敗(${e instanceof Error ? e.name : typeof e})`)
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
    mark(room, shapeId, 'エラー', `gembase が変更を断りました: ${e.message}`.slice(0, MAX_ERROR_TEXT))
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
    try {
      mark(room, shapeId, '送信待ち', '')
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
          room.setServerFields(shapeId, patch)
          forget(key)
          tokenFailureLogged = false
          return
        } catch (e) {
          // 作った人のセッションが無くなっていた(401)。この作成だけボード用トークンで送る(変更の送信はしない)
          if (e instanceof GembaseError && e.status === 401 && !who.isBoard) {
            who = board()
            continue
          }
          failed(room, shapeId, key, text, e, who.isBoard)
          return
        }
      }
    } finally {
      inFlight.delete(key)
    }
  }

  async function sweepRoom(room: Room, force: boolean): Promise<void> {
    for (const id of room.unlinkedCardIds()) {
      if (!running) return
      try {
        await processCard(room, id, force)
      } catch (e) {
        console.error(`[sync] カードの処理に失敗(${e instanceof Error ? e.name : typeof e})`)
      }
    }
  }

  async function runLoop(roomId: string, loop: RoomLoop): Promise<void> {
    try {
      const room = await deps.rooms.get(roomId)
      if (!room) return
      while (loop.requested && running) {
        const force = loop.force
        loop.requested = false
        loop.force = false
        await sweepRoom(room, force)
      }
    } catch (e) {
      console.error(`[sync] 部屋の巡回に失敗(${e instanceof Error ? e.name : typeof e})`)
    } finally {
      // await を挟まずに空ける(判定のあとに来た契機を取りこぼさない)
      loop.promise = null
    }
  }

  function request(roomId: string, force: boolean): Promise<void> {
    if (!running) return Promise.resolve()
    let loop = loops.get(roomId)
    if (!loop) {
      loop = { requested: false, force: false, promise: null }
      loops.set(roomId, loop)
    }
    loop.requested = true
    if (force) loop.force = true
    const pass = loop.promise ?? runLoop(roomId, loop)
    loop.promise = pass
    return pass
  }

  async function sweepAll(): Promise<void> {
    const metas = await deps.rooms.list()
    await Promise.all(metas.map((m) => request(m.id, true)))
  }

  function arm(): void {
    if (!running) return
    cancelTimer = deps.setTimer(async () => {
      cancelTimer = null
      try {
        await sweepAll()
      } catch (e) {
        console.error(`[sync] 定期の巡回に失敗(${e instanceof Error ? e.name : typeof e})`)
      } finally {
        arm()
      }
    }, retryMs)
  }

  const onClientUpdate = (roomId: string): void => {
    void request(roomId, false)
  }

  return {
    async start() {
      if (running) return
      running = true
      deps.rooms.onClientUpdate = onClientUpdate
      arm()
      await sweepAll()
    },
    async stop() {
      running = false
      cancelTimer?.()
      cancelTimer = null
      if (deps.rooms.onClientUpdate === onClientUpdate) deps.rooms.onClientUpdate = null
      await Promise.all([...loops.values()].map((l) => l.promise))
    },
    kick(roomId) {
      return request(roomId, false)
    }
  }
}
