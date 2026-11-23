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

/** fetch を差し替えて fn を走らせる(応答は状態と本文) */
async function withFetch<T>(reply: (url: string) => { status: number; body?: unknown } | Error, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch
  globalThis.fetch = (async (url: unknown) => {
    const r = reply(String(url))
    if (r instanceof Error) throw r
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  try {
    return await fn()
  } finally {
    globalThis.fetch = real
  }
}

test('loadFailure: ApiError は status ごと渡し(401 はログインのリンクが付く)、文が状態番号だけなら何を読めなかったかを添える。網断は日本語の文(③-A141)', async () => {
  const { ApiError } = await import('../../client/src/api')
  const { loadFailure } = await import('../../client/src/cardView')
  const e401 = new ApiError(401, 'ログインが必要です')
  assert.equal(loadFailure('変更履歴', e401), e401)
  const e500 = loadFailure('変更履歴', new ApiError(500, '500'))
  assert.ok(e500 instanceof ApiError && e500.status === 500)
  assert.equal(e500.message, '変更履歴を読めませんでした(500)')
  const net = loadFailure('版の一覧', new TypeError('Failed to fetch'))
  assert.match(net.message, /^版の一覧を読めませんでした/)
  assert.doesNotMatch(net.message, /fetch/i)
})

test('履歴・版・雛形・ボード一覧・ログアウトの失敗は握りつぶさず、ApiError(status つき)で届く(③-A141・A142)', async () => {
  const api = await import('../../client/src/api')
  await withFetch(() => ({ status: 401, body: { error: 'ログインが必要です' } }), async () => {
    for (const call of [() => api.fetchHistory('b_x', 's_1'), () => api.listVersions('b_x'), () => api.listTemplates(), () => api.listRooms(), () => api.logout()]) {
      await assert.rejects(call(), (e) => e instanceof api.ApiError && e.status === 401 && e.message === 'ログインが必要です')
    }
  })
  await withFetch(() => ({ status: 500 }), async () => {
    await assert.rejects(api.listRooms(), (e) => e instanceof api.ApiError && e.status === 500)
  })
})

test('ソース(③-A141・A142): 履歴・版・雛形の取得失敗を空の一覧にしない。入り口の画面は ErrorNote を使い、ログアウトの失敗を握る', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const read = (p: string) => readFileSync(fileURLToPath(new URL(`../../client/src/${p}`, import.meta.url)), 'utf8')
  assert.equal(/catch\(\(\) => set(History|List|Custom)\(\[\]\)\)/.test(read('panel/CardEditor.tsx') + read('canvas/VersionsMenu.tsx') + read('canvas/TemplateMenu.tsx')), false)
  for (const f of ['panel/CardEditor.tsx', 'canvas/VersionsMenu.tsx', 'canvas/TemplateMenu.tsx']) assert.ok(read(f).includes('<ErrorNote'), f)
  const landing = read('pages/Landing.tsx')
  assert.ok(landing.includes('<ErrorNote error={error} />'))
  assert.equal(landing.includes('<p className="error">'), false)
  assert.match(landing, /try \{\s*await logout\(\)/)
  assert.equal(/\.catch\(\(\) => undefined\)\s*\.finally\(\(\) => setChecked/.test(landing), false, 'me() の失敗を握りつぶさない')
})

test('uploadImage: 失敗はサーバーの文をそのまま使う(415 の「この形式は受け付けません」)。文が無ければ状態つきの日本語(③-A143)', async () => {
  const { uploadImage, ApiError } = await import('../../client/src/api')
  const file = new File(['x'], 'a.heic', { type: 'image/heic' })
  await withFetch(() => ({ status: 415, body: { error: 'この形式は受け付けません(PNG/JPEG/GIF/WebP のみ)' } }), async () => {
    await assert.rejects(uploadImage(file), (e) => e instanceof ApiError && e.status === 415 && e.message === 'この形式は受け付けません(PNG/JPEG/GIF/WebP のみ)')
  })
  await withFetch(() => ({ status: 502 }), async () => {
    await assert.rejects(uploadImage(file), (e) => e instanceof ApiError && e.status === 502 && e.message === 'アップロードに失敗しました(502)')
  })
})

async function readClient(p: string): Promise<string> {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  return readFileSync(fileURLToPath(new URL(`../../client/src/${p}`, import.meta.url)), 'utf8')
}

test('CSS(③-A144): 指での操作(pointer: coarse)では .btn・.link・.chip が 44px 以上、.swatch は当たりを 44px に広げる', async () => {
  const css = await readClient('styles.css')
  const coarse = css.slice(css.indexOf('@media (pointer: coarse)'))
  assert.ok(coarse.length > 0, '@media (pointer: coarse) がある')
  assert.match(coarse, /\.btn, \.link, \.chip \{ min-height: 44px; min-width: 44px; \}/)
  assert.match(coarse, /\.swatch::after \{[^}]*inset: -11px/)
})

test('CSS・ソース(③-A145): つまみに touch-action:none と広い当たり。ドロワー・列幅の両方が pointercancel でも監視を外す', async () => {
  const css = await readClient('styles.css')
  assert.match(css, /\.app__drawer-handle, \.grid__resizer \{ touch-action: none; \}/)
  assert.match(css, /\(pointer: coarse\)[\s\S]*\.app__drawer-handle \{ top: -12px; height: 24px; \}/)
  assert.match(css, /\(pointer: coarse\)[\s\S]*\.grid__resizer \{ right: -12px; width: 24px; \}/)
  for (const f of ['pages/BoardPage.tsx', 'panel/RequestSheet.tsx']) {
    const src = await readClient(f)
    assert.ok(src.includes("window.addEventListener('pointercancel', up)"), `${f}: pointercancel を聞く`)
    assert.ok(src.includes("window.removeEventListener('pointercancel', up)"), `${f}: 終わったら外す`)
  }
})

test('CSS(③-A146): 入り口 .landing は中でスクロールでき、中央寄せは margin:auto(grid の place-items ではない)', async () => {
  const css = await readClient('styles.css')
  assert.match(css, /^\.landing \{[^}]*overflow: auto;[^}]*\}/m)
  assert.match(css, /^\.landing > \* \{ margin: auto;/m)
  assert.doesNotMatch(css.match(/^\.landing \{[^}]*\}/m)![0], /place-items/)
})

test('useToday(③-A147): 次の 0 時に日付を知らせ、そのあとも毎日知らせる。止めたら知らせない', async () => {
  const { msUntilNextDay, watchToday } = await import('../../client/src/useToday')
  assert.equal(msUntilNextDay(new Date(2026, 10, 23, 23, 59, 30)), 31_000)
  assert.equal(msUntilNextDay(new Date(2026, 10, 24, 0, 0, 0)), 86_400_000 + 1000)
  // 偽の時計: 進めた分だけ now が進み、期限が来たタイマーを順に走らせる
  let t = new Date(2026, 10, 23, 23, 59, 30).getTime()
  const timers: Array<{ at: number; fn: () => void; alive: boolean }> = []
  const clock = {
    now: () => new Date(t),
    setTimeout: (fn: () => void, ms: number) => {
      const h = { at: t + ms, fn, alive: true }
      timers.push(h)
      return h
    },
    clearTimeout: (h: unknown) => void ((h as { alive: boolean }).alive = false)
  }
  const advance = (ms: number) => {
    const end = t + ms
    for (;;) {
      const next = timers.filter((x) => x.alive && x.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!next) break
      next.alive = false
      t = next.at
      next.fn()
    }
    t = end
  }
  const seen: string[] = []
  const stop = watchToday((d) => seen.push(d), clock)
  advance(29_000)
  assert.deepEqual(seen, [], '0 時の前は知らせない')
  advance(2_000)
  assert.deepEqual(seen, ['2026-11-24'], '0 時をまたぐと新しい日付')
  advance(86_400_000)
  assert.deepEqual(seen, ['2026-11-24', '2026-11-25'], '翌日も')
  stop()
  advance(3 * 86_400_000)
  assert.equal(seen.length, 2, '止めたあとは知らせない')
})

test('RequestSheet(③-A147): today は useToday() から取る(描画のたびの todayString() ではない)', async () => {
  const src = await readClient('panel/RequestSheet.tsx')
  assert.match(src, /const today = useToday\(\)/)
  assert.doesNotMatch(src, /const today = todayString\(\)/)
})

test('deepLinkStep(③-A149): 同期が済むまで何も言わない。無ければ待ち、形が不正なら即「無い」。「無い」と言ったあとに届いたカードは選ぶ', async () => {
  const { deepLinkStep } = await import('../../client/src/cardView')
  const base = { requested: true, online: true, cardId: 's_1', card: null, settled: false, notice: 'none' as const, acted: false }
  assert.equal(deepLinkStep({ ...base, online: false }), 'idle', '同期の前は言わない')
  assert.equal(deepLinkStep({ ...base, requested: false }), 'idle')
  assert.equal(deepLinkStep(base), 'wait', '形が合って無い: 少し待つ')
  assert.equal(deepLinkStep({ ...base, cardId: null }), 'missing', '形が不正は待たない')
  assert.equal(deepLinkStep({ ...base, card: { archived: false } }), 'select')
  assert.equal(deepLinkStep({ ...base, card: { archived: true } }), 'archived')
  // 「見つかりません」を出したあと
  const after = { ...base, settled: true, notice: 'missing' as const }
  assert.equal(deepLinkStep(after), 'idle', '届かないあいだは何もしない')
  assert.equal(deepLinkStep({ ...after, card: { archived: false } }), 'select', '遅れて届いたカードを選ぶ')
  assert.equal(deepLinkStep({ ...after, card: { archived: true } }), 'archived')
  // 知らせが出てから利用者が選んだ・触った・動かしたなら、遅れて届いたカードで奪わない
  assert.equal(deepLinkStep({ ...after, acted: true, card: { archived: false } }), 'idle')
  assert.equal(deepLinkStep({ ...after, acted: true, card: { archived: true } }), 'idle')
  // 選んだあとは 1 回だけ(利用者が動かした画面を引き戻さない)
  assert.equal(deepLinkStep({ ...base, settled: true, card: { archived: false } }), 'idle')
  assert.equal(deepLinkStep({ ...base, settled: true, notice: 'archived', card: { archived: true } }), 'idle')
})

test('BoardPage(③-A149): DeepLink は deepLinkStep で決める(online は最初の同期のあと)', async () => {
  const src = await readClient('pages/BoardPage.tsx')
  assert.ok(src.includes('deepLinkStep({ requested, online: snap.status === \'online\''))
  assert.ok(src.includes('acted: acted.current'), '知らせのあとの利用者の操作を見る')
  assert.ok(src.includes("addEventListener('pointerdown', mark, true)"))
  const editorSrc = await readClient('canvas/editor.ts')
  assert.match(editorSrc, /status === 'connected' && this\.provider\.synced\) this\.setLink\('online'\)/)
})

test('loadImageWithRetry(③-A150): 1 回目が失敗しても次で読めれば表示される。3 回再試行して駄目なら onFail。中止すると以後何もしない', async () => {
  const { loadImageWithRetry, IMAGE_RETRY_DELAYS_MS } = await import('../../client/src/canvas/useImage')
  type Img = { onload: (() => void) | null; onerror: (() => void) | null; src: string }
  const make = (outcomes: Array<'ok' | 'err'>) => {
    const timers: Array<{ fn: () => void; ms: number; alive: boolean }> = []
    const created: Img[] = []
    const deps = {
      create: () => {
        const el: Img = { onload: null, onerror: null, src: '' }
        const i = created.length
        created.push(el)
        Object.defineProperty(el, 'src', {
          set() {
            queueMicrotask(() => (outcomes[i] === 'ok' ? el.onload?.() : el.onerror?.()))
          }
        })
        return el
      },
      setTimeout: (fn: () => void, ms: number) => {
        const t = { fn, ms, alive: true }
        timers.push(t)
        return t
      },
      clearTimeout: (h: unknown) => void ((h as { alive: boolean }).alive = false)
    }
    const run = async () => {
      await Promise.resolve()
      await Promise.resolve()
      for (;;) {
        const t = timers.find((x) => x.alive)
        if (!t) return
        t.alive = false
        t.fn()
        await Promise.resolve()
        await Promise.resolve()
      }
    }
    return { deps, timers, created, run }
  }
  // 1 回目 503 → 2 回目 200
  let loaded = 0
  let failed = 0
  const a = make(['err', 'ok'])
  loadImageWithRetry('/api/uploads/u_1', a.deps, { onLoad: () => void loaded++, onFail: () => void failed++ })
  await a.run()
  assert.deepEqual([loaded, failed, a.created.length], [1, 0, 2])
  assert.equal(a.timers[0]!.ms, IMAGE_RETRY_DELAYS_MS[0])
  // 全部失敗: 最初 + 3 回の再試行で止まる
  loaded = 0
  const b = make(['err', 'err', 'err', 'err', 'ok'])
  loadImageWithRetry('/api/uploads/u_2', b.deps, { onLoad: () => void loaded++, onFail: () => void failed++ })
  await b.run()
  assert.deepEqual([loaded, failed, b.created.length], [0, 1, 4])
  assert.deepEqual(b.timers.map((t) => t.ms), IMAGE_RETRY_DELAYS_MS)
  // 中止
  failed = 0
  const c = make(['err', 'ok'])
  const cancel = loadImageWithRetry('/api/uploads/u_3', c.deps, { onLoad: () => void loaded++, onFail: () => void failed++ })
  await Promise.resolve()
  await Promise.resolve()
  cancel()
  await c.run()
  assert.deepEqual([loaded, failed, c.created.length], [0, 0, 1])
})

test('LruCache(③-A150): 上限を超えたら一番古い物を捨てる。読んだ物は新しい扱いになる', async () => {
  const { LruCache, IMAGE_CACHE_MAX } = await import('../../client/src/canvas/useImage')
  assert.ok(IMAGE_CACHE_MAX >= 20 && IMAGE_CACHE_MAX <= 200)
  const c = new LruCache<number>(3)
  c.set('a', 1)
  c.set('b', 2)
  c.set('c', 3)
  assert.equal(c.get('a'), 1) // a が新しくなる
  c.set('d', 4) // 一番古い b が捨てられる
  assert.equal(c.get('b'), undefined)
  assert.deepEqual(['a', 'c', 'd'].map((k) => c.get(k)), [1, 3, 4])
  assert.equal(c.size, 3)
  c.set('a', 10)
  assert.equal(c.size, 3)
  assert.equal(c.get('a'), 10)
})
