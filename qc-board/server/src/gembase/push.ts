/**
 * カードの変更を gembase へ送る。
 *
 * 受付に紐付いたカードの両方向の欄をクライアントが直すと、すぐ syncState = 更新待ち にして(読み戻しに上書きされない)、
 * 2 秒まとめてから、変わった欄だけを、変えた人のセッションの bearer で送る。比べる元(base)は gembase にあるはずの値
 * (最後に読んだ・送った値)で、サーバーの書込のあとはカードと同じにするので、読み戻しの書込が送信を呼ぶことはない。
 * 欄の変更はボード用トークンでは送らない(トークンは lock を通り抜ける)。
 * セッションが無ければ(null)変更を捨てて gembase の値に戻す。セッションはあるが今は資格が取れない(unavailable)なら、
 * 更新待ちのまま定期の巡回で送り直す。
 * 仕分け済みの受付(最後に読んだ sortedAt が空でない)のカードの直しは送らず、gembase の値に戻す(朝の画面で直す)。
 */
import type { Room } from '../rooms'
import type { RequestCardShape } from '../../../shared/shapes'
import type { SessionUser } from '../auth'
import { GembaseError } from './client'
import { changedFields, intakeUpdateFor, isItemField, twoWayOf, validateCard, type TwoWay } from './mapping'
import { noteArchived } from './board-url'
import { ensureIntake, refreshCard } from './pull'
import {
  DEBOUNCE_MS,
  MAX_ERROR_TEXT,
  MSG_CONFLICT,
  MSG_MULTI_ROW,
  MSG_NOT_FOUND,
  MSG_SORTED,
  MSG_UNSENT,
  MSG_WAITING,
  describeErrors,
  errName,
  msgRefused,
  sigOf,
  type SyncContext
} from './sync-context'

/** 変更の送信を 2 秒後に仕切り直す(続けて直した分は 1 回にまとまる) */
export function armDebounce(ctx: SyncContext, room: Room, shapeId: string): void {
  if (!ctx.running) return
  const st = ctx.state(ctx.keyOf(room.id, shapeId))
  st.cancelDebounce?.()
  st.cancelDebounce = ctx.deps.setTimer(() => {
    st.cancelDebounce = undefined
    return pushCard(ctx, room, shapeId, false)
  }, DEBOUNCE_MS)
}

/**
 * クライアントがカードを直した。両方向の欄が gembase の値と違えば 更新待ち にして送りを仕切り直し、
 * archived の変化は board_url の書き直しに回す
 */
export function noteClientEdit(ctx: SyncContext, room: Room, shapeId: string, user: SessionUser): void {
  const card = room.getCard(shapeId)
  if (!card) return
  const key = ctx.keyOf(room.id, shapeId)
  const st = ctx.state(key)
  const sig = sigOf(twoWayOf(card))
  if (card.gembaseId === '') {
    // 受付がまだ無い。作成が飛んでいる間の編集なら、直した人を覚える(作成が返ったあとに、その人のセッションで送る)
    if (st.creating && st.editSig !== sig) {
      st.editSig = sig
      st.editorSid = user.sid
    }
    return
  }

  noteArchived(ctx, key, card.archived)

  const b = st.base
  const dirty = b === undefined || changedFields(twoWayOf(card), b).length > 0
  if (!dirty) {
    // 元の値に戻した(送るものが無い)。待ちを畳む
    if (card.syncState === '更新待ち' || st.refusedSig !== undefined) {
      ctx.resetEdit(key)
      ctx.mark(room, shapeId, '', '')
    } else {
      st.editSig = undefined
    }
    return
  }
  if (card.syncState === 'エラー' && st.refusedSig === sig) return // この中身は断られ済み
  const changedNow = st.editSig !== sig
  if (changedNow) {
    st.editSig = sig
    st.editorSid = user.sid
    st.refusedSig = undefined
  }
  const wasPending = card.syncState === '更新待ち'
  // 待ちの文(届かないので待っています)は、まだ待っている間は直しても消さない
  if (!wasPending || (card.syncError !== '' && card.syncError !== MSG_WAITING)) ctx.mark(room, shapeId, '更新待ち', '')
  // 動かした・大きさを変えたなどボードだけの変更は、待ちを仕切り直さない(送る人も変えない)
  if (changedNow || !wasPending) armDebounce(ctx, room, shapeId)
}

export function pushCard(ctx: SyncContext, room: Room, shapeId: string, force: boolean): Promise<void> {
  if (!ctx.running) return Promise.resolve()
  const key = ctx.keyOf(room.id, shapeId)
  const st = ctx.state(key)
  if (st.pushQueued) {
    // まだ始まっていない送信がある。それが始まるときに最新のカードを見るので合流する
    if (force) st.pushQueued.force = true
    return st.queue ?? Promise.resolve()
  }
  st.pushQueued = { force }
  return ctx.enqueue(key, async () => {
    const mine = st.pushQueued
    st.pushQueued = undefined
    await doPush(ctx, room, shapeId, key, mine?.force ?? force)
  })
}

/** 送れずに待っている(資格・gembase に届かない)。直しは捨てず、画面に待っていることを出す。送れたら送信の成功が文を消す */
function markWaiting(ctx: SyncContext, room: Room, shapeId: string): void {
  if (room.getCard(shapeId)?.syncState === '更新待ち') ctx.mark(room, shapeId, '更新待ち', MSG_WAITING)
}

const linkedAndPending = (c: RequestCardShape | null): c is RequestCardShape => c !== null && c.gembaseId !== '' && c.syncState === '更新待ち'

async function doPush(ctx: SyncContext, room: Room, shapeId: string, key: string, force: boolean): Promise<void> {
  if (!ctx.running) return
  const st = ctx.state(key)
  let card = room.getCard(shapeId)
  if (!linkedAndPending(card)) return
  const waitAgain = (): void => {
    st.pushWait = ctx.deps.now() + ctx.retryMs
    markWaiting(ctx, room, shapeId)
  }
  // 仕分け済みの受付は、ボードからは直さない(依頼に分かれたあとなので、受付だけ変えると依頼と食い違う)。直しは送らず戻す
  if (card.sortedAt !== '') {
    if (!(await revert(ctx, room, shapeId, MSG_SORTED))) waitAgain()
    return
  }
  if (!force && (st.pushWait ?? 0) > ctx.deps.now()) return

  // 送る人: 変えた人のセッション。無ければ送らず、gembase の値に戻す(ボード用トークンで欄は送らない)。
  // セッションはあるが今は資格が取れないだけなら、直しは捨てず 更新待ち のまま待つ
  const sid = st.editorSid ?? room.writerSid(shapeId) ?? ''
  const who = sid ? await ctx.bearerOf(sid) : null
  if (!ctx.running) return
  if (who === 'unavailable') {
    waitAgain()
    return
  }
  if (who === null) {
    if (!(await revert(ctx, room, shapeId, MSG_UNSENT))) waitAgain()
    return
  }

  if (st.base === undefined || st.rows === undefined) {
    const got = await ensureIntake(ctx, room, shapeId, card.gembaseId)
    if (!ctx.running) return
    if (got === 'retry') {
      waitAgain()
      return
    }
    if (got === 'gone') {
      ctx.resetEdit(key)
      ctx.mark(room, shapeId, 'エラー', MSG_NOT_FOUND)
      return
    }
  }

  // ここから送るまで await を挟まない(読んだカードと送る中身を食い違わせない)
  card = room.getCard(shapeId)
  const b = st.base
  if (!linkedAndPending(card) || !b) return
  const now = twoWayOf(card)
  const changed = changedFields(now, b)
  if (changed.length === 0) {
    ctx.resetEdit(key)
    ctx.mark(room, shapeId, '', '')
    return
  }
  // 今回の変更で新しく生じた不備だけで止める(受付が元から持つ不備のせいで、ほかの欄の変更まで止めない)
  const before = new Set(validateCard({ ...card, ...(b as Partial<RequestCardShape>) }))
  const fresh = validateCard(card).filter((p) => !before.has(p))
  if (fresh.length > 0) {
    ctx.mark(room, shapeId, '更新待ち', fresh.join('、').slice(0, MAX_ERROR_TEXT))
    return
  }
  const plan = intakeUpdateFor(card, changed, st.rows ?? [])
  const sentFields = changed.filter((f) => !(plan.itemsBlocked && isItemField(f)))
  if (plan.itemsBlocked) {
    // 明細が 2 行以上の受付はボードでは直せない。明細の欄は gembase の値に戻す
    const back: Partial<RequestCardShape> = {}
    for (const f of changed) if (isItemField(f)) Object.assign(back, { [f]: b[f] })
    room.setServerFields(shapeId, back)
    if (sentFields.length === 0) {
      ctx.resetEdit(key)
      ctx.mark(room, shapeId, '', MSG_MULTI_ROW)
      return
    }
  }

  let revision: string
  try {
    const res = await ctx.deps.gembase.update('intake', card.gembaseId, plan.record, card.gembaseRevision || null, who)
    revision = res.revision
  } catch (e) {
    await updateFailed(ctx, room, shapeId, key, e, sigOf(now))
    return
  }
  // 送れた。送った欄を比べる元に入れ、送っている間に直された分が残っていれば 更新待ち のまま次の送りに回す
  const sentBase: TwoWay = { ...b }
  for (const f of sentFields) sentBase[f] = now[f]
  st.base = sentBase
  st.pushWait = undefined
  st.refusedSig = undefined
  const after = room.getCard(shapeId)
  const dirtyAfter = after !== null && changedFields(twoWayOf(after), sentBase).length > 0
  room.setServerFields(shapeId, {
    gembaseRevision: revision,
    syncState: dirtyAfter ? '更新待ち' : '',
    syncError: dirtyAfter || !plan.itemsBlocked ? '' : MSG_MULTI_ROW
  })
  if (dirtyAfter) armDebounce(ctx, room, shapeId)
  else ctx.resetEdit(key)
}

async function updateFailed(ctx: SyncContext, room: Room, shapeId: string, key: string, e: unknown, sentSig: string): Promise<void> {
  const st = ctx.state(key)
  const waitAgain = (): void => {
    st.pushWait = ctx.deps.now() + ctx.retryMs
    markWaiting(ctx, room, shapeId)
  }
  if (!(e instanceof GembaseError)) {
    console.error(`[sync] 変更の送信で想定外の失敗(${errName(e)})`)
    waitAgain()
    return
  }
  if (e.kind === 'unavailable') {
    waitAgain() // 更新待ち のまま。定期で送り直す
    return
  }
  if (e.kind === 'invalid') {
    const cur = room.getCard(shapeId)
    if (cur && sigOf(twoWayOf(cur)) !== sentSig) {
      armDebounce(ctx, room, shapeId) // 送っている間にまた直された。直した中身で送り直す
      return
    }
    st.refusedSig = sentSig
    st.cancelDebounce?.()
    st.cancelDebounce = undefined
    ctx.mark(room, shapeId, 'エラー', describeErrors(e.errors, e.message))
    return
  }
  if (e.kind === 'conflict') {
    // ほかで変わった。読み直して上書きする(読めなければ 更新待ち のまま、定期で送り直す)
    if (!(await refreshCard(ctx, room, shapeId, MSG_CONFLICT))) waitAgain()
    return
  }
  // rejected。401 = その人のセッションが無くなった(送れなかった変更を元に戻す)、ほかは gembase の断り
  if (!(await revert(ctx, room, shapeId, e.status === 401 ? MSG_UNSENT : msgRefused(e.message)))) waitAgain()
}

/** 送れなかった変更を捨てて gembase の値に戻し、文を付ける。読めなければ、比べる元の値に戻す。どちらもできなければ false(直しは残す) */
async function revert(ctx: SyncContext, room: Room, shapeId: string, message: string): Promise<boolean> {
  if (await refreshCard(ctx, room, shapeId, message)) return true
  const key = ctx.keyOf(room.id, shapeId)
  const b = ctx.peek(key)?.base
  if (!b) return false
  room.setServerFields(shapeId, { ...(b as Partial<RequestCardShape>), syncState: '', syncError: message })
  ctx.resetEdit(key)
  return true
}

/** 送れていない変更(2 秒の待ちが無い 更新待ち)を、定期の巡回で送り直す */
export async function retryUpdates(ctx: SyncContext, room: Room): Promise<void> {
  for (const c of room.linkedCards()) {
    if (c.syncState !== '更新待ち') continue
    if (ctx.peek(ctx.keyOf(room.id, c.id))?.cancelDebounce) continue
    await pushCard(ctx, room, c.id, true)
  }
}
