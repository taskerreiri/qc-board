/**
 * 画面でリンクにしてよい URL の判定。クライアントとサーバーの両方から参照するため、node:crypto などに触れない。
 */
import { DESK_URL_SCHEMES, LINK_SCHEMES } from './vocab'

/** scheme が allowed に当たる scheme://… の絶対 URL だけを返す(前後の空白は落とす)。それ以外は null */
function hrefWithin(raw: string, allowed: readonly string[]): string | null {
  const t = (raw === undefined || raw === null ? '' : String(raw)).trim()
  // scheme:// の形だけを通す(https:x や https:\\x のように、ブラウザが読み方を変える形は断る)
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return null
  try {
    return allowed.includes(new URL(t).protocol) ? t : null
  } catch {
    return null
  }
}

/** 机の URL を画面でリンクにしてよいときだけ返す。DESK_URL_SCHEMES に当たる scheme://… の絶対 URL 以外は null */
export function deskHref(deskUrl: string): string | null {
  return hrefWithin(deskUrl, DESK_URL_SCHEMES)
}

/** gembase の画面など、ボードが組み立てる URL をリンクにしてよいときだけ返す。http・https の絶対 URL 以外は null(机の scheme の決めとは独立) */
export function webHref(url: string): string | null {
  return hrefWithin(url, LINK_SCHEMES)
}
