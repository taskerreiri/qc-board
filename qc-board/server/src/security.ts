/**
 * セキュリティヘッダ。
 *
 * 前段(逆プロキシ)が居なくても、`npm start` だけで動かす場合に同じ守りが効くよう、アプリ自身が付ける。
 * 二重に付かないよう、ここが唯一の出どころとする。
 *
 * CSP はビルド済みクライアントの実態に合わせた最小限:
 * - dist/client/index.html にインラインの <script> / <style> は無い → 'unsafe-inline' 不要
 * - pdf.js の worker は同一オリジン。実装が blob: にフォールバックする場合に備えて worker-src に blob: を許す
 * - 画像は /api/uploads(同一オリジン)、CSV/PNG の書き出しで blob:、キャンバスの書き出しで data: を使う
 * - 同期は WebSocket(同じ出所の ws: / wss:)。CSP3 では 'self' が同じ出所の ws/wss を含むので、connect-src は 'self' だけ(ws: wss: を単独で許さない。
 *   データの持ち出し先を同じ出所に絞る)。Chromium で WebSocket が繋がることは E2E(scripts/e2e-sync.mjs)で確かめている
 */
import type { NextFunction, Request, Response } from 'express'

/**
 * 埋め込みを許す親オリジン。既定は自分自身のみ。
 * Electron の WebContentsView / <webview> はトップレベル扱いなので、この値の影響を受けない。
 * 別のサイトの iframe に載せるときだけ、そのオリジンを空白区切りで指定する。
 */
const FRAME_ANCESTORS = process.env['QC_FRAME_ANCESTORS']?.trim() || "'self'"

const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "script-src 'self'",
  "worker-src 'self' blob:",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  `frame-ancestors ${FRAME_ANCESTORS}`,
].join('; ')

export function securityHeaders(behindHttpsProxy: boolean) {
  return (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Content-Security-Policy', CSP)
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    // frame-ancestors を解さない古い Edge/IE 向けの保険。既定と同義のときだけ付ける
    if (FRAME_ANCESTORS === "'self'") res.setHeader('X-Frame-Options', 'SAMEORIGIN')
    // HSTS は HTTPS で配信しているときだけ。平文 HTTP(社内 LAN)で付けると到達不能になる
    if (behindHttpsProxy) res.setHeader('Strict-Transport-Security', 'max-age=31536000')
    next()
  }
}

/**
 * アップロードされたファイルを返すときの、さらに厳しい CSP。
 * 万一これから外れた形式が配信されても、そこから何も読み込ませない・実行させない。
 */
export const UPLOAD_CSP = "default-src 'none'; img-src 'self'; sandbox"
