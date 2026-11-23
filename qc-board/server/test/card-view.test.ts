import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  cardParamRequested,
  intakeActions,
  isFatalPollError,
  adminBannerLines,
  missingAttachmentIds,
  uploadFailureMessage,
  formSignature,
  networkFailureNote,
  newSubmissionId,
  pickSubmissionId,
  clearSubmissionMemo,
  loadSubmissionMemo,
  resumeAttachNote,
  saveSubmissionMemo,
  isSyncStuck,
  parseCardParam,
  pollCardNumber,
  recordHref,
  syncBadge,
  syncBannerText,
  syncNote,
  type PollClock
} from '../../client/src/cardView'
import { ApiError } from '../../client/src/api'
import { deskHref, webHref } from '../../shared/links'
import { DISPLAY_STATES, LINK_SCHEMES, WS_SESSION_ENDED, type SyncState } from '../../shared/vocab'

const sync = (syncState: SyncState, syncError = '') => ({ syncState, syncError })

// ---- syncBadge ---------------------------------------------------------------
test('syncBadge: 同期済み(札も理由も無い)は null', () => {
  assert.equal(syncBadge(sync('')), null)
})

test('syncBadge: 5 つの札の文', () => {
  assert.equal(syncBadge(sync('下書き'))?.text, '未送信（入力が足りません）')
  assert.equal(syncBadge(sync('送信待ち'))?.text, 'gembase へ送信待ち')
  assert.equal(syncBadge(sync('更新待ち'))?.text, '更新待ち')
  assert.equal(syncBadge(sync('旧番号'))?.text, '旧番号（gembase に未登録）')
  assert.equal(syncBadge(sync('エラー', 'gembase が断りました'))?.text, 'gembase が断りました')
})

test('syncBadge: エラーは syncError をそのまま出し、空なら「エラー」', () => {
  assert.equal(syncBadge(sync('エラー', '品番が空です'))?.text, '品番が空です')
  assert.equal(syncBadge(sync('エラー', ''))?.text, 'エラー')
  assert.equal(syncBadge(sync('エラー', '  '))?.text, 'エラー')
})

test('syncBadge: 色の調子(エラーは error、待ちは info、下書き・旧番号は warn)', () => {
  assert.equal(syncBadge(sync('エラー', 'x'))?.tone, 'error')
  assert.equal(syncBadge(sync('送信待ち'))?.tone, 'info')
  assert.equal(syncBadge(sync('更新待ち'))?.tone, 'info')
  assert.equal(syncBadge(sync('下書き'))?.tone, 'warn')
  assert.equal(syncBadge(sync('旧番号'))?.tone, 'warn')
})

test('syncBadge: 同期済みでも syncError があれば、その文を出す(読み直した・元に戻した、の知らせ)', () => {
  const b = syncBadge(sync('', '送れなかった変更を元に戻しました'))
  assert.equal(b?.text, '送れなかった変更を元に戻しました')
  assert.equal(b?.tone, 'warn')
})

// ---- syncNote ----------------------------------------------------------------
test('syncNote: 札の文に足りない syncError だけを返す(札が同じ文を出しているときは空)', () => {
  assert.equal(syncNote(sync('送信待ち', 'gembase に届かないので待っています')), 'gembase に届かないので待っています')
  assert.equal(syncNote(sync('下書き', '工事名を入れてください、依頼者を入れてください')), '工事名を入れてください、依頼者を入れてください')
  assert.equal(syncNote(sync('送信待ち')), '')
  // エラー・同期済みは札が syncError そのものなので、注記は重ねない
  assert.equal(syncNote(sync('エラー', 'x')), '')
  assert.equal(syncNote(sync('', 'x')), '')
})

// ---- recordHref --------------------------------------------------------------
test('recordHref: {id} を受付の $id に置き換える', () => {
  assert.equal(recordHref('https://g/apps/intake/{id}', '12'), 'https://g/apps/intake/12')
  assert.equal(recordHref('https://g/show?app=3&record={id}', '12'), 'https://g/show?app=3&record=12')
})

test('recordHref: gembaseId が空なら null', () => {
  assert.equal(recordHref('https://g/apps/intake/{id}', ''), null)
  assert.equal(recordHref('https://g/apps/intake/{id}', '  '), null)
})

test('recordHref: 型が空・{id} が無い・http(s) 以外なら null', () => {
  assert.equal(recordHref('', '12'), null)
  assert.equal(recordHref('https://g/apps/intake', '12'), null)
  assert.equal(recordHref('javascript:alert({id})', '12'), null)
  assert.equal(recordHref('//g/apps/{id}', '12'), null)
  assert.equal(recordHref('/apps/intake/{id}', '12'), null)
})

test('recordHref: id は URL 用に符号化する(経路を変えられない)', () => {
  assert.equal(recordHref('https://g/apps/intake/{id}', '1/../2'), 'https://g/apps/intake/1%2F..%2F2')
  assert.equal(recordHref('https://g/apps/intake/{id}', 'a b?c#d'), 'https://g/apps/intake/a%20b%3Fc%23d')
})

// ---- intakeActions -----------------------------------------------------------
const acts = (intakeState: string, role: string) => intakeActions({ intakeState: intakeState as never }, role)

test('intakeActions: admin だけ。要確認 → 確定・差戻し・取消', () => {
  assert.deepEqual(acts('要確認', 'admin'), ['確定', '差戻し', '取消'])
})
test('intakeActions: 確定 → 差戻し・取消', () => {
  assert.deepEqual(acts('確定', 'admin'), ['差戻し', '取消'])
})
test('intakeActions: 差戻し → 確定・取消', () => {
  assert.deepEqual(acts('差戻し', 'admin'), ['確定', '取消'])
})
test('intakeActions: 取消と、gembase に未送信(空)は操作なし', () => {
  assert.deepEqual(acts('取消', 'admin'), [])
  assert.deepEqual(acts('', 'admin'), [])
})
test('intakeActions: member・viewer・知らない役割は、どの状態でも空', () => {
  for (const s of ['要確認', '確定', '差戻し', '取消', '']) {
    assert.deepEqual(acts(s, 'member'), [], `member ${s}`)
    assert.deepEqual(acts(s, 'viewer'), [], `viewer ${s}`)
    assert.deepEqual(acts(s, ''), [], `none ${s}`)
  }
})

// ---- parseCardParam ----------------------------------------------------------
test('parseCardParam: s_ に英数字 1〜40 字だけ通す', () => {
  assert.equal(parseCardParam('?card=s_abc'), 's_abc')
  assert.equal(parseCardParam('card=s_abc'), 's_abc')
  assert.equal(parseCardParam('?x=1&card=s_AbC123&y=2'), 's_AbC123')
  assert.equal(parseCardParam(`?card=s_${'a'.repeat(40)}`), `s_${'a'.repeat(40)}`)
})

test('parseCardParam: 経路・記号・長すぎ・空・無いときは null', () => {
  for (const bad of ['?card=../x', '?card=s_', '?card=s_a/b', '?card=s_a.b', '?card=s_a%20b', '?card=s_a-b', `?card=s_${'a'.repeat(41)}`, '?card=x_abc', '?card=', '?card=S_abc', '?card=s_abc%0A', '', '?other=s_abc']) {
    assert.equal(parseCardParam(bad), null, bad)
  }
})

test('parseCardParam: 末尾の改行を含む値は通さない($ が改行の前で合う誤り)', () => {
  assert.equal(parseCardParam('?card=s_abc%0A'), null)
})

test('cardParamRequested: card= が付いているか(形が不正でも true)', () => {
  assert.equal(cardParamRequested('?card=s_abc'), true)
  assert.equal(cardParamRequested('?card=../x'), true)
  assert.equal(cardParamRequested('?card='), true)
  assert.equal(cardParamRequested(''), false)
  assert.equal(cardParamRequested('?demo=1'), false)
})

// ---- webHref・deskHref(shared/links) ----------------------------------------
test('webHref: http(s) の絶対 URL だけ。deskHref(机の contract の形だけ)とは別に固定', () => {
  assert.equal(webHref('https://g/x'), 'https://g/x')
  assert.equal(webHref('javascript:alert(1)'), null)
  assert.equal(webHref('//g/x'), null)
  assert.equal(webHref('https:\\\\g/x'), null)
  assert.equal(deskHref('https://x/y'), null, '机の URL は contract の形だけ(http(s) は通さない)')
})

// ---- styles.css の状態の色 ----------------------------------------------------
test('styles.css: 状態の色の selector は DISPLAY_STATES の 7 つと過不足なく一致する', () => {
  const css = readFileSync(fileURLToPath(new URL('../../client/src/styles.css', import.meta.url)), 'utf8')
  for (const cls of ['.qc-card__status', '.counts__item']) {
    // `.cls[data-status='X']` の X を集める(.cls と [ の間に何も挟まない形だけ)
    const found = new Set([...css.matchAll(new RegExp(`${cls.replace('.', '\\.')}\\[data-status='([^']+)'\\]`, 'g'))].map((m) => m[1]!))
    assert.deepEqual([...found].sort(), [...DISPLAY_STATES].sort(), `${cls} の [data-status]`)
  }
})

// ---- pollCardNumber ----------------------------------------------------------
/** 作り物の時計。advance で時間を進めると、期限の来た予約が順に走る */
class FakeClock implements PollClock {
  private t = 0
  private seq = 0
  private timers = new Map<number, { at: number; fn: () => void }>()
  now = (): number => this.t
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq
    this.timers.set(id, { at: this.t + ms, fn })
    return id
  }
  clearTimeout = (h: unknown): void => {
    this.timers.delete(h as number)
  }
  pending(): number {
    return this.timers.size
  }
  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    for (;;) {
      const next = [...this.timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!next) break
      this.timers.delete(next[0])
      this.t = next[1].at
      next[1].fn()
      // 読みの Promise と、その続きを流す
      for (let i = 0; i < 20; i++) await Promise.resolve()
    }
    this.t = end
  }
}

function harness(read: () => Promise<{ no: string }>, opts: { fatal?: (e: unknown) => boolean } = {}) {
  const clock = new FakeClock()
  const log = { updates: [] as string[], done: [] as string[], timeouts: 0, errors: 0, reads: 0 }
  const stop = pollCardNumber({
    read: () => {
      log.reads++
      return read()
    },
    onUpdate: (v) => log.updates.push(v.no),
    onDone: (v) => log.done.push(v.no),
    onTimeout: () => void log.timeouts++,
    onError: () => void log.errors++,
    clock,
    ...opts
  })
  return { clock, log, stop }
}

test('pollCardNumber: 3 秒ごとに読み、番号が付いたら onDone して予約を残さない', async () => {
  let n = 0
  const { clock, log } = harness(async () => ({ no: ++n >= 3 ? 'Z9-R0001' : '' }))
  await clock.advance(2999)
  assert.equal(log.reads, 0, '3 秒より前には読まない')
  await clock.advance(1)
  assert.equal(log.reads, 1)
  await clock.advance(3000)
  assert.equal(log.reads, 2)
  await clock.advance(3000)
  assert.equal(log.reads, 3)
  assert.deepEqual(log.done, ['Z9-R0001'])
  assert.equal(clock.pending(), 0, '番号が付いたら次の予約はしない')
  await clock.advance(60_000)
  assert.equal(log.reads, 3)
})

test('pollCardNumber: 番号が付かなければ 2 分で打ち切り、onTimeout は 1 回、予約は残らない', async () => {
  const { clock, log } = harness(async () => ({ no: '' }))
  await clock.advance(10 * 60_000)
  assert.equal(log.timeouts, 1)
  assert.equal(log.reads, 40, '3 秒ごとに 2 分 = 40 回')
  assert.equal(log.done.length, 0)
  assert.equal(clock.pending(), 0)
})

test('pollCardNumber: stop() で予約を消し、以後は読まない', async () => {
  const { clock, log, stop } = harness(async () => ({ no: '' }))
  await clock.advance(3000)
  assert.equal(log.reads, 1)
  assert.equal(clock.pending(), 1)
  stop()
  assert.equal(clock.pending(), 0, 'stop で次の予約が消える')
  await clock.advance(60_000)
  assert.equal(log.reads, 1)
  assert.equal(log.timeouts, 0)
})

test('pollCardNumber: 読みの最中に stop() したら、その結果は使わず次も予約しない(画面を離れたあと)', async () => {
  let release: (v: { no: string }) => void = () => undefined
  const { clock, log, stop } = harness(() => new Promise<{ no: string }>((r) => (release = r)))
  await clock.advance(3000)
  assert.equal(log.reads, 1)
  stop()
  release({ no: 'Z9-R0002' })
  for (let i = 0; i < 20; i++) await Promise.resolve()
  assert.deepEqual(log.updates, [])
  assert.deepEqual(log.done, [])
  assert.equal(clock.pending(), 0)
})

test('pollCardNumber: 一時的な失敗は続け、401・404 は止めて onError', async () => {
  let n = 0
  const a = harness(async () => {
    if (++n === 1) throw new Error('network')
    return { no: 'Z9-R0003' }
  })
  await a.clock.advance(3000)
  assert.equal(a.log.errors, 1)
  assert.equal(a.clock.pending(), 1, '一時的な失敗のあとも読み続ける')
  await a.clock.advance(3000)
  assert.deepEqual(a.log.done, ['Z9-R0003'])

  for (const status of [401, 404]) {
    const b = harness(async () => {
      throw Object.assign(new Error('x'), { status })
    })
    await b.clock.advance(3000)
    assert.equal(b.log.errors, 1, String(status))
    assert.equal(b.clock.pending(), 0, `${status} は読み続けない`)
  }
})

// ---- 読み取りを止める条件 -------------------------------------------------------
test('isFatalPollError: 401・403・404 だけ。通信の失敗・5xx・形の違う値は続ける', () => {
  for (const status of [401, 403, 404]) assert.equal(isFatalPollError(Object.assign(new Error('x'), { status })), true, String(status))
  for (const status of [400, 429, 500, 502, 503]) assert.equal(isFatalPollError(Object.assign(new Error('x'), { status })), false, String(status))
  assert.equal(isFatalPollError(new Error('network')), false)
  assert.equal(isFatalPollError(null), false)
  assert.equal(isFatalPollError(undefined), false)
  assert.equal(isFatalPollError('401'), false)
  assert.equal(isFatalPollError({ status: '401' }), false)
})

test('isSyncStuck: エラーと下書きは待っても番号が付かない。待ちと同期済みは違う', () => {
  assert.equal(isSyncStuck({ syncState: 'エラー' }), true)
  assert.equal(isSyncStuck({ syncState: '下書き' }), true)
  for (const s of ['', '送信待ち', '更新待ち', '旧番号']) assert.equal(isSyncStuck({ syncState: s }), false, s)
})

test('pollCardNumber: 既定の fatal は isFatalPollError と同じ(403 でも止まる)', async () => {
  const b = harness(async () => {
    throw Object.assign(new Error('x'), { status: 403 })
  })
  await b.clock.advance(3000)
  assert.equal(b.clock.pending(), 0)
  assert.equal(b.log.errors, 1)
})

/** stuck(エラー・下書き)を渡して回す。番号が付かないまま状態だけが変わる読み取りを作る */
function stuckHarness(read: () => Promise<{ no: string; syncState: string; syncError: string }>) {
  const clock = new FakeClock()
  const log = { stuck: [] as string[], done: 0, timeouts: 0, reads: 0 }
  pollCardNumber({
    read: () => {
      log.reads++
      return read()
    },
    onDone: () => void log.done++,
    onTimeout: () => void log.timeouts++,
    stuck: isSyncStuck,
    onStuck: (v) => log.stuck.push(`${v.syncState}:${v.syncError}`),
    clock
  })
  return { clock, log }
}

test('pollCardNumber: エラーを読んだら止めて onStuck(理由つき)。予約も残さず、タイムアウトにもならない', async () => {
  let n = 0
  const { clock, log } = stuckHarness(async () => (++n < 3 ? { no: '', syncState: '送信待ち', syncError: '' } : { no: '', syncState: 'エラー', syncError: '品番が空です' }))
  await clock.advance(9000)
  assert.equal(log.reads, 3)
  assert.deepEqual(log.stuck, ['エラー:品番が空です'])
  assert.equal(clock.pending(), 0)
  await clock.advance(10 * 60_000)
  assert.equal(log.reads, 3, '止めたあとは読まない')
  assert.equal(log.timeouts, 0)
  assert.equal(log.done, 0)
})

test('pollCardNumber: 下書きでも止める。送信待ち・更新待ちは待ち続ける', async () => {
  const a = stuckHarness(async () => ({ no: '', syncState: '下書き', syncError: '工事名を入れてください' }))
  await a.clock.advance(3000)
  assert.deepEqual(a.log.stuck, ['下書き:工事名を入れてください'])
  assert.equal(a.clock.pending(), 0)

  const b = stuckHarness(async () => ({ no: '', syncState: '更新待ち', syncError: '' }))
  await b.clock.advance(6000)
  assert.equal(b.log.stuck.length, 0)
  assert.equal(b.clock.pending(), 1)
})

test('pollCardNumber: 番号が付いていれば、エラーの札が残っていても onDone(onStuck は呼ばない)', async () => {
  const { clock, log } = stuckHarness(async () => ({ no: 'Z9-R0009', syncState: 'エラー', syncError: 'x' }))
  await clock.advance(3000)
  assert.equal(log.done, 1)
  assert.equal(log.stuck.length, 0)
})

// ---- 1 か所に決めた定数 ---------------------------------------------------------
test('WS_SESSION_ENDED は shared/vocab の 4001 1 か所。server/ws.ts と BoardPage.tsx は数を書かず、そこから読む', () => {
  assert.equal(WS_SESSION_ENDED, 4001)
  for (const rel of ['../src/ws.ts', '../../client/src/pages/BoardPage.tsx']) {
    const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
    assert.ok(!/\b4001\b/.test(src), `${rel} に 4001 が直に書かれている`)
    assert.ok(/WS_SESSION_ENDED/.test(src), `${rel} が WS_SESSION_ENDED を使っていない`)
    assert.ok(/shared\/vocab/.test(src), `${rel} が shared/vocab から読んでいない`)
  }
})

test('webHref の scheme は LINK_SCHEMES 1 か所(links.ts に http: https: を直に書かない)', () => {
  assert.deepEqual([...LINK_SCHEMES], ['http:', 'https:'])
  const src = readFileSync(fileURLToPath(new URL('../../shared/links.ts', import.meta.url)), 'utf8')
  assert.ok(!/['"]https?:['"]/.test(src), 'links.ts に scheme の文字列が直に書かれている')
  assert.ok(/LINK_SCHEMES/.test(src))
})

test('styles.css: 使わなくなった検査結果の selector(.result-row・data-result)は残っていない', () => {
  const css = readFileSync(fileURLToPath(new URL('../../client/src/styles.css', import.meta.url)), 'utf8')
  assert.ok(!css.includes('.result-row'))
  assert.ok(!css.includes('data-result'))
})

test('Landing: いつもログインの欄。文は「gembase と同じアカウントでログインします」で、オープンモード・users.json の文は無い', () => {
  const src = readFileSync(fileURLToPath(new URL('../../client/src/pages/Landing.tsx', import.meta.url)), 'utf8')
  assert.ok(src.includes('gembase と同じアカウントでログインします'))
  assert.ok(!src.includes('オープンモード'))
  assert.ok(!src.includes('users.json'))
})

// ---- syncBannerText(読み戻しが止まっているときの知らせ。③-A10) ----------------------
const healthy = { ok: true, lastPullOkAt: null, pullFailing: false, pullFailKind: null, requestFailing: false, requestFailKind: null }
const hhmm = (iso: string): string => {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

test('syncBannerText: 読めている・health を読めていないときは null(知らせない)', () => {
  assert.equal(syncBannerText(null), null)
  assert.equal(syncBannerText(undefined), null)
  assert.equal(syncBannerText({ ...healthy, lastPullOkAt: '2026-11-20T01:02:03.000Z' }), null)
})

test('syncBannerText: 失敗が始まっても、health の猶予(ok:false になるまで)の間は出さない。一時の失敗で脅さない', () => {
  assert.equal(syncBannerText({ ...healthy, pullFailing: true, pullFailKind: 'unavailable' }), null)
  assert.equal(syncBannerText({ ...healthy, requestFailing: true, requestFailKind: 'token' }), null)
})

test('BoardPage: 読み戻しの知らせは管理者のセッションだけが読む(依頼者・閲覧者には板の内部を見せない)', () => {
  const src = readFileSync(fileURLToPath(new URL('../../client/src/pages/BoardPage.tsx', import.meta.url)), 'utf8')
  assert.match(src, /user\.role !== 'admin'[\s\S]{0,80}return/)
  const api = readFileSync(fileURLToPath(new URL('../../client/src/api.ts', import.meta.url)), 'utf8')
  assert.ok(api.includes("fetch('/api/health/detail')"))
})

test('syncBannerText: 受付を読み戻せないときは最後の成功の時刻(HH:MM)つき。まだ一度も読めていなければ「まだ読めていません」', () => {
  const at = '2026-11-20T01:02:03.000Z'
  const text = syncBannerText({ ...healthy, ok: false, pullFailing: true, pullFailKind: 'token', lastPullOkAt: at })!
  assert.ok(text.includes('gembase と読み戻せていません'))
  assert.ok(text.includes(`最後の成功 ${hhmm(at)}`), text)
  assert.ok(syncBannerText({ ...healthy, ok: false, pullFailing: true, pullFailKind: 'unavailable' })!.includes('まだ読めていません'))
})

test('syncBannerText: 依頼の状態だけ読めないときは別の文。受付も読めないときは受付の文が先', () => {
  const only = syncBannerText({ ...healthy, ok: false, requestFailing: true, requestFailKind: 'token' })!
  assert.ok(only.includes('依頼の状態を読めていません'))
  const both = syncBannerText({ ...healthy, ok: false, pullFailing: true, requestFailing: true })!
  assert.ok(both.includes('gembase と読み戻せていません'))
})

// ---- 依頼フォームの提出の印(③-A12) --------------------------------------------------
test('newSubmissionId: サーバーが受け付ける形(英数・_・-、8〜64 文字)で、呼ぶたびに違う', () => {
  const ids = new Set(Array.from({ length: 50 }, () => newSubmissionId()))
  assert.equal(ids.size, 50)
  for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{8,64}$/)
})

test('networkFailureNote: 応答が届かなかった(fetch が投げた)ときだけ、受け付けられている可能性と再送の文を返す。サーバーの断り(ApiError)は null', () => {
  const note = networkFailureNote(new TypeError('Failed to fetch'))
  assert.ok(note && note.includes('受け付けられている場合があります') && note.includes('もう一度'), String(note))
  assert.equal(networkFailureNote(new ApiError(400, '工事名を入れてください')), null)
  assert.equal(networkFailureNote(new ApiError(401, 'x')), null)
  assert.equal(networkFailureNote(''), null)
})

test('RequestForm: 提出の印は送信のたびに作り直さず、成功して「続けて依頼する」までは同じ物を送る', () => {
  const src = readFileSync(fileURLToPath(new URL('../../client/src/pages/RequestForm.tsx', import.meta.url)), 'utf8')
  assert.ok(src.includes('submissionId: submission.current'), '送信の本文に提出の印を入れる')
  assert.ok(src.includes('initial?.id ?? newSubmissionId()'), '開いたときに 1 つ作る(再読み込みの前の印が残っていればそれ)')
  assert.ok(src.includes('submission.current = newSubmissionId()'), '続けて依頼するときだけ作り直す')
})

test('pickSubmissionId: 失敗した送信のあと、中身(欄・添付)が変わっていれば新しい印。変わっていなければ同じ印(再送は重ねない)。失敗がまだ無ければそのまま', () => {
  const form = { project: '試験工事', note: 'a' }
  const sig = formSignature(form, [{ id: 'u_1' }])
  assert.equal(pickSubmissionId('sub_current_01', null, sig), 'sub_current_01', '失敗が無ければそのまま')
  assert.equal(pickSubmissionId('sub_current_01', sig, sig), 'sub_current_01', '同じ中身の再送は同じ印')
  const edited = pickSubmissionId('sub_current_01', sig, formSignature({ ...form, note: 'b' }, [{ id: 'u_1' }]))
  assert.notEqual(edited, 'sub_current_01', '欄を直したら新しい印')
  assert.match(edited, /^[A-Za-z0-9_-]{8,64}$/)
  assert.notEqual(pickSubmissionId('sub_current_01', sig, formSignature(form, [{ id: 'u_1' }, { id: 'u_2' }])), 'sub_current_01', '添付を足したら新しい印')
  assert.notEqual(pickSubmissionId('sub_current_01', sig, formSignature(form, [])), 'sub_current_01', '添付を外したら新しい印')
})

function fakeStorage(): Storage & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: () => null,
    length: 0
  } as never
}

test('提出の印の覚え(③-A168): 送るときに sessionStorage へ印と中身を残し、再読み込みのあと同じ中身なら同じ印で送る。違う中身・部屋・壊れた値は使わない', () => {
  const st = fakeStorage()
  const sig = formSignature({ project: '試験工事' }, [])
  assert.equal(loadSubmissionMemo(st, 'b_room1'), null)
  saveSubmissionMemo(st, 'b_room1', { id: 'sub_first_0001', sig })
  // 再読み込み: 覚えを読み、失敗した中身として pickSubmissionId に渡す
  const memo = loadSubmissionMemo(st, 'b_room1')
  assert.deepEqual(memo, { id: 'sub_first_0001', sig })
  assert.equal(pickSubmissionId(memo!.id, memo!.sig, sig), 'sub_first_0001', '同じ中身は同じ印')
  assert.notEqual(pickSubmissionId(memo!.id, memo!.sig, formSignature({ project: '別' }, [])), 'sub_first_0001', '違う中身は新しい印')
  assert.equal(loadSubmissionMemo(st, 'b_other'), null, '別の部屋の印は使わない')
  clearSubmissionMemo(st, 'b_room1')
  assert.equal(loadSubmissionMemo(st, 'b_room1'), null, '成功したら忘れる')
  // 壊れた値・形の違う印は無視する(サーバーが断る形を送らない)
  st.setItem('qcb.submission.b_room1', '{oops')
  assert.equal(loadSubmissionMemo(st, 'b_room1'), null)
  st.setItem('qcb.submission.b_room1', JSON.stringify({ id: 'x y', sig }))
  assert.equal(loadSubmissionMemo(st, 'b_room1'), null)
})

test('提出の印の覚え(③-A168): storage が無い・読み書きで投げても、フォームは動く(例外を出さない)', () => {
  const boom = {
    getItem: () => {
      throw new Error('denied')
    },
    setItem: () => {
      throw new Error('denied')
    },
    removeItem: () => {
      throw new Error('denied')
    }
  } as unknown as Storage
  for (const st of [null, boom]) {
    assert.equal(loadSubmissionMemo(st, 'b_room1'), null)
    assert.doesNotThrow(() => saveSubmissionMemo(st, 'b_room1', { id: 'sub_first_0001', sig: 's' }))
    assert.doesNotThrow(() => clearSubmissionMemo(st, 'b_room1'))
  }
})

test('RequestForm(③-A168): 送る前に印を sessionStorage に残し、成功と「続けて依頼」で消す。読み書きは try の中', () => {
  const src = readFileSync(fileURLToPath(new URL('../../client/src/pages/RequestForm.tsx', import.meta.url)), 'utf8')
  assert.ok(src.includes('saveSubmissionMemo(sessionStore(), roomId, { id: submission.current, sig })'))
  assert.equal(src.split('clearSubmissionMemo(sessionStore(), roomId)').length - 1, 2, '成功と続けて依頼')
  assert.match(src, /try \{\s*return window\.sessionStorage/)
})

test('formSignature: 欄と添付の id・順が同じなら同じ、違えば違う(添付の見た目の名前や大きさは含めない)', () => {
  const f = { a: '1', b: '2' }
  assert.equal(formSignature(f, [{ id: 'u_1' }, { id: 'u_2' }]), formSignature({ ...f }, [{ id: 'u_1' }, { id: 'u_2' }]))
  assert.notEqual(formSignature(f, [{ id: 'u_1' }, { id: 'u_2' }]), formSignature(f, [{ id: 'u_2' }, { id: 'u_1' }]))
  assert.notEqual(formSignature(f, []), formSignature({ ...f, b: '3' }, []))
})

test('RequestForm: 失敗した送信の中身を覚え、直して送るときは pickSubmissionId で新しい印にする。成功・続けて依頼で忘れる', () => {
  const src = readFileSync(fileURLToPath(new URL('../../client/src/pages/RequestForm.tsx', import.meta.url)), 'utf8')
  assert.ok(src.includes('pickSubmissionId(submission.current, failedSig.current, sig)'))
  assert.ok(src.includes('failedSig.current = sig'), '失敗したら、そのときの中身を覚える')
  assert.ok(src.includes('failedSig.current = null'), '成功・続けて依頼で忘れる')
})

test('BoardPage: 依頼者(管理者でない人)が /b/<id> を開いたら、接続を始めず「依頼フォームから出してください」を出す', () => {
  const src = readFileSync(fileURLToPath(new URL('../../client/src/pages/BoardPage.tsx', import.meta.url)), 'utf8')
  assert.ok(src.includes('依頼フォームから出してください'))
  assert.match(src, /if \(user\.role !== 'admin'\) \{?\s*return/)
  // 部屋の一覧・設定を読む effect も管理者だけ(依頼者は 403 を受けない)
  const effects = src.split('useEffect(').filter((e) => e.includes('listRooms()') || e.includes('fetchBoardConfig()'))
  assert.equal(effects.length, 2)
  for (const e of effects) assert.ok(e.includes("user.role !== 'admin'"), e.slice(0, 80))
})

// ---- adminBannerLines(管理者の画面の知らせ。③-A08・A10 follow-up) -------------------------------
const calm = {
  degraded: false,
  roomStore: { failed: [], persistFailures: 0, persistFailing: false },
  sync: { ok: true, lastPullOkAt: null, pullFailing: false, pullFailKind: null, requestFailing: false, requestFailKind: null }
}

test('adminBannerLines: 何も無ければ空・読めていない(null)ときも空', () => {
  assert.deepEqual(adminBannerLines(null), [])
  assert.deepEqual(adminBannerLines(calm), [])
})

test('adminBannerLines: 壊れて開けない部屋(再起動まで閉じたまま・写しの名前・戻し方)と、読めないだけの部屋は別の文', () => {
  const lines = adminBannerLines({
    ...calm,
    degraded: true,
    roomStore: { ...calm.roomStore, failed: [{ id: 'b_abc', kind: 'corrupt', reason: 'RangeError', quarantine: 'b_abc.yjs.corrupt-0123456789ab' }, { id: 'b_def', kind: 'unreadable', reason: 'Error (EPERM)', quarantine: '' }] }
  })
  assert.equal(lines.length, 2)
  assert.ok(lines[0]!.includes('b_abc') && lines[0]!.includes('壊れて') && lines[0]!.includes('再起動') && lines[0]!.includes('b_abc.yjs.corrupt-0123456789ab') && lines[0]!.includes('deploy.md'), lines[0])
  assert.ok(lines[1]!.includes('b_def') && lines[1]!.includes('読めません') && lines[1]!.includes('EPERM') && !lines[1]!.includes('再起動'), lines[1])
})

test('adminBannerLines: 保存の失敗は、残っていない可能性と回数。失敗が過去のもの(persistFailing でない)なら出さない', () => {
  const now = adminBannerLines({ ...calm, degraded: true, roomStore: { ...calm.roomStore, persistFailing: true, persistFailures: 3 } })
  assert.equal(now.length, 1)
  assert.ok(now[0]!.includes('保存に失敗') && now[0]!.includes('3 回'), now[0])
  assert.deepEqual(adminBannerLines({ ...calm, roomStore: { ...calm.roomStore, persistFailures: 3 } }), [])
})

test('adminBannerLines: gembase の読み戻しは猶予(sync.ok:false)を過ぎてから。3 種の文は重ねて出る', () => {
  const sync = { ok: false, lastPullOkAt: null, pullFailing: true, pullFailKind: 'token', requestFailing: false, requestFailKind: null }
  const lines = adminBannerLines({
    degraded: true,
    roomStore: { failed: [{ id: 'b_abc', kind: 'corrupt', reason: 'x', quarantine: 'q' }], persistFailures: 1, persistFailing: true },
    sync
  })
  assert.equal(lines.length, 3)
  assert.ok(lines[2]!.includes('gembase と読み戻せていません'))
  assert.deepEqual(adminBannerLines({ ...calm, sync: { ...sync, ok: true } }), [])
})

test('adminBannerLines: 定期バックアップが長く成功していなければ 1 文(直近が失敗ならその種類)。degraded でなければ出さない(③-A56)', () => {
  const okAt = '2026-11-20T03:00:00.000Z'
  const failed = { at: '2026-11-23T03:00:00.000Z', ok: false, errorName: 'ENOSPC' }
  const lines = adminBannerLines({ ...calm, degraded: true, backup: { degraded: true, lastBackup: failed, lastOkAt: okAt } })
  assert.equal(lines.length, 1)
  assert.ok(lines[0]!.includes('バックアップ') && lines[0]!.includes('最後の成功') && lines[0]!.includes('ENOSPC'), lines[0])
  const never = adminBannerLines({ ...calm, degraded: true, backup: { degraded: true, lastBackup: null, lastOkAt: null } })
  assert.ok(never[0]!.includes('まだ成功していません'), never[0])
  assert.deepEqual(adminBannerLines({ ...calm, backup: { degraded: false, lastBackup: failed, lastOkAt: okAt } }), [])
})

test('uploadFailureMessage: 429 はサーバーの文に待ち時間(Retry-After)を添える。413・その他はサーバーの文か状態(③-A51 follow-up)', () => {
  assert.equal(uploadFailureMessage(429, '45', '上限を超えました'), '上限を超えました(あと約 45 秒で再開できます)')
  assert.equal(uploadFailureMessage(429, '1500', '上限を超えました'), '上限を超えました(あと約 25 分で再開できます)')
  assert.equal(uploadFailureMessage(429, '3599', '上限を超えました'), '上限を超えました(あと約 60 分で再開できます)')
  assert.equal(uploadFailureMessage(429, '7300', '上限を超えました'), '上限を超えました(あと約 3 時間で再開できます)')
  assert.equal(uploadFailureMessage(429, null, '上限を超えました'), '上限を超えました')
  assert.equal(uploadFailureMessage(429, 'abc', null), 'アップロードの上限を超えました')
  assert.equal(uploadFailureMessage(413, null, null), '画像が大きすぎます')
  assert.equal(uploadFailureMessage(415, null, 'この形式は受け付けません'), 'この形式は受け付けません')
  assert.equal(uploadFailureMessage(500, null, null), 'アップロードに失敗しました(500)')
})

test('missingAttachmentIds: 添付が失われたという断り(ApiError.missing)の id だけを返す。それ以外の失敗は空', () => {
  assert.deepEqual(missingAttachmentIds(new ApiError(400, 'ファイルが失われました。もう一度添付してください', [], ['u_a', 'u_b'])), ['u_a', 'u_b'])
  assert.deepEqual(missingAttachmentIds(new ApiError(400, 'x', ['不足'])), [])
  assert.deepEqual(missingAttachmentIds(new TypeError('Failed to fetch')), [])
  assert.deepEqual(missingAttachmentIds(undefined), [])
})

test('docs/deploy.md: 壊れたボードが再起動まで閉じたままであることと、戻し方(控え・写し・バックアップ)を書いてある', () => {
  const doc = readFileSync(fileURLToPath(new URL('../../docs/deploy.md', import.meta.url)), 'utf8')
  assert.ok(doc.includes('壊れたボード'))
  assert.ok(doc.includes('再起動するまで'))
  assert.ok(doc.includes('.yjs.bak') && doc.includes('.corrupt-') && doc.includes('backups'))
})

test('resumeAttachNote(③-A168): 前の送信の覚えが残っていて(再読み込み)、添付がある依頼にだけ、送る前に統括へ確認するよう出す', () => {
  assert.equal(resumeAttachNote(false, 3), '', '覚えが無ければ出さない')
  assert.equal(resumeAttachNote(true, 0), '', '添付が無ければ同じ印で送れるので出さない')
  const note = resumeAttachNote(true, 2)
  assert.match(note, /統括/)
  assert.match(note, /添付/)
  assert.match(note, /確認/)
})

test('RequestForm(③-A168): 添付つきで再読み込みした送り直しの注意を出し、続けて依頼で消す', () => {
  const src = readFileSync(fileURLToPath(new URL('../../client/src/pages/RequestForm.tsx', import.meta.url)), 'utf8')
  assert.ok(src.includes('resumeAttachNote('))
  assert.ok(src.includes('data-testid="form-resume-note"'))
  assert.ok(src.includes('setResumed(false)'), '続けて依頼で消す')
})
