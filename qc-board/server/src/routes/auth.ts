import express, { Router, type NextFunction, type Request, type Response } from 'express'
import { AuthError, type Auth, type AuthFailure } from '../auth'
import { AttemptLimiter, clientIp } from '../ratelimit'

/**
 * ログイン・ログアウト・自分の確認。パスワードは Cognito に渡すだけで、この層は持たない。
 *
 * パスワードの総当たりを防ぐため、失敗回数に上限を置く。数えるのは失敗だけで、
 * 成功したら忘れるので、正しく使っている人には当たらない。
 * - IP 単位とアカウント単位の両方を見る(1 つの IP から複数アカウントを試す攻撃と、
 *   複数の IP から 1 アカウントを狙う攻撃の両方を止めるため)
 * - Cognito の窓口の不調(unavailable)は利用者の失敗ではないので数えない
 */
const STATUS: Record<AuthFailure, number> = { invalid: 401, forbidden: 403, challenge: 403, unavailable: 503 }

/**
 * 本体が JSON として読めない・大きすぎるとき。既定の処理は、読めなかった本体の一部(= 打ちかけのパスワード)を
 * 例外の文に入れて標準エラーへ出すので、ここで握って固定の文だけを返す。
 */
function badBody(_err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  res.status(400).json({ error: 'リクエストの形が正しくありません' })
}

export function authRoutes(auth: Auth): Router {
  const r = Router()
  const loginLimiter = new AttemptLimiter(8, 10 * 60_000, 10 * 60_000)

  r.post('/api/auth/login', express.json({ limit: '4kb' }), badBody, async (req: Request, res: Response) => {
    const username = typeof req.body?.username === 'string' ? req.body.username : ''
    const password = typeof req.body?.password === 'string' ? req.body.password : ''
    const keys = [`ip:${clientIp(req)}`, `user:${username.trim().toLowerCase().slice(0, 128)}`]
    const limit = loginLimiter.checkAll(keys)
    if (!limit.ok) {
      res.setHeader('Retry-After', String(limit.retryAfterSec))
      res.status(429).json({
        error: `試行回数が多すぎます。${Math.ceil(limit.retryAfterSec / 60)} 分ほど待ってからやり直してください`,
      })
      return
    }
    try {
      const { cookie, user } = await auth.login(username, password)
      loginLimiter.resetAll(keys)
      res.setHeader('Set-Cookie', cookie)
      // sid・トークンは返さない(画面に出す物は名前と役割だけ)
      res.json({ name: user.name, role: user.role })
    } catch (e) {
      if (!(e instanceof AuthError)) {
        // 想定外。中身にパスワードやトークンが入りうるので、種類の名前だけを残す
        console.error(`[auth] ログインで想定外の失敗(${e instanceof Error ? e.name : typeof e})`)
        res.status(500).json({ error: 'ログインに失敗しました' })
        return
      }
      if (e.kind !== 'unavailable') loginLimiter.failAll(keys)
      res.status(STATUS[e.kind]).json({ error: e.message })
    }
  })

  r.post('/api/auth/logout', (req, res) => {
    auth.logout(req)
    res.setHeader('Set-Cookie', auth.clearCookie())
    res.json({ ok: true })
  })

  r.get('/api/auth/me', auth.require('viewer'), (req, res) => {
    res.json({ name: req.user!.name, role: req.user!.role })
  })

  return r
}
