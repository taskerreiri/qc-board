/**
 * 図面ボードの画面まわりの純粋な判定(③-A58 以降)。React・DOM には触れず、client/src の関数を直接試す。
 * 画面の振る舞い(接続が切れたらログインへ戻る・確認の出方・390px 幅の収まり)は scripts/e2e-sync.mjs が見る。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OFFLINE_NOTE, removeCardsMessage, requestCardsToRemove, sessionCheckDue, uploadFailureMessage } from '../../client/src/cardView'
import { PENDING_STUCK_MS, needsAction, syncFlag } from '../../client/src/cardView'
import { attachProgressLabel } from '../../client/src/cardView'
import { MAX_PDF_PAGES, emptyReport, importNoteLines, needsLogin, pagesToImport } from '../../client/src/canvas/importReport'
import { WS_SESSION_ENDED, type SyncState } from '../../shared/vocab'

test('sessionCheckDue: 4001 以外で 2 回続けて切れたら確かめる。1 回の瞬断・4001(別経路)では確かめない(③-A58)', () => {
  assert.equal(sessionCheckDue(1006, 1), false)
  assert.equal(sessionCheckDue(1006, 2), true)
  assert.equal(sessionCheckDue(undefined, 3), true, 'close コードが無い切れも数える')
  assert.equal(sessionCheckDue(WS_SESSION_ENDED, 5), false)
})

test('OFFLINE_NOTE: 切れている間の変更は保存されないと伝える(③-A58)', () => {
  assert.match(OFFLINE_NOTE, /保存されません/)
})

test('requestCardsToRemove: 依頼カードで、ロックされていない物だけ数える(③-A60)', () => {
  const byId = new Map<string, { type: string; locked?: boolean }>([
    ['a', { type: 'request-card' }],
    ['b', { type: 'request-card', locked: true }],
    ['c', { type: 'note' }],
    ['d', { type: 'request-card' }]
  ])
  assert.equal(requestCardsToRemove(['a', 'b', 'c', 'd', 'zz'], byId), 2)
  assert.equal(requestCardsToRemove(['c'], byId), 0)
  assert.match(removeCardsMessage(3), /^3 枚の依頼カード/)
})

test('importNoteLines: 取り込めなかったファイルと理由・飛ばしたファイル名を出す。何も無ければ空(③-A64)', () => {
  assert.deepEqual(importNoteLines(emptyReport()), [])
  assert.deepEqual(importNoteLines({ placed: 3, skipped: [], failures: [] }), [], '全部取り込めたなら何も言わない')
  const lines = importNoteLines({
    placed: 1,
    skipped: ['a.txt', 'b.docx'],
    failures: [{ name: 'x.svg', reason: 'この形式は受け付けません(png/jpeg/gif/webp のみ)', status: 415 }]
  })
  assert.deepEqual(lines, ['1 件のファイルを取り込めませんでした(1 件は取り込めました)', '「x.svg」: この形式は受け付けません(png/jpeg/gif/webp のみ)', '画像・PDF 以外は取り込めません: 「a.txt」、「b.docx」'])
  assert.equal(importNoteLines({ placed: 0, skipped: [], failures: [{ name: 'y.png', reason: '通信に失敗しました' }] })[0], '1 件のファイルを取り込めませんでした', '1 件も置けなければ「N 件は取り込めました」は付けない')
})

test('importNoteLines: 多いときは 5 件まで並べて「ほか N 件」(③-A64)', () => {
  const failures = Array.from({ length: 7 }, (_, i) => ({ name: `f${i}.png`, reason: 'r' }))
  const lines = importNoteLines({ placed: 0, skipped: [], failures })
  assert.equal(lines.length, 1 + 5 + 1)
  assert.equal(lines.at(-1), 'ほか 2 件')
  const skipped = importNoteLines({ placed: 0, skipped: Array.from({ length: 8 }, (_, i) => `s${i}.txt`), failures: [] })
  assert.match(skipped[0]!, /ほか 3 件$/)
})

test('needsLogin: 401 の失敗があるときだけ、入り直しの案内を出す(③-A64)', () => {
  assert.equal(needsLogin({ placed: 0, skipped: [], failures: [{ name: 'a', reason: 'r', status: 401 }] }), true)
  assert.equal(needsLogin({ placed: 0, skipped: [], failures: [{ name: 'a', reason: 'r', status: 415 }] }), false)
})

test('uploadFailureMessage: 401 はログインが切れたと伝える(③-A64)', () => {
  assert.match(uploadFailureMessage(401, null, null), /ログイン/)
})

test('pagesToImport: 上限を超えた PDF は先頭の上限までで、超えたことを返す(12 ページ → 10 ページ・切り捨てあり)(③-A65)', () => {
  assert.equal(MAX_PDF_PAGES, 10)
  assert.deepEqual(pagesToImport(12), { count: 10, total: 12, truncated: true })
  assert.deepEqual(pagesToImport(10), { count: 10, total: 10, truncated: false })
  assert.deepEqual(pagesToImport(3), { count: 3, total: 3, truncated: false })
  assert.deepEqual(pagesToImport(12, 20), { count: 12, total: 12, truncated: false }, '上限は引数で変えられる')
})

test('importNoteLines: 切り捨てた PDF は「全 N ページのうち先頭 M ページだけ」と出す。取り込めた物だけでも知らせる(③-A65)', () => {
  const lines = importNoteLines({ placed: 10, skipped: [], failures: [], truncated: [{ name: '図面.pdf', imported: 10, total: 12 }] })
  assert.deepEqual(lines, ['「図面.pdf」は全 12 ページのうち先頭 10 ページだけ取り込みました'])
})

test('attachProgressLabel: 変換中・上げている最中(2/5)・失敗の枚数を出す。何もしていなければ null(③-A66)', () => {
  assert.equal(attachProgressLabel(null), null)
  assert.equal(attachProgressLabel({ phase: 'convert', done: 0, total: 0, failed: 0 }), '図面を準備しています…')
  assert.equal(attachProgressLabel({ phase: 'upload', done: 2, total: 5, failed: 0 }), '図面を上げています(2/5)')
  assert.equal(attachProgressLabel({ phase: 'upload', done: 3, total: 5, failed: 1 }), '図面を上げています(3/5・失敗 1 枚)')
})

test('syncFlag: エラーは error、下書き・旧番号は warn、送信待ち・更新待ちは pending、同期済みは null(③-A67)', () => {
  const f = (syncState: SyncState) => syncFlag({ syncState, syncError: '' })
  assert.equal(f('エラー'), 'error')
  assert.equal(f('下書き'), 'warn')
  assert.equal(f('旧番号'), 'warn')
  assert.equal(f('送信待ち'), 'pending')
  assert.equal(f('更新待ち'), 'pending')
  assert.equal(f(''), null)
  assert.equal(syncFlag({ syncState: '', syncError: '仕分け後は朝の画面で直してください' }), null, '同期済みで理由だけある(札は出る)カードは印にしない')
})

test('needsAction: 要対応はエラーと、長く送れていない送信待ち・更新待ち。下書き・旧番号と、待ち始めたばかりの物は数えない。外したカードも数えない(③-A67 follow-up)', () => {
  const now = 10 * 60_000
  const c = (syncState: SyncState, updatedAt = now, archived = false) => ({ syncState, archived, updatedAt })
  assert.equal(needsAction(c('エラー'), now), true)
  assert.equal(needsAction(c('送信待ち', now - PENDING_STUCK_MS - 1), now), true, '長く送れていない送信待ち')
  assert.equal(needsAction(c('更新待ち', now - PENDING_STUCK_MS - 1), now), true)
  assert.equal(needsAction(c('送信待ち', now - 1000), now), false, '待ち始めたばかり')
  assert.equal(needsAction(c('下書き', 0), now), false, '下書きは人が入力中・送信前なので数えない')
  assert.equal(needsAction(c('旧番号', 0), now), false)
  assert.equal(needsAction(c(''), now), false)
  assert.equal(needsAction(c('エラー', now, true), now), false)
})

test('syncFlag: 印は色だけで区別しない(エラーは !、下書き・旧番号は ?、待ちは字なしの点線)(③-A67 follow-up)', async () => {
  const { FLAG_GLYPH } = await import('../../client/src/cardView')
  assert.equal(FLAG_GLYPH.error, '!')
  assert.equal(FLAG_GLYPH.warn, '?')
  assert.equal(FLAG_GLYPH.pending, '')
})

test('addFiles: 接続が切れている(読み取り専用)間は、どのファイルも置けたことにせず、理由つきで知らせる(③-A64 follow-up)', async () => {
  const { addFiles } = await import('../../client/src/canvas/useImageImport')
  const editor = { isReadonly: () => true } as unknown as Parameters<typeof addFiles>[0]
  const report = await addFiles(editor, [new File(['x'], 'a.png', { type: 'image/png' }), new File(['y'], 'b.pdf', { type: 'application/pdf' })], { x: 0, y: 0 })
  assert.equal(report.placed, 0)
  assert.deepEqual(report.failures.map((f) => f.name), ['a.png', 'b.pdf'])
  assert.match(report.failures[0]!.reason, /編集できません/)
  assert.ok(importNoteLines(report).length > 0)
})

test('CUT_CARD_NOTE: 切り取れない理由と代わりの操作(Delete)を言う(③-A60 follow-up)', async () => {
  const { CUT_CARD_NOTE, OFFLINE_PANEL_HINT } = await import('../../client/src/cardView')
  assert.match(CUT_CARD_NOTE, /切り取れません/)
  assert.match(CUT_CARD_NOTE, /Delete/)
  assert.match(OFFLINE_PANEL_HINT, /保存されません/)
})

test('uploadImage: 止まった PUT は timeoutMs で切って失敗にする。呼び出し側の中止(signal)も、止まった PUT を切る(③-A66 follow-up)', async () => {
  const { uploadImage, UploadAbortedError } = await import('../../client/src/api')
  const real = globalThis.fetch
  // 応答が返らない fetch。signal が中止されたら、その理由で失敗する
  globalThis.fetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new Error('aborted')))
    })) as typeof fetch
  try {
    const file = new File(['x'], 'a.png', { type: 'image/png' })
    const t0 = Date.now()
    await assert.rejects(uploadImage(file, { timeoutMs: 30 }), /秒以内に終わりませんでした|終わりませんでした/)
    assert.ok(Date.now() - t0 < 2000, 'timeoutMs で切れる')
    const ctl = new AbortController()
    const p = uploadImage(file, { timeoutMs: 60_000, signal: ctl.signal })
    setTimeout(() => ctl.abort(), 10)
    await assert.rejects(p, (e) => e instanceof UploadAbortedError)
    const pre = new AbortController()
    pre.abort()
    await assert.rejects(uploadImage(file, { signal: pre.signal }), (e) => e instanceof UploadAbortedError)
  } finally {
    globalThis.fetch = real
  }
})
