import express, { Router, type Request, type Response } from 'express'
import { canOpenRooms, type Auth } from '../auth'
import type { BoardSync } from '../gembase/sync'
import { validateCard } from '../gembase/mapping'
import type { Room, RoomManager } from '../rooms'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR, REQUESTER_REQUESTS_PER_HOUR, SAFE_ID, UPLOAD_DIR } from '../config'
import { HourlyQuota } from '../quota'
import { defaultsFor, type RequestCardShape } from '../../../shared/shapes'
import { badBody } from './body'
import { cardView } from './card-view'
import { uploadOwnerOf } from './uploads'

/** 番号を待つ時計。試験では、実時間ではなく作り物の時計を進める物に差し替える */
export interface WaitClock {
  now(): number
  sleep(ms: number): Promise<void>
}

export const realWaitClock: WaitClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}

export interface RoomRouteDeps {
  /** 受付の作成の送信を促す(フォームでカードを置いたあと) */
  sync: Pick<BoardSync, 'kick'>
  /** gembase の画面の URL(`{id}` を受付の $id に置き換えて使う)。カードから受付を開くため画面に渡す */
  recordUrl: string
  clock?: WaitClock
  /** 依頼者(管理者でない人)ごとの、1 時間あたりの依頼フォームの件数の上限(③-A51)。無ければ環境変数の既定 */
  requestQuota?: HourlyQuota
  /** 添付の置き場(フォームの添付のファイルが、まだあるかを見る)。無ければ既定の置き場 */
  uploadDir?: string
  /** 添付を上げた人の覚えの置き場(依頼者は、自分が上げた添付だけ紐付けられる)。無ければ既定の置き場 */
  ownerDir?: string
}

export const MSG_ATTACHMENT_NO_OWNER = 'この添付は引き継げません。もう一度添付してください'
export const MSG_ATTACHMENT_LOST = 'ファイルが失われました。もう一度添付してください'
const MSG_REQUEST_QUOTA = '1 時間に出せる依頼の件数の上限を超えました。しばらくしてからやり直してください'

export const MSG_SEND_LINKED = 'このカードは gembase に送ってあります'
export const MSG_SEND_LEGACY = '古い番号のカードは gembase へ送りません'
export const MSG_SEND_ARCHIVED = 'ボードから外したカードは送れません。先にボードに戻してください'
export const MSG_SEND_NOT_HELD = 'このカードは止めていません(送信は自動で進みます)'

/** 添付の幅・高さ(px)。1〜10000 の整数に丸める。数でない物・無い物は既定値 */
function imageSize(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === '') return fallback
  const n = Number(v)
  if (Number.isNaN(n)) return fallback
  return Math.min(10_000, Math.max(1, Math.round(n)))
}

/** 提出ごとの印の形(英数・_・-、8〜64 文字) */
const SUBMISSION_ID = /^[A-Za-z0-9_-]{8,64}$/

/** フォームの応答が、gembase の番号を待つ長さ(ミリ秒) */
export const NUMBER_WAIT_MS = 10_000
const NUMBER_POLL_MS = 200

/**
 * 作ったカードに gembase の番号が付くのを、最大 NUMBER_WAIT_MS 待つ(カードを部屋の中で読み続けるだけで、HTTP は使わない)。
 * 番号が付いた・受付に紐付いた・断られた(エラー)・下書きに回った時点で返す。間に合わなければ no は空、syncState は送信待ち
 */
async function waitForNumber(room: Room, shapeId: string, clock: WaitClock): Promise<{ no: string; syncState: string }> {
  const deadline = clock.now() + NUMBER_WAIT_MS
  for (;;) {
    const card = room.getCard(shapeId)
    if (!card) return { no: '', syncState: '送信待ち' } // 待っている間に消された
    if (card.gembaseId !== '' || card.no !== '' || card.syncState === 'エラー' || card.syncState === '下書き') return { no: card.no, syncState: card.syncState }
    if (clock.now() >= deadline) return { no: '', syncState: card.syncState === '' ? '送信待ち' : card.syncState }
    await clock.sleep(NUMBER_POLL_MS)
  }
}

/** ボード一覧・依頼フォーム・カードの状態・画面に渡す設定 */
export function roomRoutes(auth: Auth, rooms: RoomManager, deps: RoomRouteDeps): Router {
  const r = Router()
  const clock = deps.clock ?? realWaitClock
  const uploadDir = deps.uploadDir ?? UPLOAD_DIR
  const ownerDir = deps.ownerDir ?? join(DATA_DIR, 'upload-owners')
  const requestQuota = deps.requestQuota ?? new HourlyQuota(REQUESTER_REQUESTS_PER_HOUR)

  // 部屋を開くものは、依頼者(requester)には断る(論点 B2。依頼者は /form/:roomId だけ)。部屋の一覧・カードの一覧・履歴・部屋の作成は管理者だけ
  r.get('/api/rooms', auth.require('admin'), async (_req, res) => {
    res.json(await rooms.list())
  })

  r.post('/api/rooms', auth.require('admin'), express.json(), badBody, async (req: Request, res: Response) => {
    const name = String(req.body?.name ?? '').trim()
    if (!name || name.length > 60) {
      res.status(400).json({ error: 'name は 1〜60 文字' })
      return
    }
    res.status(201).json(await rooms.create(name))
  })

  // 画面に渡す設定。トークンなどの秘密は入れない(gembase の画面の URL の型だけ。机の URL の形は shared/links.ts の決めで、画面もそこから読む)
  r.get('/api/board-config', auth.require('viewer'), (_req, res) => {
    res.json({ recordUrl: deps.recordUrl })
  })

  r.get('/api/rooms/:id/requests', auth.require('admin'), async (req, res) => {
    const list = await rooms.listRequests(String(req.params['id']))
    if (!list) {
      res.status(404).json({ error: 'not found' })
      return
    }
    res.json(list)
  })

  // カード 1 枚の同期の状態(フォームの完了画面が、番号が付くのを待つのに読む)。
  // 依頼者には、自分が作ったカード(by が自分)だけ返す。ほかのカード・無いカードは、存在も分からないよう同じ 403 で断る
  r.get('/api/rooms/:id/cards/:shapeId', auth.require('viewer'), async (req, res) => {
    const room = await rooms.get(String(req.params['id']))
    const card = room?.getCard(String(req.params['shapeId']))
    if (!canOpenRooms(req.user!) && (!card || card.by !== req.user!.name)) {
      res.status(403).json({ error: 'この操作の権限がありません' })
      return
    }
    if (!card) {
      res.status(404).json({ error: 'not found' })
      return
    }
    res.json(cardView(card, canOpenRooms(req.user!) ? 'admin' : 'requester'))
  })

  // 依頼フォームからの投入(カード作成はサーバー側。添付画像は先に /api/uploads へ PUT しておく)
  r.post('/api/rooms/:id/requests', auth.require('member'), express.json({ limit: '1mb' }), badBody, async (req: Request, res: Response) => {
    const b = req.body ?? {}
    // どの文字欄も前後の空白を落としてから長さを切る(validateCard・mapping が読むときの trim と同じ。前の空白で上限を食わない)
    const str = (v: unknown, max = 200) => String(v ?? '').trim().slice(0, max)
    const input = {
      title: str(b.title) || '検査依頼',
      project: str(b.project),
      dept: str(b.dept),
      partNo: str(b.partNo),
      inspMethod: str(b.inspMethod, 20),
      weldNo: str(b.weldNo),
      lot: str(b.lot),
      qty: str(b.qty, 20),
      note: str(b.note, 2000),
      dueDate: str(b.dueDate, 20),
      priority: b.priority === '至急' ? ('至急' as const) : ('通常' as const),
      requester: str(b.requester, 40)
    }
    // gembase へ送れるかを先に見る(送れない物はカードにしない。画面に不足を返す)
    const errors = validateCard({ ...defaultsFor('request-card'), ...input, id: '', x: 0, y: 0, z: 0, by: '', updatedAt: 0 } as RequestCardShape)
    if (errors.length > 0) {
      res.status(400).json({ errors })
      return
    }
    const wanted: Array<{ id: string; name?: string; w?: unknown; h?: unknown }> = (Array.isArray(b.images) ? b.images : [])
      .filter((i: { id?: string }) => typeof i?.id === 'string' && SAFE_ID.test(i.id))
      .slice(0, 20)
    // 紐付けてよいのは、依頼者は自分が上げた添付だけ(上げた人の覚えが自分の名前の物)。他人の物は無視する(紐付けない。400 にもしない)。
    // ファイルが在るのに上げた人の覚えが無い物(昔のファイル)は、誰の物か分からないので紐付けず、下で付け直しを促す 400 にする。
    // ファイルが無い id は誰の物でもないので残し、下の失われた添付の検査で画面に返す(掃除されて上げた人の覚えも消えた自分の添付も、付け直しを促せる)。
    // 管理者は持ち主を問わない
    const noOwner: string[] = []
    const mayAttach = canOpenRooms(req.user!)
      ? wanted
      : (
          await Promise.all(
            wanted.map(async (i) => {
              const owner = await uploadOwnerOf(ownerDir, i.id)
              if (owner === req.user!.name) return i
              if (owner !== null) return null
              if (!existsSync(join(uploadDir, i.id))) return i
              noOwner.push(i.id)
              return null
            })
          )
        ).filter((i) => i !== null)
    const images = mayAttach.map((i) => ({
      src: `/api/uploads/${i.id}`,
      name: str(i.name, 120),
      w: imageSize(i.w, 400),
      h: imageSize(i.h, 300)
    }))
    // 提出ごとの印(フォームを開いたとき画面が作る)。応答が切れて再送されても、カードを重ねないために使う。無ければ(古い画面)従来どおり
    if (b.submissionId !== undefined && !(typeof b.submissionId === 'string' && SUBMISSION_ID.test(b.submissionId))) {
      res.status(400).json({ error: 'submissionId の形が正しくありません' })
      return
    }
    const submissionId = typeof b.submissionId === 'string' ? b.submissionId : undefined
    const roomId = String(req.params['id'])
    // 受け付け済みの提出の再送(応答が切れた画面が同じ印で送り直す)は、新しく何も作らず同じカードを返す。
    // 添付の有無・枠の検査より先に見る(受け付けたあとで添付が掃除されても、再送が 400 になってカードがあるのに失敗と見えない)
    const resend = submissionId !== undefined && (await rooms.get(roomId))?.submissionCard(`${req.user!.name}:${submissionId}`) !== undefined
    if (!resend && noOwner.length > 0) {
      res.status(400).json({ error: MSG_ATTACHMENT_NO_OWNER, missing: noOwner })
      return
    }
    // 添付のファイルが失われていたら(上げてから時間が経って掃除された・消えた)、壊れた画像のカードを作らず、画面に失われた id を返す。
    // 画面は入力を残したまま、その添付だけを外して付け直しを促す
    const missing = resend ? [] : images.map((i: { src: string }) => i.src.slice('/api/uploads/'.length)).filter((id: string) => !existsSync(join(uploadDir, id)))
    if (missing.length > 0) {
      res.status(400).json({ error: MSG_ATTACHMENT_LOST, missing })
      return
    }
    // 依頼者の件数の上限。1 回ごとにボードのカードと gembase の受付が 1 件でき、応答は最大 10 秒接続を握るので、出し続けられないようにする
    // (形の誤りで断った分は数えない)。管理者には掛けない
    if (!resend && !canOpenRooms(req.user!)) {
      const reservation = requestQuota.reserve(req.user!.name)
      if (!reservation.ok) {
        res.setHeader('Retry-After', String(reservation.retryAfterSec))
        res.status(429).json({ error: MSG_REQUEST_QUOTA })
        return
      }
    }
    // カードを置くと、置いた人のセッションでの gembase への送信が始まる。下の kick は、その巡回に合流する(二重には送らない)
    const card = await rooms.createRequest(roomId, req.user!, input, images, submissionId)
    const room = card ? await rooms.get(roomId) : null
    if (!card || !room) {
      res.status(404).json({ error: 'not found' })
      return
    }
    console.log(`[request] ${card.id} on ${roomId} by ${req.user!.name}`)
    void deps.sync.kick(roomId)
    const done = await waitForNumber(room, card.id, clock)
    res.status(201).json({ id: card.id, ...done })
  })

  // 「gembase へ送る」: ボードで作って止めていたカードを送る(管理者だけ。依頼者のフォームのカードは止まらないので、依頼者には要らない。
  // 依頼者に開けると、管理者が止めたカードを送れ、カードの有無まで分かる: 論点 B2)。Origin の検査は originGuard が全部の書込に掛ける。
  // サーバーでも中身を確かめ直す。受付に紐付いたカード・古い番号・ボードから外したカード・止めていないカードには使えない
  r.post('/api/rooms/:id/cards/:shapeId/send', auth.require('admin'), async (req: Request, res: Response) => {
    const roomId = String(req.params['id'])
    const shapeId = String(req.params['shapeId'])
    const room = await rooms.get(roomId)
    const card = room?.getCard(shapeId)
    if (!room || !card) {
      res.status(404).json({ error: 'not found' })
      return
    }
    if (card.gembaseId !== '') {
      res.status(409).json({ error: MSG_SEND_LINKED })
      return
    }
    if (card.syncState === '旧番号') {
      res.status(409).json({ error: MSG_SEND_LEGACY })
      return
    }
    if (card.archived) {
      res.status(409).json({ error: MSG_SEND_ARCHIVED })
      return
    }
    if (!card.sendHeld) {
      res.status(409).json({ error: MSG_SEND_NOT_HELD })
      return
    }
    const errors = validateCard(card)
    if (errors.length > 0) {
      res.status(400).json({ errors })
      return
    }
    room.releaseHold(shapeId, req.user!)
    console.log(`[request] ${shapeId} on ${roomId} sent by ${req.user!.name}`)
    void deps.sync.kick(roomId)
    res.json(cardView(room.getCard(shapeId) ?? card, 'admin'))
  })

  r.get('/api/rooms/:id/history', auth.require('admin'), async (req, res) => {
    const shapeId = typeof req.query['shapeId'] === 'string' ? req.query['shapeId'] : undefined
    const list = await rooms.history(String(req.params['id']), shapeId)
    if (!list) {
      res.status(404).json({ error: 'not found' })
      return
    }
    res.json(list)
  })

  return r
}
