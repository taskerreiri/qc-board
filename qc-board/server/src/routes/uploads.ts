import express, { Router, type NextFunction, type Request, type Response } from 'express'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWrite } from '../atomic-write'
import { canOpenRooms, type Auth } from '../auth'
import { DATA_DIR, REQUESTER_UPLOADS_PER_HOUR, REQUESTER_UPLOAD_MB_PER_HOUR, SAFE_ID, UPLOAD_DIR } from '../config'
import { ALLOWED_IMAGE_TYPES, detectImageMime } from '../filetype'
import { HourlyQuota, type Reservation } from '../quota'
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

/** id の上げた人(upload-owners/<id> の中身)。覚えが無ければ null */
export async function uploadOwnerOf(ownerDir: string, id: string): Promise<string | null> {
  try {
    return (await readFile(join(ownerDir, id), 'utf8')).trim() || null
  } catch {
    return null
  }
}

/** 1 ファイルの大きさの上限(全員)。依頼者は、このうえ 1 時間あたりの回数と合計の上限がある(③-A51) */
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
const MSG_QUOTA = 'アップロードの回数か容量が、1 時間あたりの上限を超えました。しばらくしてからやり直してください'

export interface UploadLimits {
  /** 依頼者(管理者でない人)ごとの、1 時間あたりの回数と合計バイトの上限 */
  quota?: HourlyQuota
}

export function uploadRoutes(
  auth: Auth,
  dirs: UploadDirs = { uploadDir: UPLOAD_DIR, ownerDir: join(DATA_DIR, 'upload-owners') },
  limits: UploadLimits = {}
): Router {
  const r = Router()
  const { uploadDir, ownerDir } = dirs
  const quota = limits.quota ?? new HourlyQuota(REQUESTER_UPLOADS_PER_HOUR, REQUESTER_UPLOAD_MB_PER_HOUR * 1024 * 1024)
  /** id の上げた人。覚えが無ければ null */
  const ownerOf = (id: string): Promise<string | null> => uploadOwnerOf(ownerDir, id)
  const FORBIDDEN = { error: 'この操作の権限がありません' }
  /** 本体を読まずに断る。送りかけの本体は、応答のあと Node が読み捨てる(メモリにもディスクにも溜めない) */
  const refuse = (req: Request, res: Response, status: number, body: object): void => {
    req.resume()
    res.status(status).json(body)
  }
  /**
   * 本体(最大 50MB)を読む前の確認。id の形・持ち主・宣言された大きさ・依頼者の枠。
   * 以前は全部を読んでから持ち主を見ていたので、断られる要求にも 50MB を読んでいた
   */
  const precheck = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const id = String(req.params['id'])
    if (!SAFE_ID.test(id) || id === '.' || id === '..') {
      refuse(req, res, 400, { error: 'invalid id' })
      return
    }
    const user = req.user!
    const admin = canOpenRooms(user)
    // 依頼者は、自分が上げた id か、まだ誰も使っていない id にだけ書ける(ほかの人の添付を上書きしない)
    if (!admin) {
      const owner = await ownerOf(id)
      if ((owner !== null && owner !== user.name) || (owner === null && existsSync(join(uploadDir, id)))) {
        refuse(req, res, 403, FORBIDDEN)
        return
      }
    }
    const declared = Number(req.headers['content-length'] ?? 0)
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
      refuse(req, res, 413, { error: '送られた内容が大きすぎます' })
      return
    }
    if (!admin) {
      const reservation = quota.reserve(user.name, Number.isFinite(declared) ? declared : 0)
      if (!reservation.ok) {
        res.setHeader('Retry-After', String(reservation.retryAfterSec))
        refuse(req, res, 429, { error: MSG_QUOTA })
        return
      }
      res.locals['reservation'] = reservation
    }
    next()
  }
  r.put(
    '/api/uploads/:id',
    auth.require('member'),
    precheck,
    express.raw({ type: '*/*', limit: MAX_UPLOAD_BYTES }),
    async (req, res) => {
      const id = String(req.params['id'])
      const user = req.user!
      const admin = canOpenRooms(user)
      // 本体を読んでいる間に、ほかの人が同じ id を取ったかもしれない。書く直前にも持ち主を確かめる
      let owner = await ownerOf(id)
      if (!admin && ((owner !== null && owner !== user.name) || (owner === null && existsSync(join(uploadDir, id))))) {
        res.status(403).json(FORBIDDEN)
        return
      }
      const body = req.body as Buffer
      // Content-Length を偽って(chunked で)送られた場合に備え、読んだ実際の大きさでも枠を確かめる
      const reservation = res.locals['reservation'] as Reservation | undefined
      if (reservation?.ok && Buffer.isBuffer(body) && !reservation.settle(body.length)) {
        res.setHeader('Retry-After', '3600')
        res.status(429).json({ error: MSG_QUOTA })
        return
      }
      // 受け入れなかった物(空・画像でない)は枠に数えない
      if (!Buffer.isBuffer(body) || body.length === 0) {
        if (reservation?.ok) reservation.release()
        res.status(400).json({ error: 'ファイルが空です' })
        return
      }
      const mime = detectImageMime(body)
      if (!mime) {
        if (reservation?.ok) reservation.release()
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
      await atomicWrite(join(uploadDir, id), body)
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
