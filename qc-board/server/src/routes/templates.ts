import express, { Router, type Request, type Response } from 'express'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { UserTemplate } from '../../../shared/shapes'
import type { Auth } from '../auth'
import { atomicWrite } from '../atomic-write'
import { DATA_DIR } from '../config'
import { badBody } from './body'

const TEMPLATES_FILE = join(DATA_DIR, 'templates.json')
/**
 * 雛形の一覧。ファイルが無いのは「まだ 1 つも無い」(空)。あるのに読めない・壊れている物は空とみなさず投げる
 * (空の一覧に足して書くと、壊れた物に残っていた全雛形を上書きして失う)。投げた文は errorHandler が固定の文にする
 */
async function readTemplates(file: string): Promise<UserTemplate[]> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const parsed: unknown = JSON.parse(text)
  if (!Array.isArray(parsed)) throw new Error('templates.json is not an array')
  return parsed as UserTemplate[]
}

/** 同じファイルへの「読んで・足して・書く」を 1 件ずつにする(同時の登録・削除が、互いの結果を上書きしない) */
const queues = new Map<string, Promise<unknown>>()
function serialized<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(file) ?? Promise.resolve()).catch(() => undefined).then(fn)
  queues.set(file, run)
  const clear = (): void => {
    if (queues.get(file) === run) queues.delete(file)
  }
  run.then(clear, clear)
  return run
}

/** 自作の雛形(全ボード共通、data/templates.json) */
export function templateRoutes(auth: Auth, file: string = TEMPLATES_FILE): Router {
  const r = Router()
  // 雛形は部屋の図形の写し。部屋と同じく、依頼者には断る(論点 B2)。管理者だけ
  r.get('/api/templates', auth.require('admin'), async (_req, res) => {
    res.json(await readTemplates(file))
  })
  r.post('/api/templates', auth.require('admin'), express.json({ limit: '2mb' }), badBody, async (req: Request, res: Response) => {
    const name = String(req.body?.name ?? '').trim().slice(0, 60)
    const shapes = Array.isArray(req.body?.shapes) ? (req.body.shapes as UserTemplate['shapes']) : []
    if (!name || shapes.length === 0 || shapes.length > 500) {
      res.status(400).json({ error: '名前と図形(1〜500)が必要です' })
      return
    }
    const t: UserTemplate = { id: `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, name, by: req.user!.name, ts: Date.now(), shapes }
    await serialized(file, async () => {
      const list = await readTemplates(file)
      list.push(t)
      await atomicWrite(file, JSON.stringify(list))
    })
    res.status(201).json({ id: t.id, name: t.name, by: t.by, ts: t.ts, count: shapes.length })
  })
  r.delete('/api/templates/:id', auth.require('admin'), async (req, res) => {
    const outcome = await serialized(file, async () => {
      const list = await readTemplates(file)
      const t = list.find((x) => x.id === req.params['id'])
      if (!t) return 404 as const
      if (t.by !== req.user!.name && req.user!.role !== 'admin') return 403 as const
      await atomicWrite(file, JSON.stringify(list.filter((x) => x.id !== t.id)))
      return 200 as const
    })
    if (outcome === 404) res.status(404).json({ error: 'not found' })
    else if (outcome === 403) res.status(403).json({ error: '作成者か管理者だけが削除できます' })
    else res.json({ ok: true })
  })

  return r
}
