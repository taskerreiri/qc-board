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

const LOOPBACK_ALIASES = ['127.0.0.1', 'localhost']

/**
 * 公開 URL が `127.0.0.1:<port>` か `localhost:<port>` のどちらかなら、もう一方の名前(`host` ヘッダーの値)。それ以外(別のホスト・別のポート・
 * 前段の背後の https など)は null。ブラウザが公開 URL と違う名前で開いたとき、公開 URL へ寄せる(Cookie は名前ごと・Origin は公開 URL に合わせて見るため)ための物差し
 */
function nonCanonicalLoopbackHost(publicUrl: string, port: number): string | null {
  try {
    const u = new URL(publicUrl)
    if (u.port !== String(port) || !LOOPBACK_ALIASES.includes(u.hostname)) return null
    return `${LOOPBACK_ALIASES.find((a) => a !== u.hostname)}:${port}`
  } catch {
    return null
  }
}

/** 転送先に付けてよい道筋か: `/` で始まり、2 文字目が `/` でも `\` でもない(`//host` はブラウザが別のホストとして読む)。印字できる ASCII だけ */
const SAFE_REDIRECT_PATH = /^\/(?![/\\])[\x21-\x7e]*$/

export function originGuard(publicUrl: string, port: number) {
  if (originOf(publicUrl) === null) throw new TypeError('公開 URL が http か https の URL ではありません')
  // 公開 URL がもう一方の loopback 名のときだけ、その名前で来た読むだけの要求を公開 URL へ寄せる
  const nonCanonicalHost = nonCanonicalLoopbackHost(publicUrl, port)
  const base = publicUrl.replace(/\/+$/, '')
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!checkHost(req, port)) {
      res.status(403).json({ error: '許可されていないアドレスからの操作です' })
      return
    }
    if (req.headers.host === nonCanonicalHost && (req.method === 'GET' || req.method === 'HEAD')) {
      // 転送先は「公開 URL + 要求の道筋」だけで作る(Host など、送り手が決められる値は使わない)。道筋が決まった形でなければ転送しない
      if (!SAFE_REDIRECT_PATH.test(req.originalUrl)) {
        res.status(403).json({ error: '許可されていないアドレスからの操作です' })
        return
      }
      res.redirect(302, `${base}${req.originalUrl}`)
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && !checkOrigin(req, publicUrl)) {
      res.status(403).json({ error: '別の画面からの操作は受け付けません' })
      return
    }
    next()
  }
}
