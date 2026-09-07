import express, { Router } from 'express'
import type { Auth } from '../auth'
import { AttemptLimiter, clientIp } from '../ratelimit'

/**
 * 認証・埋め込み連携。
 *
 * パスワードの総当たりを防ぐため、失敗回数に上限を置く。数えるのは失敗だけで、
 * 成功したら忘れるので、正しく使っている人には当たらない。
 * - ログイン: IP 単位とアカウント単位の両方を見る(1 つの IP から複数アカウントを試す
 *   攻撃と、複数の IP から 1 アカウントを狙う攻撃の両方を止めるため)
 * - 埋め込み鍵: 共有鍵 1 本が破られると代理ログインができてしまうので、より厳しくする
 */
export function authRoutes(auth: Auth): Router {
  const r = Router()
  const loginLimiter = new AttemptLimiter(8, 10 * 60_000, 10 * 60_000)
  const embedLimiter = new AttemptLimiter(5, 10 * 60_000, 30 * 60_000)

  const tooMany = (res: express.Response, retryAfterSec: number): void => {
    res.setHeader('Retry-After', String(retryAfterSec))
    res.status(429).json({
      error: `試行回数が多すぎます。${Math.ceil(retryAfterSec / 60)} 分ほど待ってからやり直してください`,
    })
  }

  r.get('/api/auth/mode', async (_req, res) => {
    res.json({ mode: await auth.mode() })
  })

  r.post('/api/auth/login', express.json(), async (req, res) => {
    const name = String(req.body?.name ?? '')
    const keys = [`ip:${clientIp(req)}`, `user:${name.trim().toLowerCase()}`]
    const limit = loginLimiter.checkAll(keys)
    if (!limit.ok) {
      tooMany(res, limit.retryAfterSec)
      return
    }
    const user = await auth.login(name, req.body?.password)
    if (!user) {
      loginLimiter.failAll(keys)
      res.status(401).json({ error: '名前またはパスワードが違います' })
      return
    }
    loginLimiter.resetAll(keys)
    res.setHeader('Set-Cookie', auth.issueCookie(user))
    res.json(user)
  })

  r.post('/api/auth/logout', (_req, res) => {
    res.setHeader('Set-Cookie', auth.clearCookie())
    res.json({ ok: true })
  })

  r.get('/api/auth/me', auth.require('viewer'), (req, res) => {
    res.json(req.user)
  })

  // 外部アプリ(Mission Bridge 等)からの代理ログイン。
  // 1) ホスト側が共有鍵でトークンを取得 → 2) /embed?token=... を開く → 3) クライアントがトークンをセッションに交換
  r.post('/api/auth/embed', express.json(), (req, res) => {
    if (!auth.embedEnabled()) {
      res.status(404).json({ error: '埋め込み連携が無効です(QC_EMBED_KEY 未設定)' })
      return
    }
    const key = `ip:${clientIp(req)}`
    const limit = embedLimiter.check(key)
    if (!limit.ok) {
      tooMany(res, limit.retryAfterSec)
      return
    }
    const token = auth.issueEmbedToken(
      String(req.body?.key ?? ''),
      String(req.body?.name ?? ''),
      (req.body?.role ?? 'member') as 'admin' | 'member' | 'viewer'
    )
    if (!token) {
      embedLimiter.fail(key)
      res.status(401).json({ error: '鍵が違うか、name/role が不正です' })
      return
    }
    embedLimiter.reset(key)
    res.json({ token, expiresIn: 60 })
  })

  r.post('/api/auth/token', express.json(), (req, res) => {
    const key = `ip:${clientIp(req)}`
    const limit = embedLimiter.check(key)
    if (!limit.ok) {
      tooMany(res, limit.retryAfterSec)
      return
    }
    const user = auth.redeemEmbedToken(String(req.body?.token ?? ''))
    if (!user) {
      embedLimiter.fail(key)
      res.status(401).json({ error: 'トークンが無効または期限切れです' })
      return
    }
    embedLimiter.reset(key)
    res.setHeader('Set-Cookie', auth.issueCookie(user))
    res.json(user)
  })

  return r
}
