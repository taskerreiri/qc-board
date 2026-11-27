import express, { Router, type Request, type Response } from 'express'
import { AuthError, type Auth, type AuthFailure } from '../auth'
import { AttemptLimiter, clientIp } from '../ratelimit'
import { badBody } from './body'

/**
 * ログイン・ログアウト・自分の確認。パスワードは Cognito に渡すだけで、この層は持たない。
 *
 * パスワードの総当たりを防ぐため、失敗回数に上限を置く(数字は LOGIN_LIMITS)。数えるのは失敗だけ。
 * - 利用者名ごと(前後の空白を除き小文字にした名前)。成功で忘れるのはこの数だけ
 * - 全体の合計。名前を変えながらの当てずっぽうを止める。成功しても忘れない
 * - IP ごと。HTTPS の前段があるときだけ(前段が無いこの端末の中の構成では、全員の IP が 127.0.0.1 になる)。成功しても忘れない
 * - Cognito の窓口の不調(unavailable)は利用者の失敗ではないので数えない
 * - Cognito に聞いている最中の試行は、上のどの数にも取り置いて足す(同時に送られても上限を超えて Cognito に届かない)。
 *   結果が出たら戻し、数える失敗だけを失敗にする
 * 断る文はどの数で止まっても同じ(利用者が居るかどうかを教えない)。
 */
const STATUS: Record<AuthFailure, number> = { invalid: 401, forbidden: 403, challenge: 403, unavailable: 503 }

/** windowMs の間に perUser・perIp・total 回失敗すると、同じ長さだけ止める。maxKeys は、利用者名・IP を覚える数の上限 */
export const LOGIN_LIMITS = { perUser: 8, perIp: 30, total: 100, windowMs: 10 * 60_000, maxKeys: 1000 } as const

export function authRoutes(auth: Auth, options: { ipKey?: boolean } = {}): Router {
  const r = Router()
  const { perUser, perIp, total, windowMs, maxKeys } = LOGIN_LIMITS
  const limiter = (max: number): AttemptLimiter => new AttemptLimiter(max, windowMs, windowMs, maxKeys)
  const byUser = limiter(perUser)
  const byIp = options.ipKey ? limiter(perIp) : null
  const overall = limiter(total)

  r.post('/api/auth/login', express.json({ limit: '4kb' }), badBody, async (req: Request, res: Response) => {
    const username = typeof req.body?.username === 'string' ? req.body.username : ''
    const password = typeof req.body?.password === 'string' ? req.body.password : ''
    const userKey = username.trim().toLowerCase().slice(0, 128)
    const counters: Array<[AttemptLimiter, string]> = [[byUser, userKey], [overall, 'all']]
    if (byIp) counters.push([byIp, clientIp(req).slice(0, 64)])
    const retryAfterSec = Math.max(...counters.map(([l, key]) => l.check(key).retryAfterSec))
    if (retryAfterSec > 0) {
      res.setHeader('Retry-After', String(retryAfterSec))
      res.status(429).json({
        error: `試行回数が多すぎます。${Math.ceil(retryAfterSec / 60)} 分ほど待ってからやり直してください`,
      })
      return
    }
    // check からここまで await が無いので、同時の要求は間に入れない
    for (const [l, key] of counters) l.reserve(key)
    try {
      const { cookie, user } = await auth.login(username, password)
      byUser.reset(userKey)
      // 有効な Cookie を持ったままのログインは、成功したあとで古いセッション(と、その接続)を終わらせる(別の人でも、同じ人でも)。
      // 先に終わらせると、打ち間違い・権限なし・窓口の不調で、別の画面で使っているセッションまで巻き込む
      auth.logout(req)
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
      if (e.kind !== 'unavailable') for (const [l, key] of counters) l.fail(key)
      res.status(STATUS[e.kind]).json({ error: e.message })
    } finally {
      for (const [l, key] of counters) l.release(key)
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
