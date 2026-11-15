/**
 * ボードから外した/戻した受付の board_url。外す(archived が false → true)と空に、戻すと書き直す。
 * 書くのはボード用トークンだけ(利用者の権限では書けない欄)。失敗は残して、定期の巡回で送り直す。
 * 変化を見つけるのは、クライアントの更新(noteArchived)。サーバー起点の archived の変化(自動アーカイブ・版の復元)は
 * 見たことにするだけで書かない(noteServerWrites)ので、あとの関係ない直しが board_url を書くことはない。
 */
import type { Room } from '../rooms'
import { GembaseError } from './client'
import { boardUrl, boardUrlUpdate } from './mapping'
import { errName, type SyncContext } from './sync-context'

/** クライアントが触った依頼カードの archived を見る。変わっていれば board_url の書き直しを待たせる */
export function noteArchived(ctx: SyncContext, key: string, archived: boolean): void {
  const st = ctx.state(key)
  const was = st.archivedSeen ?? false
  st.archivedSeen = archived
  if (archived !== was) st.urlPending = true
}

/** サーバー起点で変わった依頼カード(自動アーカイブ・版の復元・サーバーの書込・load)の archived を、見たことにする */
export function noteServerWrites(ctx: SyncContext, room: Room, shapeIds: string[]): void {
  for (const id of shapeIds) {
    const card = room.getCard(id)
    if (card && card.gembaseId !== '') ctx.state(ctx.keyOf(room.id, id)).archivedSeen = card.archived
  }
}

/** ボードから外したら board_url を空に、戻したら書き直す。ボード用トークンで書く(失敗は残して定期で送り直す) */
async function writeBoardUrl(ctx: SyncContext, room: Room, shapeId: string, key: string): Promise<void> {
  const st = ctx.state(key)
  const card = room.getCard(shapeId)
  if (!card || card.gembaseId === '') {
    st.urlPending = false
    return
  }
  const archived = card.archived
  const want = archived ? '' : boardUrl(ctx.deps.config.publicUrl, room.id, shapeId)
  try {
    const res = await ctx.deps.gembase.update('intake', card.gembaseId, boardUrlUpdate(want), card.gembaseRevision || null, ctx.intakeCred())
    room.setServerFields(shapeId, { gembaseRevision: res.revision })
    st.urlWait = undefined
    st.urlFailLogged = false
    ctx.clearLog('url-token')
    if (room.getCard(shapeId)?.archived === archived) st.urlPending = false // 書いている間にまた変えられたら残す
  } catch (e) {
    st.urlWait = ctx.deps.now() + ctx.retryMs
    if (e instanceof GembaseError && (e.status === 401 || e.status === 403)) {
      ctx.logOnce('url-token', `[sync] ボード用トークンで board_url を書けません(HTTP ${e.status})。.env の QC_GEMBASE_INTAKE_TOKEN を確かめてください`)
    } else if (e instanceof GembaseError && (e.status === 404 || e.status === 409)) {
      // 受付が無い(404)・版が合わない(409)は、待っても直らないことがある。カードごとに 1 回だけ知らせる
      if (!st.urlFailLogged) {
        st.urlFailLogged = true
        console.error(`[sync] board_url を書けません(HTTP ${e.status})。gembase の受付 ${card.gembaseId} を確かめてください。定期でやり直します`)
      }
    } else if (!(e instanceof GembaseError)) {
      console.error(`[sync] board_url の書込で想定外の失敗(${errName(e)})`)
    }
  }
}

/** 待っている board_url の書込を行う。force(定期)は待ちを無視する */
export async function reconcileUrls(ctx: SyncContext, room: Room, force: boolean): Promise<void> {
  for (const key of ctx.keysOf(room)) {
    const st = ctx.peek(key)
    if (!st?.urlPending) continue
    if (!force && (st.urlWait ?? 0) > ctx.deps.now()) continue
    await ctx.enqueue(key, () => writeBoardUrl(ctx, room, ctx.shapeIdOf(room, key), key))
  }
}
