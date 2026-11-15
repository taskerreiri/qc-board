import type { NextFunction, Request, Response } from 'express'

/**
 * express.json の直後に置く。本体が JSON として読めない・大きすぎるとき、既定の処理は読めなかった本体の一部を
 * 例外の文に入れて標準エラーへ出す(打ちかけのパスワードや理由の文が残る)ので、ここで握って固定の文だけを返す。
 */
export function badBody(_err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  res.status(400).json({ error: 'リクエストの形が正しくありません' })
}
