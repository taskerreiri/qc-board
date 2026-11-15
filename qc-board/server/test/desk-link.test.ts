/**
 * 机(PDF-Desk)の頁を開くリンクの決め(shared/links.ts の deskUrl・isDeskUrl・deskHref)。
 * 決めの正本は inspection-dx の src/desk/link.mjs @ fe06ff4。試験の例は同じ版の test/fixtures/desk-contract.json の写し(server/test/fixtures/)。
 * カードがリンクにするのは、この形の URL だけ。http・https など、ほかの形は作りも受けもしない。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DESK_URL_MAX, deskHref, deskUrl, isDeskUrl } from '../../shared/links'
import { DESK_URL_PREFIX } from '../../shared/vocab'
import * as vocabModule from '../../shared/vocab'

interface Contract {
  vocab: { DESK_URL_PREFIX: string }
  pageKeys: Array<{ pageKey: string }>
  deskUrls: Array<{ pageKey: string; deskUrl: string }>
  badDeskUrls: unknown[]
}
const contract = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/desk-contract.json', import.meta.url)), 'utf8')) as Contract
const SUFFIX = '#p001#0123456789abcdef'

test('接頭辞と長さの上限は inspection-dx の決めと同じ(pdfdesk://open?page_key= ・ 1024)', () => {
  assert.equal(DESK_URL_PREFIX, 'pdfdesk://open?page_key=')
  assert.equal(DESK_URL_PREFIX, contract.vocab.DESK_URL_PREFIX)
  assert.equal(DESK_URL_MAX, 1024)
})

test('deskUrl は 接頭辞 + encodeURIComponent(頁キー)。fixture の組はすべて一致し、復号すると頁キーに戻る', () => {
  assert.ok(contract.deskUrls.length >= 4)
  const known = new Set(contract.pageKeys.map((p) => p.pageKey))
  for (const { pageKey, deskUrl: url } of contract.deskUrls) {
    assert.ok(known.has(pageKey), `fixture の頁キーに無い: ${pageKey}`)
    assert.equal(deskUrl(pageKey), url)
    assert.equal(decodeURIComponent(url.slice(DESK_URL_PREFIX.length)), pageKey)
  }
  // 頁キーの # は必ず %23(生の # は URL の断片になる)
  const u = deskUrl(`Z9-N10-1.pdf${SUFFIX}`)
  assert.equal(u, 'pdfdesk://open?page_key=Z9-N10-1.pdf%23p001%230123456789abcdef')
  assert.ok(!u.slice(DESK_URL_PREFIX.length).includes('#'))
})

test('fixture の deskUrls は全部 isDeskUrl が true、badDeskUrls は全部 false(投げない)。deskHref も同じ分け方', () => {
  for (const { deskUrl: url } of contract.deskUrls) {
    assert.equal(isDeskUrl(url), true, url)
    assert.equal(deskHref(url), url, url)
  }
  assert.ok(contract.badDeskUrls.length >= 4)
  for (const url of contract.badDeskUrls) {
    assert.equal(isDeskUrl(url), false, String(url).slice(0, 80))
    assert.equal(deskHref(url as string), null, String(url).slice(0, 80))
  }
  for (const must of ['javascript:alert(1)', 'pdfdesk://open?page_key=', 'pdfdesk://evil?page_key=x', 'http://example.com/', '']) {
    assert.ok(contract.badDeskUrls.includes(must), must)
  }
  assert.ok(contract.badDeskUrls.some((u) => typeof u === 'string' && u.length === 1025), '1025 文字の物')
})

test('isDeskUrl は決まりの外を 1 つずつ断る', () => {
  const ok = deskUrl(`a.pdf${SUFFIX}`)
  assert.equal(isDeskUrl(ok), true)
  assert.equal(isDeskUrl(` ${ok}`), false, '前の空白')
  assert.equal(isDeskUrl(`${ok} `), false, '後ろの空白')
  assert.equal(isDeskUrl(ok.toUpperCase()), false, '接頭辞の大文字')
  assert.equal(isDeskUrl(ok.replace('pdfdesk:', 'http:')), false, '別の scheme')
  assert.equal(isDeskUrl(`${DESK_URL_PREFIX}a.pdf%23p01%230123456789abcdef`), false, '頁 2 桁')
  assert.equal(isDeskUrl(`${DESK_URL_PREFIX}a.pdf%23p001%230123456789abcde`), false, 'SHA 15 桁')
  assert.equal(isDeskUrl(`${DESK_URL_PREFIX}a.pdf%23p001%230123456789ABCDEF`), false, 'SHA 大文字')
  assert.equal(isDeskUrl(`${DESK_URL_PREFIX}a.pdf%23p001%230123456789abcdef0`), false, 'SHA 17 桁')
  assert.equal(isDeskUrl(`${ok}%0A`), false, '末尾の改行')
  assert.equal(isDeskUrl(`${ok}&x=1`), false, '後ろの引数')
  assert.equal(isDeskUrl(`${DESK_URL_PREFIX}a.pdf`), false, '頁キーの形でない')
  assert.equal(isDeskUrl(`${DESK_URL_PREFIX}%E3%81`), false, '壊れた % 符号化')
  assert.equal(isDeskUrl(`${DESK_URL_PREFIX}%`), false, '% だけ')
  assert.equal(isDeskUrl(`${DESK_URL_PREFIX}%ZZ%23p001%230123456789abcdef`), false, '16 進でない %')
})

test('isDeskUrl は deskUrl() の出力そのものだけを受ける(復号すると同じ頁キーでも、符号化の形が違えば断る)', () => {
  const key = `Z9-N10＃2 図面.pdf${SUFFIX}`
  const canonical = deskUrl(key)
  assert.equal(isDeskUrl(canonical), true)
  const lowercase = canonical.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())
  const raw = `${DESK_URL_PREFIX}${key.replaceAll('#', '%23')}`
  const overEncoded = `${DESK_URL_PREFIX}${canonical.slice(DESK_URL_PREFIX.length).replace('Z', '%5A')}`
  for (const [what, url] of Object.entries({ 小文字の符号化: lowercase, 生の日本語と空白: raw, 符号化しすぎ: overEncoded })) {
    assert.notEqual(url, canonical, `${what}: 例が正規形と同じ`)
    assert.equal(decodeURIComponent(url.slice(DESK_URL_PREFIX.length)), key, `${what}: 復号が同じになる例のはず`)
    assert.equal(isDeskUrl(url), false, what)
    assert.equal(deskHref(url), null, what)
  }
  assert.equal(isDeskUrl(`pdfdesk://open?page_key=a#p001#0123456789abcdef`), false, '生の #')
})

test('isDeskUrl は長さ 1024 まで(境目)。deskHref もそこで切る', () => {
  const tail = encodeURIComponent(SUFFIX)
  const fill = 1024 - DESK_URL_PREFIX.length - tail.length
  const at1024 = `${DESK_URL_PREFIX}${'a'.repeat(fill)}${tail}`
  const at1025 = `${DESK_URL_PREFIX}${'a'.repeat(fill + 1)}${tail}`
  assert.equal(at1024.length, 1024)
  assert.equal(isDeskUrl(at1024), true)
  assert.equal(deskHref(at1024), at1024)
  assert.equal(at1025.length, 1025)
  assert.equal(isDeskUrl(at1025), false)
  assert.equal(deskHref(at1025), null)
})

test('isDeskUrl・deskHref は、どんな入力でも投げず、文字列でなければ false・null', () => {
  const evil = {
    toString() {
      throw new Error('toString')
    },
    valueOf() {
      throw new Error('valueOf')
    }
  }
  const inputs: unknown[] = [undefined, null, 0, 1, NaN, true, false, [], [DESK_URL_PREFIX], {}, evil, () => undefined, Symbol('x'), 10n, new String(deskUrl(`a.pdf${SUFFIX}`)), '', ' ', '%', '\uD800', `${DESK_URL_PREFIX}\uD800`, `${DESK_URL_PREFIX}%F0%28%8C%28`]
  for (const v of inputs) {
    assert.doesNotThrow(() => isDeskUrl(v), typeof v)
    assert.equal(isDeskUrl(v), false, typeof v)
    assert.doesNotThrow(() => deskHref(v as string), typeof v)
    assert.equal(deskHref(v as string), null, typeof v)
  }
})

test('deskHref は contract の URL をそのまま返す(前後の空白を落として通すことはしない)。http(s) など、ほかの形は返さない', () => {
  const ok = deskUrl(`a.pdf${SUFFIX}`)
  assert.equal(deskHref(ok), ok)
  assert.equal(deskHref(` ${ok}`), null)
  for (const other of ['https://x/y', 'http://127.0.0.1:5000/desk?a=1', 'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///c:/x', '//x/y', 'desk/x', '']) {
    assert.equal(deskHref(other), null, other)
  }
})

test('机の URL の scheme の一覧(DESK_URL_SCHEMES)はもう無い。カードがリンクにする形は contract の 1 つだけ', () => {
  assert.ok(!Object.keys(vocabModule).includes('DESK_URL_SCHEMES'))
  assert.ok(Object.keys(vocabModule).includes('LINK_SCHEMES'), 'gembase の画面のリンク用の scheme は残る')
})
