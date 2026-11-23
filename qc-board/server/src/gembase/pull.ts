/**
 * gembase の受付・依頼の状態をカードへ読み戻す。受付はボード用トークン、依頼は依頼用トークンで、100 件ずつ読む。
 * 読んだ値の書込はサーバー起点なので、直しの送信の契機にならない(比べる元 base も同じ値にする)。
 */
import type { Room } from '../rooms'
import { GembaseError } from './client'
import {
  changedFields,
  intakeIdOf,
  intakeToCardPatch,
  intakesByIdQuery,
  itemRowsOf,
  requestIntakeIdOf,
  requestsByIntakeQuery,
  twoWayOf,
  type GembaseRecord
} from './mapping'
import { CLOSED_STATUSES, type RequestCardShape } from '../../../shared/shapes'
import type { DisplayState } from '../../../shared/vocab'
import { MSG_NOT_FOUND, errName, type SyncContext } from './sync-context'

/**
 * 表示が 完了・取消 になった時刻(自動アーカイブの数え始め)の書込。新しい表示 status が 完了・取消 で、まだ 0 なら now を、
 * 完了・取消 でなくなったら 0 を書く。status が分からない(undefined)・変わらなくてよいときは何も書かない
 */
export function closedAtPatch(card: Pick<RequestCardShape, 'closedAt'>, status: DisplayState | undefined, now: number): Partial<RequestCardShape> {
  if (status === undefined) return {}
  const closed = CLOSED_STATUSES.includes(status)
  if (closed && card.closedAt === 0) return { closedAt: now }
  if (!closed && card.closedAt !== 0) return { closedAt: 0 }
  return {}
}

/** 1 回の検索に入れる受付の数 */
const PULL_CHUNK = 100

/** 読み戻しの失敗の印の範囲。部屋の読み戻しは塊ごと、カード 1 枚の読みは部屋ごとに 1 つ(SyncContext.settleRoom が片付ける) */
const chunkScope = (roomId: string, i: number): string => `${roomId}#${i}`
const cardScope = (roomId: string): string => `${roomId}#c`

/** 読み戻しで読んだ 1 まとまり */
export interface Pulled {
  intakes: Map<string, GembaseRecord>
  /** 受付の $id → 依頼。依頼を読めなかったときは null(依頼の状態は書き換えない) */
  requests: Map<string, GembaseRecord[]> | null
}

/** その受付の依頼。依頼を読めていないときは null、読めていて無ければ空 */
const requestsFor = (got: Pulled, gembaseId: string): GembaseRecord[] | null => (got.requests === null ? null : (got.requests.get(gembaseId) ?? []))

export function logPullFailure(ctx: SyncContext, e: unknown, scope: string): void {
  ctx.noteIntakeRead(scope, e)
  if (e instanceof GembaseError) {
    if (e.status === 401 || e.status === 403) {
      ctx.logOnce('pull-token', `[sync] ボード用トークンで受付を読めません(HTTP ${e.status})。.env の QC_GEMBASE_INTAKE_TOKEN を確かめてください`)
    } else {
      ctx.logOnce('pull-failed', `[sync] gembase から受付を読めません(${e.kind}、HTTP ${e.status})。次の定期でやり直します`)
    }
  } else {
    ctx.logOnce('pull-failed', `[sync] gembase から受付を読めません(${errName(e)})`)
  }
}

export async function fetchIntakes(ctx: SyncContext, gembaseIds: string[], scope: string): Promise<Map<string, GembaseRecord>> {
  const records = await ctx.deps.gembase.query('intake', intakesByIdQuery(gembaseIds), ctx.intakeCred())
  const out = new Map<string, GembaseRecord>()
  for (const r of records) {
    const id = intakeIdOf(r)
    if (id !== '') out.set(id, r)
  }
  ctx.clearLog('pull-token')
  ctx.clearLog('pull-failed')
  ctx.noteIntakeRead(scope)
  return out
}

/** 依頼の状態。読めなければ null(状態の書き換えを諦めるだけで、受付の欄は読み戻す) */
async function fetchRequests(ctx: SyncContext, gembaseIds: string[], scope: string): Promise<Map<string, GembaseRecord[]> | null> {
  try {
    const records = await ctx.deps.gembase.query('request', requestsByIntakeQuery(gembaseIds), ctx.requestCred())
    const out = new Map<string, GembaseRecord[]>()
    for (const r of records) {
      const id = requestIntakeIdOf(r)
      if (id === '') continue
      const list = out.get(id) ?? []
      list.push(r)
      out.set(id, list)
    }
    ctx.clearLog('request-failed')
    ctx.noteRequestRead(scope)
    return out
  } catch (e) {
    ctx.noteRequestRead(scope, e)
    const status = e instanceof GembaseError ? ` HTTP ${e.status}` : ''
    ctx.logOnce('request-failed', `[sync] 依頼の状態を読めません(${e instanceof GembaseError ? e.kind : errName(e)}${status})。.env の QC_GEMBASE_REQUEST_TOKEN を確かめてください`)
    return null
  }
}

async function fetchPulled(ctx: SyncContext, gembaseIds: string[], scope: string): Promise<Pulled> {
  const intakes = await fetchIntakes(ctx, gembaseIds, scope)
  return { intakes, requests: await fetchRequests(ctx, gembaseIds, scope) }
}

/** 読んだ受付をカードへ書く。比べる元・明細の行も合わせる。extra は同じ書込に足す欄 */
function writeIntake(ctx: SyncContext, room: Room, shapeId: string, card: RequestCardShape, intake: GembaseRecord, requests: GembaseRecord[] | null, extra: Partial<RequestCardShape>): void {
  const st = ctx.state(ctx.keyOf(room.id, shapeId))
  const patch = intakeToCardPatch(intake, requests ?? [])
  // 依頼を読めなかったときの状態は、受付だけで決まる 取消・差戻し のほかは変えない
  if (requests === null && patch.intakeState !== '取消' && patch.intakeState !== '差戻し') delete patch.status
  room.setServerFields(shapeId, { ...patch, ...closedAtPatch(card, patch.status, ctx.deps.now()), ...extra })
  const after = room.getCard(shapeId)
  if (after) st.base = twoWayOf(after)
  st.rows = itemRowsOf(intake)
  if (st.archivedSeen === undefined) st.archivedSeen = card.archived
}

/** 1 枚のカードに、読んだ受付を当てる。更新待ち・断られた直しのあるカードと、読んでいる間に書込のあったカードは飛ばす */
function applyPulled(ctx: SyncContext, room: Room, shapeId: string, gembaseId: string, startRevision: string, got: Pulled): void {
  const card = room.getCard(shapeId)
  if (!card || card.gembaseId !== gembaseId) return
  const st = ctx.state(ctx.keyOf(room.id, shapeId))
  const intake = got.intakes.get(gembaseId)
  if (!intake) {
    if (card.syncState !== '更新待ち') ctx.mark(room, shapeId, 'エラー', MSG_NOT_FOUND)
    return
  }
  const b = st.base
  const held = card.syncState === '更新待ち' || (st.refusedSig !== undefined && b !== undefined && changedFields(twoWayOf(card), b).length > 0)
  if (held) {
    // 直しは残す。送るときの比べる元と明細の行だけ補う
    st.rows = itemRowsOf(intake)
    if (!b) st.base = twoWayOf({ ...card, ...intakeToCardPatch(intake, []) })
    return
  }
  if (card.gembaseRevision !== startRevision) return // 読んでいる間に送った(古い値で上書きしない)
  const clearsNotFound = card.syncState === 'エラー' && card.syncError === MSG_NOT_FOUND
  writeIntake(ctx, room, shapeId, card, intake, requestsFor(got, gembaseId), clearsNotFound ? { syncState: '', syncError: '' } : {})
}

/** 部屋の、受付に紐付いたカードを 100 件ずつ読み戻す */
export async function pullRoom(ctx: SyncContext, room: Room): Promise<void> {
  pruneRoom(ctx, room)
  const targets: Array<{ shapeId: string; gembaseId: string; revision: string }> = []
  for (const { id } of room.linkedCards()) {
    const card = room.getCard(id)
    if (card && card.gembaseId !== '') targets.push({ shapeId: id, gembaseId: card.gembaseId, revision: card.gembaseRevision })
  }
  const chunks = Math.ceil(targets.length / PULL_CHUNK)
  for (let n = 0; n < chunks; n++) {
    if (!ctx.running) return
    const part = targets.slice(n * PULL_CHUNK, (n + 1) * PULL_CHUNK)
    let got: Pulled
    try {
      got = await fetchPulled(ctx, [...new Set(part.map((t) => t.gembaseId))], chunkScope(room.id, n))
    } catch (e) {
      logPullFailure(ctx, e, chunkScope(room.id, n))
      return
    }
    if (!ctx.running) return
    for (const t of part) applyPulled(ctx, room, t.shapeId, t.gembaseId, t.revision, got)
  }
  // 全部の塊を読み終えた。読まなくなった塊・カード 1 枚の読みの古い印を片付ける(読むものが無い部屋の印もここで消える)
  ctx.settleRoom(room.id, chunks)
}

/**
 * そのカード 1 枚を読み戻す(受付の確定・差戻し・取消のあと)。部屋の読み戻しと同じ決まり(更新待ちの直しは残す・読んでいる間に送った版は上書きしない)。
 * 読めたら true。受付に紐付いていないカード・無いカードは何もせず true
 */
export async function pullCard(ctx: SyncContext, room: Room, shapeId: string): Promise<boolean> {
  const card = room.getCard(shapeId)
  if (!card || card.gembaseId === '') return true
  let got: Pulled
  try {
    got = await fetchPulled(ctx, [card.gembaseId], cardScope(room.id))
  } catch (e) {
    logPullFailure(ctx, e, cardScope(room.id))
    return false
  }
  if (!ctx.running) return false
  applyPulled(ctx, room, shapeId, card.gembaseId, card.gembaseRevision, got)
  return true
}

/** そのカード 1 枚を gembase の値で上書きする(直しは捨てる)。文は syncError に載せる。読めなければ false */
export async function refreshCard(ctx: SyncContext, room: Room, shapeId: string, message: string): Promise<boolean> {
  const card = room.getCard(shapeId)
  if (!card || card.gembaseId === '') return true
  const key = ctx.keyOf(room.id, shapeId)
  let got: Pulled
  try {
    got = await fetchPulled(ctx, [card.gembaseId], cardScope(room.id))
  } catch (e) {
    logPullFailure(ctx, e, cardScope(room.id))
    return false
  }
  const current = room.getCard(shapeId)
  if (!current || current.gembaseId !== card.gembaseId) return true
  ctx.resetEdit(key)
  const intake = got.intakes.get(card.gembaseId)
  if (!intake) {
    ctx.mark(room, shapeId, 'エラー', MSG_NOT_FOUND)
    return true
  }
  writeIntake(ctx, room, shapeId, current, intake, requestsFor(got, card.gembaseId), { syncState: '', syncError: message })
  return true
}

/** ボードから消えたカードの覚えを捨てる */
function pruneRoom(ctx: SyncContext, room: Room): void {
  for (const key of ctx.keysOf(room)) {
    if (!room.shapes.has(ctx.shapeIdOf(room, key))) ctx.drop(key)
  }
}

/** 開いたばかりの部屋: 保存済みの(同期済みの)カードの値を、比べる元の仮の値にする。読み戻しが来れば本当の値に直る */
export function seedRoom(ctx: SyncContext, room: Room): void {
  for (const { id, syncState } of room.linkedCards()) {
    const st = ctx.state(ctx.keyOf(room.id, id))
    const card = room.getCard(id)
    if (!card) continue
    if (st.base === undefined && syncState !== '更新待ち') st.base = twoWayOf(card)
    if (st.archivedSeen === undefined) st.archivedSeen = card.archived
  }
}

/** 受付の明細の行を、あとで送るときのために用意する(読み戻しで足りていないとき)。base は無いときだけ入れる */
export async function ensureIntake(ctx: SyncContext, room: Room, shapeId: string, gembaseId: string): Promise<'ok' | 'retry' | 'gone'> {
  let intakes: Map<string, GembaseRecord>
  try {
    intakes = await fetchIntakes(ctx, [gembaseId], cardScope(room.id))
  } catch (e) {
    logPullFailure(ctx, e, cardScope(room.id))
    return 'retry'
  }
  const intake = intakes.get(gembaseId)
  if (!intake) return 'gone'
  const st = ctx.state(ctx.keyOf(room.id, shapeId))
  st.rows = itemRowsOf(intake)
  const card = room.getCard(shapeId)
  if (card && st.base === undefined) st.base = twoWayOf({ ...card, ...intakeToCardPatch(intake, []) })
  return 'ok'
}
