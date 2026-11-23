import express, { Router, type Request, type Response } from 'express'
import type { Auth } from '../auth'
import type { RoomManager } from '../rooms'
import { badBody } from './body'

/** 版(スナップショット)の一覧・保存・復元・削除 */
export function versionRoutes(auth: Auth, rooms: RoomManager): Router {
  const r = Router()
  // 部屋の中身に触れる道は、依頼者には断る(論点 B2)。管理者だけ
  r.get('/api/rooms/:id/versions', auth.require('admin'), async (req, res) => {
    const room = await rooms.get(String(req.params['id']))
    if (!room) {
      res.status(404).json({ error: 'not found' })
      return
    }
    res.json(await room.listVersions())
  })
  r.post('/api/rooms/:id/versions', auth.require('admin'), express.json(), badBody, async (req: Request, res: Response) => {
    const room = await rooms.get(String(req.params['id']))
    if (!room) {
      res.status(404).json({ error: 'not found' })
      return
    }
    const info = await room.saveVersion(String(req.body?.name ?? '').slice(0, 60), req.user!.name)
    console.log(`[version] saved ${info.id} on ${req.params['id']} by ${req.user!.name}`)
    res.status(201).json(info)
  })
  r.post('/api/rooms/:id/versions/:vid/restore', auth.require('admin'), async (req, res) => {
    const room = await rooms.get(String(req.params['id']))
    if (!room) {
      res.status(404).json({ error: 'not found' })
      return
    }
    // 復元する版が在るかを先に見る(無い id の復元で、自動保存を足したり、古い版を消したりしない)
    const vid = String(req.params['vid'])
    if (!room.hasVersion(vid)) {
      res.status(404).json({ error: 'version not found' })
      return
    }
    // 復元前の状態も自動で残す(取り消し用)
    await room.saveVersion('復元前の自動保存', req.user!.name, { keepId: vid, auto: true })
    const ok = await room.restoreVersion(vid, req.user!.name)
    if (!ok) {
      res.status(404).json({ error: 'version not found' })
      return
    }
    console.log(`[version] restored ${req.params['vid']} on ${req.params['id']} by ${req.user!.name}`)
    res.json({ ok: true })
  })
  r.delete('/api/rooms/:id/versions/:vid', auth.require('admin'), async (req, res) => {
    const room = await rooms.get(String(req.params['id']))
    if (!room) {
      res.status(404).json({ error: 'not found' })
      return
    }
    res.json({ ok: await room.deleteVersion(String(req.params['vid'])) })
  })

  return r
}
