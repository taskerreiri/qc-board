import express, { Router } from 'express'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canOpenRooms, type Auth } from '../auth'
import { DATA_DIR, SAFE_ID, UPLOAD_DIR } from '../config'
import { ALLOWED_IMAGE_TYPES, detectImageMime } from '../filetype'
import { UPLOAD_CSP } from '../security'

/**
 * 画像などのアップロード(ログイン必須)。
 *
 * 誰が上げたかを、ファイルと別の置き場(upload-owners/<id>、中身は利用者名)に覚える(論点 B2)。
 * 管理者は今までどおり全部を読み書きできる。依頼者は、自分が上げたファイルだけ読め、自分が上げた id にだけ書ける
 * (ほかの人の id・上げた人の分からない昔のファイルは、読むのも上書きも 403。あるかないかも出さない)。
 *
 * 受け入れも配信も「ファイルの中身」だけで種類を決める。名前の拡張子と申告された
 * Content-Type は送る側が自由に決められるので信用しない(とくに SVG はスクリプトを
 * 内包できるため、image/svg+xml として配信すると同一オリジンで実行されてしまう)。
 */
export interface UploadDirs {
  uploadDir: string
  ownerDir: string
}

export function uploadRoutes(auth: Auth, dirs: UploadDirs = { uploadDir: UPLOAD_DIR, ownerDir: join(DATA_DIR, 'upload-owners') }): Router {
  const r = Router()
  const { uploadDir, ownerDir } = dirs
  /** id の上げた人。覚えが無ければ null */
  const ownerOf = async (id: string): Promise<string | null> => {
    try {
      return (await readFile(join(ownerDir, id), 'utf8')).trim() || null
    } catch {
      return null
    }
  }
  const FORBIDDEN = { error: 'この操作の権限がありません' }
  r.put(
    '/api/uploads/:id',
    auth.require('member'),
    express.raw({ type: '*/*', limit: '50mb' }),
    async (req, res) => {
      const id = String(req.params['id'])
      if (!SAFE_ID.test(id) || id === '.' || id === '..') {
        res.status(400).json({ error: 'invalid id' })
        return
      }
      const user = req.user!
      const admin = canOpenRooms(user)
      // 依頼者は、自分が上げた id か、まだ誰も使っていない id にだけ書ける(ほかの人の添付を上書きしない)
      let owner = await ownerOf(id)
      if (!admin && owner !== null && owner !== user.name) {
        res.status(403).json(FORBIDDEN)
        return
      }
      if (!admin && owner === null && existsSync(join(uploadDir, id))) {
        res.status(403).json(FORBIDDEN)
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
      // 先に「上げた人」を押さえる(同じ id を同時に取り合ったら、先に書いた人だけ)。中身が受け入れられない物には覚えを残さない
      if (owner === null) {
        await mkdir(ownerDir, { recursive: true })
        try {
          await writeFile(join(ownerDir, id), user.name, { flag: 'wx' })
          owner = user.name
        } catch {
          owner = await ownerOf(id)
          if (!admin && owner !== user.name) {
            res.status(403).json(FORBIDDEN)
            return
          }
        }
      }
      await writeFile(join(uploadDir, id), body)
      res.json({ ok: true, type: mime })
    }
  )

  r.get('/api/uploads/:id', auth.require('viewer'), async (req, res) => {
    const id = String(req.params['id'])
    if (!SAFE_ID.test(id) || id === '.' || id === '..') {
      res.status(400).end()
      return
    }
    // 依頼者には、自分が上げたファイルだけ。ほかの人の物・上げた人の分からない物・無い物は同じ 403
    if (!canOpenRooms(req.user!) && (await ownerOf(id)) !== req.user!.name) {
      res.status(403).end()
      return
    }
    const file = join(uploadDir, id)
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
    // 絶対パスで渡すと、置き場のどこかに「.」で始まるフォルダがあるだけで 404 になる(sendFile は絶対パス全体を dotfiles の判定にかける)。
    // root を分けて id だけを渡し、「.」で始まる id(SAFE_ID が許す)も配信できるよう dotfiles を許す(id に / は入らない)
    res.sendFile(id, { root: uploadDir, dotfiles: 'allow', headers: { 'Content-Type': mime } })
  })
  return r
}
