// 検査連絡票(様式-4)の実ブラウザ検証。既存の e2e-sync.mjs とは別ファイルにして
// 173 項目の並びと採番・アーカイブ件数に影響しないようにしている。
// 使い方: npm run test:slip-ui
// 副作用: PORT=3116 に一時サーバー、TEMP 配下に data。終了時に消す。
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'

const PORT = 3116
const BASE = `http://127.0.0.1:${PORT}`
const DATA = join(tmpdir(), 'qc-slipui-' + Date.now())
const USERS = join(DATA, 'users.json')
const PW = 'slipui-pw'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0
let fail = 0
const ok = (label, cond, detail = '') => {
  cond ? pass++ : fail++
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${label}${detail ? '  … ' + detail : ''}`)
}
const head = (s) => console.log('\n' + s)
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await sleep(120)
  }
  return null
}

mkdirSync(DATA, { recursive: true })
for (const [n, r] of [['山田', 'member'], ['佐藤', 'member']]) {
  spawnSync('node', ['scripts/add-user.mjs', n, PW, r], { env: { ...process.env, QC_USERS_FILE: USERS }, stdio: 'ignore' })
}

const srv = spawn('node', ['--import', 'tsx', 'server/src/index.ts'], {
  env: { ...process.env, PORT: String(PORT), QC_DATA_DIR: DATA, QC_USERS_FILE: USERS },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let srvLog = ''
srv.stdout.on('data', (d) => (srvLog += d))
srv.stderr.on('data', (d) => (srvLog += d))
let browser = null
const done = async (c) => {
  try { await browser?.close() } catch {}
  try { srv.kill() } catch {}
  try { rmSync(DATA, { recursive: true, force: true }) } catch {}
  process.exit(c)
}
process.on('uncaughtException', async (e) => { console.error(e); await done(1) })
process.on('unhandledRejection', async (e) => { console.error(e); await done(1) })

for (let i = 0; ; i++) {
  if (i > 160) { console.error('起動せず\n' + srvLog); await done(1) }
  try { if ((await fetch(`${BASE}/api/auth/mode`)).ok) break } catch {}
  await sleep(250)
}

browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] })
const errors = []
const login = async (name) => {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(`[${name}] ${e.message}`))
  await page.goto(`${BASE}/`)
  await page.fill('input[placeholder="例: 山田"]', name)
  await page.fill('input[type="password"]', PW)
  await page.click('button[type="submit"]')
  await page.waitForSelector('.rooms button')
  await page.click('.rooms button >> nth=0')
  await page.waitForFunction(() => !!window.__qcEditor)
  return page
}
const a = await login('山田')
const b = await login('佐藤')
await b.waitForFunction(() => document.querySelector('.dot--online') !== null)

const shapes = (p) => p.evaluate(() => window.__qcEditor.getShapes())
const board = a.locator('.board')
const box = await board.boundingBox()
const pt = (x, y) => [box.x + x, box.y + y]

// ---- ① ツールで作れること（makeDraft のフォールバック漏れ検出）------------
head('① 作成: ツールバー・ショートカット')
await a.keyboard.press('i')
ok('ショートカット i で連絡票ツールになる', (await a.evaluate(() => window.__qcEditor.getSnapshot().tool)) === 'inspection-slip')
await a.mouse.move(...pt(500, 300))
await a.mouse.down()
await a.mouse.move(...pt(900, 520), { steps: 6 })
await a.mouse.up()
const slip = await waitFor(async () => (await shapes(a)).find((s) => s.type === 'inspection-slip') || null)
ok('ドラッグで検査連絡票ができる（依頼カードにならない）', !!slip, slip ? slip.type : (await shapes(a)).map((s) => s.type).join(','))
ok('作成後は選択ツールに戻る', (await a.evaluate(() => window.__qcEditor.getSnapshot().tool)) === 'select')
const madeCard = (await shapes(a)).some((s) => s.type === 'request-card')
ok('依頼カードは作られていない', !madeCard)

const lines1 = (await shapes(a)).filter((s) => s.type === 'inspection-line')
ok('空の明細が 1 行添えられる', lines1.length === 1, `${lines1.length} 行`)
ok('明細行が連絡票を指す', lines1[0]?.slipId === slip.id)
ok('明細行は連絡票に重ならない位置に置かれる', lines1[0].x >= slip.x + slip.w)

// ---- ② 採番と同期 --------------------------------------------------------
head('② 採番と同期')
const numbered = await waitFor(async () => {
  const s = (await shapes(a)).find((x) => x.id === slip.id)
  return s && s.no ? s : null
}, 10000)
ok('サーバーが受付番号を採番する', !!numbered && /^QC4-\d{4}-\d{4}$/.test(numbered.no), numbered?.no)
ok('依頼カードとは別系列（QC4- で始まる）', numbered?.no?.startsWith('QC4-'), numbered?.no)
ok('連絡票が相手に届く', !!(await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id) ?? null, slip.id))))
ok('明細行も相手に届く', !!(await waitFor(() => b.evaluate((id) => window.__qcEditor.getShapes().some((s) => s.type === 'inspection-line' && s.slipId === id), slip.id))))

// ---- ③ 編集の同期と欠陥の重み合計 ----------------------------------------
head('③ 編集と欠陥の重み合計')
await a.evaluate((id) => window.__qcEditor.updateShape(id, { projectName: 'F4-橋梁工事', structure: '主桁', block: 'B1', place: '第2工場' }), slip.id)
ok('ヘッダの編集が相手に届く', !!(await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id)?.projectName === 'F4-橋梁工事', slip.id))))

const lineId = lines1[0].id
await a.evaluate((id) => window.__qcEditor.updateShape(id, { memberNo: 'F4-G1-A', d_CR: 1, d_UC: 2 }), lineId)
ok('明細の編集が相手に届く', !!(await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id)?.memberNo === 'F4-G1-A', lineId))))
const lineOnB = await b.evaluate((id) => window.__qcEditor.getShape(id), lineId)
ok('欠陥は 1 コードずつ別の欄に入る', lineOnB.d_CR === 1 && lineOnB.d_UC === 2 && lineOnB.d_SL === 0, `CR=${lineOnB.d_CR} UC=${lineOnB.d_UC} SL=${lineOnB.d_SL}`)

// 同時編集: A と B が同じ行の別コードを同時に入れても片方が消えない
await Promise.all([
  a.evaluate((id) => window.__qcEditor.updateShape(id, { d_AS: 1 }), lineId),
  b.evaluate((id) => window.__qcEditor.updateShape(id, { d_SP: 3 }), lineId),
])
await sleep(1200)
const merged = await a.evaluate((id) => window.__qcEditor.getShape(id), lineId)
ok('同じ行の別コードを同時入力しても両方残る', merged.d_AS === 1 && merged.d_SP === 3, `AS=${merged.d_AS} SP=${merged.d_SP}`)
// 重み: CR1(3.0) + UC2(1.0x2) + AS1(0.5) + SP3(0.5x3) = 3 + 2 + 0.5 + 1.5 = 7
ok('重み合計が正しい (CR1+UC2+AS1+SP3 = 7)', await a.evaluate((id) => {
  const s = window.__qcEditor.getShape(id)
  const w = { d_CR: 30, d_MISS: 30, d_UC: 10, d_SIZE: 10, d_OL: 10, d_BEAD: 10, d_BH: 10, d_AS: 5, d_SP: 5, d_SL: 5, d_KIZU: 1, d_OG: 1, d_ETC: 1 }
  let n = 0
  for (const k in w) n += w[k] * (s[k] || 0)
  return n / 10 === 7
}, lineId))

// ---- ④ 取消（物理削除しない）--------------------------------------------
head('④ 取消: 記録として残す')
await a.evaluate((id) => { const e = window.__qcEditor; e.select(id); e.deleteShapes([id]) }, lineId)
await sleep(600)
const afterLineDel = await a.evaluate((id) => window.__qcEditor.getShape(id), lineId)
ok('明細行は消えず取消になる', !!afterLineDel && afterLineDel.voided === true, afterLineDel ? `voided=${afterLineDel.voided}` : '消えた')

await a.evaluate((id) => { const e = window.__qcEditor; e.select(id); e.deleteShapes([id]) }, slip.id)
await sleep(600)
const afterSlipDel = await a.evaluate((id) => window.__qcEditor.getShape(id), slip.id)
ok('連絡票も消えず状態が取消になる', !!afterSlipDel && afterSlipDel.status === '取消', afterSlipDel ? afterSlipDel.status : '消えた')
ok('取消が相手にも届く', !!(await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id)?.status === '取消', slip.id))))

// ---- ⑤ コピー&貼り付けで親子の参照が張り替わる ---------------------------
head('⑤ 複製: 明細行が新しい連絡票を指す')
await a.evaluate(() => {
  const e = window.__qcEditor
  const s = e.createShape({ type: 'inspection-slip', x: 1400, y: 200, formType: '4', projectName: 'F4-複製元' })
  e.createShape({ type: 'inspection-line', slipId: s.id, order: 0, x: 1800, y: 200, memberNo: 'F4-COPY-A' })
  e.createShape({ type: 'inspection-line', slipId: s.id, order: 1, x: 1800, y: 320, memberNo: 'F4-COPY-B' })
  window.__srcSlip = s.id
})
await sleep(500)
const copied = await a.evaluate(() => {
  const e = window.__qcEditor
  const src = window.__srcSlip
  const ids = e.getShapes().filter((s) => s.id === src || s.slipId === src).map((s) => s.id)
  e.select(ids)
  const before = e.getShapes().length
  e.duplicate(ids)
  return { before, after: e.getShapes().length, srcSlip: src }
})
ok('3 図形が複製される', copied.after - copied.before === 3, `${copied.after - copied.before} 個`)
const refOk = await a.evaluate((src) => {
  const e = window.__qcEditor
  const slips = e.getShapes().filter((s) => s.type === 'inspection-slip' && s.projectName === 'F4-複製元')
  const newSlip = slips.find((s) => s.id !== src)
  if (!newSlip) return { ok: false, why: '複製された連絡票が見つからない' }
  const newLines = e.getShapes().filter((s) => s.type === 'inspection-line' && s.slipId === newSlip.id)
  const oldLines = e.getShapes().filter((s) => s.type === 'inspection-line' && s.slipId === src)
  return { ok: newLines.length === 2 && oldLines.length === 2, newLines: newLines.length, oldLines: oldLines.length, newNo: newSlip.no }
}, copied.srcSlip)
ok('複製した明細行は新しい連絡票を指す', refOk.ok, `新=${refOk.newLines} 行 / 元=${refOk.oldLines} 行`)

// ---- ⑥ 表示モード A/B -----------------------------------------------------
head('⑥ 表示モード: データは 1 つ、見せ方は利用者ごと')
const viewOf = (p) => p.evaluate(() => window.__qcEditor.getSnapshot().slipView)
const countAll = (p) => p.evaluate(() => window.__qcEditor.getShapes().length)
const countDrawn = (p) => p.evaluate(() => {
  const e = window.__qcEditor
  const v = e.getSnapshot().slipView
  return e.getShapes().filter((s) => !(v === 'A' && s.type === 'inspection-line' && s.slipId)).length
})

ok('既定は A（紙に忠実）', (await viewOf(a)) === 'A', await viewOf(a))
await a.waitForSelector('[data-testid="slip-view-toggle"]')
const allBefore = await countAll(a)
const drawnA = await countDrawn(a)
await a.click('[data-testid="slip-view-toggle"]')
await sleep(400)
ok('切り替えで B になる', (await viewOf(a)) === 'B', await viewOf(a))
const allAfter = await countAll(a)
const drawnB = await countDrawn(a)
ok('図形の数は変わらない（保存されるデータは同一）', allBefore === allAfter, `${allBefore} → ${allAfter}`)
ok('A では明細を単独で描かない / B では描く', drawnB > drawnA, `A=${drawnA} 個 / B=${drawnB} 個`)

// 相手には伝わらない（利用者ごとの設定）
ok('相手の表示モードは変わらない', (await viewOf(b)) === 'A', await viewOf(b))

// リロードしても保たれる
await a.reload()
await a.waitForFunction(() => !!window.__qcEditor)
await sleep(600)
ok('再読み込みしても保たれる', (await viewOf(a)) === 'B', await viewOf(a))

// 当たり判定も連動する（A では明細を掴めない）
await a.click('[data-testid="slip-view-toggle"]')
await sleep(400)
ok('A に戻せる', (await viewOf(a)) === 'A')
const pickA = await a.evaluate(() => {
  const e = window.__qcEditor
  const line = e.getShapes().find((s) => s.type === 'inspection-line' && s.slipId && !s.voided)
  if (!line) return 'no-line'
  const hit = e.shapeAt({ x: line.x + 10, y: line.y + 10 })
  return hit ? hit.type : 'none'
})
ok('A モードでは明細を単独で掴めない', pickA !== 'inspection-line', String(pickA))

// ---- ⑦ A モードの明細表と PNG 書き出し ------------------------------------
head('⑦ 明細表の描画と PNG 書き出し')
// 検証用に、明細を 3 行持つ連絡票を作る
const demo = await a.evaluate(() => {
  const e = window.__qcEditor
  const s = e.createShape({ type: 'inspection-slip', x: 200, y: 900, h: 260, formType: '4', projectName: 'F4-描画確認', structure: '主桁', block: 'B2', place: '第1工場', desiredDate: '2026-09-20', desiredTime: '09:00' })
  const rows = [
    { memberNo: 'F4-DRAW-1', inspectedLength: '3.5', judgment: '適合', d_KIZU: 1 },
    { memberNo: 'F4-DRAW-2', inspectedLength: '2.0', judgment: '不適合', d_CR: 1, d_UC: 2 },
    { memberNo: 'F4-DRAW-3', inspectedLength: '1.2', judgment: '未判定' },
  ]
  rows.forEach((r, i) => e.createShape({ type: 'inspection-line', slipId: s.id, order: i, x: 700, y: 900 + i * 110, ...r }))
  return s.id
})
await sleep(800)
await a.evaluate((id) => window.__qcEditor.zoomTo(id), demo)
await sleep(600)

// 行を直接クリックできること（shapeId を付けていないと連絡票に吸われる）。
// shapeAt() は矢印の吸着用の幾何判定で A モードの明細を意図的に除外するため、
// ここは Konva のヒットグラフを通る本物のクリックで測る
const rowScreen = await a.evaluate((id) => {
  const e = window.__qcEditor
  const rows = e.getShapes().filter((s) => s.type === 'inspection-line' && s.slipId === id).sort((x, y) => x.order - y.order)
  const slip = e.getShape(id)
  // 明細表の 2 行目の中央（ヘッダ 134 + 表ヘッダ 20 + 行 22 × 1 + 11）
  const p = e.pageToScreen({ x: slip.x + 60, y: slip.y + 134 + 20 + 22 + 11 })
  return { p, second: rows[1]?.id ?? '', slipId: id }
}, demo)
// ヘッダは連絡票、各行はその明細が選ばれること
for (const [label, dy, want] of [['ヘッダ', 60, 'inspection-slip'], ['行1', 165, 'F4-DRAW-1'], ['行2', 187, 'F4-DRAW-2'], ['行3', 209, 'F4-DRAW-3']]) {
  const q = await a.evaluate(([id, dy]) => {
    const e = window.__qcEditor
    const s = e.getShape(id)
    return e.pageToScreen({ x: s.x + 60, y: s.y + dy })
  }, [demo, dy])
  await a.mouse.click(box.x + q.x, box.y + q.y)
  await sleep(250)
  const cur = await a.evaluate(() => { const e = window.__qcEditor; const id = e.getSnapshot().selection[0]; const s = id ? e.getShape(id) : null; return s ? (s.memberNo || s.type) : 'なし' })
  ok(`A モードで ${label} をクリックすると ${want} が選ばれる`, cur === want, cur)
}
await a.mouse.click(box.x + rowScreen.p.x, box.y + rowScreen.p.y)
await sleep(400)
const sel = await a.evaluate(() => window.__qcEditor.getSnapshot().selection)
ok('A モードで明細表の行をクリックで選べる', sel.length === 1 && sel[0] !== rowScreen.slipId, `選択=${sel.length} 件`)
ok('選んだのは 2 行目である（order 順に並んでいる）', sel[0] === rowScreen.second, sel[0] === rowScreen.second ? '' : `選択=${sel[0]} 期待=${rowScreen.second}`)
ok('矢印の吸着先は連絡票のまま（明細には吸着しない）', await a.evaluate((id) => {
  const e = window.__qcEditor
  const slip = e.getShape(id)
  const hit = e.shapeAt({ x: slip.x + 60, y: slip.y + 134 + 20 + 22 + 11 })
  return hit?.type === 'inspection-slip'
}, demo))

// PNG 書き出しに明細表が含まれること（E2E では中身を検出できないので画像を保存して目視する）
const SHOT = process.env.SHOT_DIR || '.'
const [dl] = await Promise.all([a.waitForEvent('download'), a.evaluate(() => window.__qcExport('page'))])
const png = await dl.path()
const { readFileSync, copyFileSync, statSync } = await import('node:fs')
const sig = readFileSync(png).subarray(0, 8).toString('hex')
ok('PNG が書き出せる', sig === '89504e470d0a1a0a' && statSync(png).size > 2000, `${statSync(png).size} bytes`)
const shot = `${SHOT}/slip-a-mode.png`
copyFileSync(png, shot)
console.log(`      [目視用] A モードの書き出し: ${shot}`)

// ---- ⑧ 検索とミニマップ --------------------------------------------------
head('⑧ 検索')
await a.click('.board', { position: { x: 5, y: 5 } })
await a.keyboard.press('Control+f')
await a.fill('[data-testid="find-input"]', 'F4-COPY-A')
const hits = await waitFor(async () => {
  const t = await a.locator('[data-testid="find-count"]').textContent().catch(() => null)
  return t && t.trim() ? t.trim() : null
})
ok('明細の部材番号で検索できる', !!hits && !hits.startsWith('0'), String(hits))
await a.keyboard.press('Escape')

ok('JS エラーが出ていない', errors.length === 0, errors.slice(0, 3).join(' / '))

console.log(`\n結果: ${pass} 件成功 / ${fail} 件失敗`)
await done(fail === 0 ? 0 : 1)
