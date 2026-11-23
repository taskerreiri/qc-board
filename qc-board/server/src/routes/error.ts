import type { NextFunction, Request, Response } from 'express'

/**
 * 全部の道の一番最後に置く、エラーの受け皿。置かないと Express の既定の応答が、例外の文・スタックトレース
 * (node_modules と作業フォルダの絶対パス)を HTML で返す。ここでは状態と固定の文だけを返し、ログには例外の種類の名前だけを残す
 * (例外の文には、読めなかった本体の一部や、フォルダの道筋が入りうる)。
 */
export const MSG_BAD_REQUEST = 'リクエストの形が正しくありません'
export const MSG_TOO_LARGE = '送られた内容が大きすぎます'
export const MSG_SERVER_ERROR = 'サーバーでエラーが起きました'
const MSG_BY_STATUS: Record<number, string> = {
  401: 'ログインが必要です',
  403: 'この操作の権限がありません',
  404: '見つかりません',
  413: MSG_TOO_LARGE
}

/** 例外が持つ HTTP の状態。4xx だけを信じる(それ以外は 500) */
function statusOf(err: unknown): number {
  if (typeof err !== 'object' || err === null) return 500
  const e = err as { status?: unknown; statusCode?: unknown }
  const s = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : 500
  return Number.isInteger(s) && s >= 400 && s <= 499 ? s : 500
}

export function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  const status = statusOf(err)
  console.error(`[http] ${req.method} ${status} ${err instanceof Error ? err.name : typeof err}`)
  // 応答が始まっていたら、Express の既定の処理に任せて接続を閉じる(本番の設定なので、本文は出ない)
  if (res.headersSent) {
    next(err)
    return
  }
  res.status(status).json({ error: MSG_BY_STATUS[status] ?? (status < 500 ? MSG_BAD_REQUEST : MSG_SERVER_ERROR) })
}
