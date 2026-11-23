import express, { Router, type Request, type Response } from 'express'
import type { Auth } from '../auth'
import { GembaseError, type GembaseClient } from '../gembase/client'
import { displayState, intakeIdOf, intakeRevisionOf, intakeStateOf, intakeStateUpdate, intakesByIdQuery, sortedAtOf } from '../gembase/mapping'
import { closedAtPatch } from '../gembase/pull'
import type { BoardSync } from '../gembase/sync'
import { MSG_NOT_FOUND, describeErrors, errName, msgRefused } from '../gembase/sync-context'
import type { RoomManager } from '../rooms'
import { INTAKE_ACTIONS, type IntakeAction } from '../../../shared/vocab'
import { badBody } from './body'
import { cardView } from './card-view'

/**
 * ボードから動かせる受付の操作(確定・差戻し・取消)。admin だけ。
 * gembase の今の受付を、操作した人のトークンで読み直し(カードの覚えは信じない)、仕分け済みでなく、状態の表で動かせるときだけ、
 * 朝の画面(inspection-dx の src/morning/actions.mjs)と同じ欄を、その人のトークンと読んだ版で PUT する。成功したら読み戻してカードへ写す。
 * gembase が断ったときは、断られた理由を 4xx で返し、カードは変えない。
 */
export interface IntakeStateDeps {
  gembase: GembaseClient
  sync: Pick<BoardSync, 'pullCard'>
}

export const MSG_AFTER_SORT = '仕分け後は朝の画面で操作してください'
const MSG_NO_INTAKE = 'このカードはまだ gembase に送られていません'
const MSG_REASON = '理由を入れてください'
const MSG_REASON_LONG = '理由は 2000 文字以内にしてください'
/** 差戻し・取消の理由の長さの上限(文字) */
export const MAX_REASON_CHARS = 2000

const isAction = (v: unknown): v is IntakeAction => typeof v === 'string' && Object.hasOwn(INTAKE_ACTIONS, v)

/** gembase が断った・届かなかった。理由は GembaseError の文で、カードには触らない */
function refuse(res: Response, e: unknown): void {
  if (!(e instanceof GembaseError)) {
    console.error(`[intake-state] 想定外の失敗(${errName(e)})`)
    res.status(500).json({ error: '操作に失敗しました' })
    return
  }
  switch (e.kind) {
    case 'conflict':
      res.status(409).json({ error: 'ほかで変わったので、読み直してからやり直してください' })
      return
    case 'invalid':
      res.status(400).json({ error: describeErrors(e.errors, e.message) })
      return
    case 'unavailable':
      res.status(503).json({ error: 'gembase に届きません。しばらくしてからやり直してください' })
      return
    case 'rejected':
      if (e.status === 401) res.status(401).json({ error: 'ログインし直してください' })
      else if (e.status === 404) res.status(404).json({ error: MSG_NOT_FOUND })
      else res.status(403).json({ error: msgRefused(e.message) })
  }
}

export function intakeStateRoutes(auth: Auth, rooms: RoomManager, deps: IntakeStateDeps): Router {
  const r = Router()

  r.post('/api/rooms/:id/cards/:shapeId/intake-state', auth.require('admin'), express.json({ limit: '16kb' }), badBody, async (req: Request, res: Response) => {
    const to: unknown = req.body?.to
    if (!isAction(to)) {
      res.status(400).json({ error: 'to は 確定・差戻し・取消 のどれかにしてください' })
      return
    }
    // 差戻し・取消は理由が要る。確定の理由は使わない
    let reason = ''
    if (to !== '確定') {
      const raw: unknown = req.body?.reason
      reason = typeof raw === 'string' ? raw.trim() : ''
      if (reason === '') {
        res.status(400).json({ error: MSG_REASON })
        return
      }
      if (reason.length > MAX_REASON_CHARS) {
        res.status(400).json({ error: MSG_REASON_LONG })
        return
      }
    }

    const roomId = String(req.params['id'])
    const shapeId = String(req.params['shapeId'])
    const room = await rooms.get(roomId)
    const card = room?.getCard(shapeId)
    if (!room || !card) {
      res.status(404).json({ error: 'not found' })
      return
    }
    if (card.gembaseId === '') {
      res.status(409).json({ error: MSG_NO_INTAKE })
      return
    }
    const user = req.user!
    const cred = await auth.credentialFor(user.sid)
    if (cred === null) {
      res.status(401).json({ error: 'ログインが必要です' })
      return
    }
    if (!('bearer' in cred)) {
      res.status(503).json({ error: 'ログインの確認ができません。しばらくしてからやり直してください' })
      return
    }

    let done: { revision: string }
    let fromState: string
    try {
      // 今の受付を、その人のトークンで読み直す(カードの intakeState・版は古いことがある)
      const found = await deps.gembase.query('intake', intakesByIdQuery([card.gembaseId]), cred)
      const intake = found.find((i) => intakeIdOf(i) === card.gembaseId)
      if (!intake) {
        res.status(404).json({ error: MSG_NOT_FOUND })
        return
      }
      if (sortedAtOf(intake) !== '') {
        res.status(409).json({ error: MSG_AFTER_SORT })
        return
      }
      const from = intakeStateOf(intake)
      if (!(INTAKE_ACTIONS[to] as readonly string[]).includes(from)) {
        res.status(409).json({ error: `${from === '' ? '状態の分からない' : from}の受付は ${to} にできません` })
        return
      }
      done = await deps.gembase.update('intake', card.gembaseId, intakeStateUpdate(to, reason), intakeRevisionOf(intake) || null, cred)
      fromState = from
    } catch (e) {
      refuse(res, e)
      return
    }
    // ここから先は gembase の更新が済んだあと。ここで例外が出ても、更新の失敗(500)とは返さない(受付は変わっている。カードは下の読み戻しが本当の値にする)
    try {
      // 版と、受付の状態の結果を先にカードへ写す(直しの待ちがあるカードは読み戻しが飛ばされるので、版が古いまま次の送信が衝突しないように)。読み戻しが本当の値で上書きする
      const status = displayState(to, [])
      const current = room.getCard(shapeId) ?? card
      room.setServerFields(shapeId, { gembaseRevision: done.revision, intakeState: to, status, ...closedAtPatch(current, status, Date.now()) }, user.name)
      console.log(`[intake-state] ${shapeId} ${fromState} -> ${to} by ${user.name}`)
    } catch (e) {
      console.error(`[intake-state] 受付は更新済み。カードへの写しに失敗しました(${errName(e)})。読み戻しで合わせます`)
    }
    await deps.sync.pullCard(roomId, shapeId)
    const after = room.getCard(shapeId)
    if (!after) {
      res.json({})
      return
    }
    res.json(cardView(after, 'admin'))
  })

  return r
}
