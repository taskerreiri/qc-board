/**
 * ボードのカードから gembase の受付(intake)を作る。
 *
 * 受付番号はボードで採番せず、gembase が付けた receipt_no をカードに写す。送り直しても二重にならないよう、
 * clientKey はカード(部屋 id と図形 id)と data/client-key の鍵から決まる値で、サーバーを作り直しても同じ(clientKeyFor)。
 * 送信待ちの印はカードの syncState に残るので、落ちたあとの起動時にも同じ clientKey で送り直せる。
 *
 * 作る人の資格は、カードを最後に直した人のセッション。セッションが無い(ログアウト・期限切れ・起動し直し)ときは、
 * この作成だけボード用トークンで送る(変更の送信はしない)。セッションはあるが今は資格が取れないだけ(unavailable)なら、
 * 送信待ち のまま待って定期の巡回で送り直す。
 * その人の資格を gembase が断った(401・403)ときは、ボード用トークンへ切り替えず、「確認が必要」(エラー + sendHeld)で止める。
 * 送り直すのは、人が「gembase へ送る」を押したときだけ(押した人の資格)。
 *
 * ボードで作ったカード(sendHeld。キャンバス・「+ 依頼」・複製・貼り付け・雛形・取り消し)は、人が「gembase へ送る」を押すまで送らない
 * (下書き のまま、足りない欄か押す案内を出す)。依頼フォームのカードは押さなくても送る。
 */
import type { Room } from '../rooms'
import type { RequestCardShape } from '../../../shared/shapes'
import { GembaseError, type Credential } from './client'
import { boardUrl, cardToIntake, changedFields, clientKeyFor, twoWayOf, validateCard } from './mapping'
import { armDebounce } from './push'
import { MSG_SEND_HELD } from '../rooms'
import { MSG_TOKEN_UNUSABLE, MSG_WAITING, describeErrors, errName, msgCreatorRefused, msgRefused, sigOf, type SyncContext } from './sync-context'

/** 受付を作る対象か。gembaseId が空・ボードに出ている・古い QC- の番号でない(送れたカードは外れるので、巡回は終わる) */
const needsCreate = (card: RequestCardShape): boolean => card.gembaseId === '' && !card.archived && card.syncState !== '旧番号'

interface Who {
  cred: Credential
  isBoard: boolean
}

const boardWho = (ctx: SyncContext): Who => ({ cred: ctx.boardCred(), isBoard: true })

/**
 * 作った人(カードを最後に直したクライアント)のセッションが使えればその人の bearer、セッションが無ければボード用トークン。
 * セッションはあるが今は取れないなら 'unavailable'(別の資格へは切り替えない)
 */
async function creatorCredential(ctx: SyncContext, room: Room, shapeId: string): Promise<Who | 'unavailable'> {
  const sid = ctx.peek(ctx.keyOf(room.id, shapeId))?.editorSid ?? room.writerSid(shapeId)
  if (sid) {
    const c = await ctx.bearerOf(sid)
    if (c === 'unavailable') return c
    if (c !== null) return { cred: c, isBoard: false }
  }
  return boardWho(ctx)
}

function failed(ctx: SyncContext, room: Room, shapeId: string, key: string, body: string, e: unknown, isBoard: boolean): void {
  const st = ctx.state(key)
  if (!(e instanceof GembaseError)) {
    // 想定外(通信の失敗は GembaseError になる)。送信待ちのまま次の定期で送り直す。文は載せない(値が入りうる)
    console.error(`[sync] 受付の作成で想定外の失敗(${errName(e)})`)
    st.createWait = ctx.deps.now() + ctx.retryMs
    return
  }
  if (e.kind === 'unavailable') {
    st.createWait = ctx.deps.now() + ctx.retryMs
    return
  }
  if (e.kind === 'invalid') {
    ctx.mark(room, shapeId, 'エラー', describeErrors(e.errors, e.message))
    st.createRefused = body
    return
  }
  // rejected(権限・ロック・見つからない)・conflict(作成では来ないはずだが、同じ扱い)
  if (e.status === 401 || e.status === 403) {
    if (isBoard) {
      ctx.mark(room, shapeId, 'エラー', MSG_TOKEN_UNUSABLE)
      st.createWait = ctx.deps.now() + ctx.retryMs
      ctx.logOnce('create-token', `[sync] ボード用トークンが使えません(HTTP ${e.status})。.env の QC_GEMBASE_INTAKE_TOKEN を確かめてください`)
      return
    }
    // 作った人の資格を gembase が断った。別の資格(ボード用トークン)へは切り替えず、送り直しもせずに止める。
    // 止めの印(sendHeld)はカードに残るので、起動し直しても送らない。「gembase へ送る」を押した人の資格で送り直す
    room.setServerFields(shapeId, { sendHeld: true, syncState: 'エラー', syncError: msgCreatorRefused(e.status) })
    return
  }
  ctx.mark(room, shapeId, 'エラー', msgRefused(e.message))
  st.createRefused = body
}

/** 1 枚のカードを gembase へ送る。送れる状態でなければ印だけ付ける */
async function processCard(ctx: SyncContext, room: Room, shapeId: string, force: boolean): Promise<void> {
  const key = ctx.keyOf(room.id, shapeId)
  const st = ctx.state(key)
  if (st.creating) return
  const card = room.getCard(shapeId)
  if (!card || !needsCreate(card)) {
    ctx.resetCreate(key)
    return
  }
  // 作った人の資格を断られて止めたカードは、「gembase へ送る」を押すまで、直されても「確認が必要」の印を変えない
  if (card.sendHeld && card.syncState === 'エラー') {
    ctx.resetCreate(key)
    return
  }
  const problems = validateCard(card)
  if (problems.length > 0 || card.sendHeld) {
    ctx.resetCreate(key)
    ctx.mark(room, shapeId, '下書き', problems.length > 0 ? problems.join('、') : MSG_SEND_HELD)
    return
  }
  const body = cardToIntake(card, { boardUrl: boardUrl(ctx.deps.config.publicUrl, room.id, shapeId) })
  const text = JSON.stringify(body.record)
  if (st.createRefused === text) return
  st.createRefused = undefined
  if (!force && (st.createWait ?? 0) > ctx.deps.now()) return

  st.creating = true
  // 送っている間に直されたかを、返ったあとの比べる元にする(直した人は noteClientEdit が editorSid に残す)
  const sent = twoWayOf(card)
  st.editSig = sigOf(sent)
  st.editorSid = undefined
  let linked = false
  try {
    // ボード用トークンの失敗で エラー のまま・資格を待っている 送信待ち のまま再送するときは、印を書き直さない(状態が行き来して履歴が増える)
    const keepMark = (card.syncState === 'エラー' && card.syncError === MSG_TOKEN_UNUSABLE) || (card.syncState === '送信待ち' && card.syncError === MSG_WAITING)
    if (!keepMark) ctx.mark(room, shapeId, '送信待ち', '')
    const clientKey = clientKeyFor(ctx.deps.clientKey, room.id, shapeId)
    const who = await creatorCredential(ctx, room, shapeId)
    if (who === 'unavailable') {
      st.createWait = ctx.deps.now() + ctx.retryMs
      ctx.mark(room, shapeId, '送信待ち', MSG_WAITING)
      return
    }
    try {
      const res = await ctx.deps.gembase.create('intake', body.record, clientKey, who.cred)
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
      st.base = sent
      st.rows = undefined
      st.archivedSeen = current?.archived === true
      room.setServerFields(shapeId, patch)
      linked = true
      // 作成が飛んでいる間にボードから外された。作った受付の board_url は、外れたものとして空にする
      if (current?.archived) st.urlPending = true
      if (dirty) armDebounce(ctx, room, shapeId)
      ctx.resetCreate(key)
      ctx.clearLog('create-token')
    } catch (e) {
      failed(ctx, room, shapeId, key, text, e, who.isBoard)
    }
  } finally {
    st.creating = false
    // 作れなかった(受付がまだ無い)なら、直した人の覚えは次の送信で取り直す
    if (!linked) {
      st.editSig = undefined
      st.editorSid = undefined
    }
  }
}

/** 部屋の、受付がまだ無いカードを順に作る */
export async function sweepCreates(ctx: SyncContext, room: Room, force: boolean): Promise<void> {
  for (const id of room.unlinkedCardIds()) {
    if (!ctx.running) return
    try {
      await processCard(ctx, room, id, force)
    } catch (e) {
      console.error(`[sync] カードの処理に失敗(${errName(e)})`)
    }
  }
}
