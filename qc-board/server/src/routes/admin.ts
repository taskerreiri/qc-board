import express, { Router, type Request, type Response } from 'express'
import type { Auth } from '../auth'
import type { RoomManager } from '../rooms'
import { AUTO_ARCHIVE_DAYS } from '../config'
import { badBody } from './body'

/** 保守(管理者向け): バックアップ・自動アーカイブ */
export function adminRoutes(auth: Auth, rooms: RoomManager, runBackup: () => Promise<string | null>): Router {
  const r = Router()
  r.post('/api/admin/backup', auth.require('admin'), async (_req, res) => {
    try {
      const dest = await runBackup()
      if (!dest) {
        res.status(400).json({ error: 'QC_BACKUP_DIR が未設定です' })
        return
      }
      res.json({ dest })
    } catch (err) {
      // fs の例外の文には絶対パスが入る。画面には固定の文、ログには種類の名前だけ
      console.error('[backup] failed', err instanceof Error ? err.name : typeof err)
      res.status(500).json({ error: 'バックアップに失敗しました' })
    }
  })
  r.post('/api/admin/archive', auth.require('admin'), express.json(), badBody, async (req: Request, res: Response) => {
    // 数でない値(空の文字列・false など)を Number() に通すと 0 になり、完了済みを全部すぐアーカイブしてしまう
    const days: unknown = req.body?.days ?? AUTO_ARCHIVE_DAYS
    if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) {
      res.status(400).json({ error: 'days が不正です' })
      return
    }
    res.json({ archived: await rooms.autoArchiveAll(days) })
  })

  return r
}
