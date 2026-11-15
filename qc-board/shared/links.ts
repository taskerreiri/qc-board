/**
 * 画面でリンクにしてよい URL の判定。クライアントとサーバーの両方から参照するため、node:crypto などに触れない。
 */
import { DESK_URL_PREFIX, LINK_SCHEMES } from './vocab'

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

/** gembase の画面など、ボードが組み立てる URL をリンクにしてよいときだけ返す。http・https の絶対 URL 以外は null(机の URL の決めとは独立) */
export function webHref(url: string): string | null {
  return hrefWithin(url, LINK_SCHEMES)
}

// ---- 机(PDF-Desk)の頁を開く深いリンク ------------------------------------------------
// 写した元: inspection-dx src/desk/link.mjs @ fe06ff4
// 机も朝の画面も同じ書式だけを作り、同じ書式だけを受ける。カードは、この形のほかのリンクを作らない。
// 試験の例は inspection-dx test/fixtures/desk-contract.json @ fe06ff4 の写し(server/test/fixtures/desk-contract.json)。

/** これより長い URL は作りも受けもしない */
export const DESK_URL_MAX = 1024

/** 頁キー(drawing-import の pageKey)の終わり: #p<頁 3 桁以上>#<PDF の SHA-256 の先頭 16 桁> */
const PAGE_KEY_TAIL = /#p\d{3,}#[0-9a-f]{16}$/

/** 頁キー -> 'pdfdesk://open?page_key=<符号化した頁キー>' */
export function deskUrl(pageKey: string): string {
  return `${DESK_URL_PREFIX}${encodeURIComponent(pageKey)}`
}

/**
 * deskUrl() が作る形そのものか。どんな入力でも投げない(文字列でなければ false)。
 * 接頭辞のあとが encodeURIComponent の出力と一字一句同じでなければ受けない: 生の # や & は URL の
 * 断片・別の引数になり、小文字の %e3 や生の日本語は復号すると同じでも deskUrl() の形ではない。
 */
export function isDeskUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false
  if (value.length > DESK_URL_MAX || !value.startsWith(DESK_URL_PREFIX)) return false
  try {
    const pageKey = decodeURIComponent(value.slice(DESK_URL_PREFIX.length))
    return PAGE_KEY_TAIL.test(pageKey) && deskUrl(pageKey) === value
  } catch {
    // 壊れた % 符号化(decodeURIComponent)、対にならないサロゲート(encodeURIComponent)
    return false
  }
}

/** 机の URL を画面でリンクにしてよいときだけ、そのまま返す。contract の形(isDeskUrl)でなければ null(前後の空白を落として通すことはしない) */
export function deskHref(value: string): string | null {
  return isDeskUrl(value) ? value : null
}
