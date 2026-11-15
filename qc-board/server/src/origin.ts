import type { IncomingMessage } from 'node:http'
import type { NextFunction, Request, Response } from 'express'

/**
 * 同じ端末の別の頁から、Cookie 付きでこのサーバーへ届く操作を断つ。
 * - Host: `127.0.0.1:<port>` か `localhost:<port>` だけ(DNS の差し替えで別の名前から入られるのを断つ)。全部の要求に掛ける
 * - Origin: 書込(GET・HEAD 以外)と WebSocket の upgrade は、公開 URL のオリジンと一字一句同じときだけ。無い・`null` も断る
 * X-Forwarded-Host など、送り手が決められる別の欄は見ない。
 */

type HasHeaders = Pick<IncomingMessage, 'headers'>

export function checkHost(req: HasHeaders, port: number): boolean {
  const host = req.headers.host
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`
}

/** 公開 URL のオリジン(`new URL(x).origin`)。http(s) の URL でなければ null */
function originOf(publicUrl: string): string | null {
  try {
    const u = new URL(publicUrl)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null
  } catch {
    return null
  }
}

/** Origin ヘッダーが公開 URL のオリジンと同じか。メソッドは見ない(upgrade は GET でも見る) */
export function checkOrigin(req: HasHeaders, publicUrl: string): boolean {
  const expected = originOf(publicUrl)
  const origin = req.headers.origin
  return expected !== null && typeof origin === 'string' && origin === expected
}

export function originGuard(publicUrl: string, port: number) {
  if (originOf(publicUrl) === null) throw new TypeError('公開 URL が http か https の URL ではありません')
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!checkHost(req, port)) {
      res.status(403).json({ error: '許可されていないアドレスからの操作です' })
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && !checkOrigin(req, publicUrl)) {
      res.status(403).json({ error: '別の画面からの操作は受け付けません' })
      return
    }
    next()
  }
}
