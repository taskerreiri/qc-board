import express, { Router } from 'express'
import { existsSync } from 'node:fs'
import { open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Auth } from '../auth'
import { SAFE_ID, UPLOAD_DIR } from '../config'
import { ALLOWED_IMAGE_TYPES, detectImageMime } from '../filetype'
import { UPLOAD_CSP } from '../security'

/**
 * 画像などのアップロード(ログイン必須)。
 *
 * 受け入れも配信も「ファイルの中身」だけで種類を決める。名前の拡張子と申告された
 * Content-Type は送る側が自由に決められるので信用しない(とくに SVG はスクリプトを
 * 内包できるため、image/svg+xml として配信すると同一オリジンで実行されてしまう)。
 */
export function uploadRoutes(auth: Auth): Router {
  const r = Router()
  r.put(
    '/api/uploads/:id',
    auth.require('member'),
    express.raw({ type: '*/*', limit: '50mb' }),
    async (req, res) => {
      const id = String(req.params['id'])
      if (!SAFE_ID.test(id)) {
        res.status(400).json({ error: 'invalid id' })
        return
      }
      const body = req.body as Buffer
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(400).json({ error: 'ファイルが空です' })
        return
      }
      const mime = detectImageMime(body)
      if (!mime) {
        res.status(415).json({ error: `この形式は受け付けません(${ALLOWED_IMAGE_TYPES} のみ)` })
        return
      }
      await writeFile(join(UPLOAD_DIR, id), body)
      res.json({ ok: true, type: mime })
    }
  )

  r.get('/api/uploads/:id', auth.require('viewer'), async (req, res) => {
    const id = String(req.params['id'])
    if (!SAFE_ID.test(id)) {
      res.status(400).end()
      return
    }
    const file = join(UPLOAD_DIR, id)
    if (!existsSync(file)) {
      res.status(404).end()
      return
    }
    // 配信時も中身で型を決める。過去に検証なしで保存されたファイルもここで無害化される
    let mime: string | null = null
    try {
      const fh = await open(file, 'r')
      try {
        const head = Buffer.alloc(16)
        const { bytesRead } = await fh.read(head, 0, 16, 0)
        mime = detectImageMime(head.subarray(0, bytesRead))
      } finally {
        await fh.close()
      }
    } catch {
      res.status(500).end()
      return
    }
    if (!mime) {
      // 画像として判定できないものは配信しない(拡張子由来の Content-Type を絶対に付けない)
      res.status(415).end()
      return
    }
    res.setHeader('Content-Type', mime)
    res.setHeader('Content-Security-Policy', UPLOAD_CSP)
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable')
    // sendFile が拡張子から Content-Type を上書きしないよう、明示した型を渡す
    res.sendFile(file, { headers: { 'Content-Type': mime } })
  })
  return r
}
