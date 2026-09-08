// 検査連絡票(様式-4)の実ブラウザ検証。既存の e2e-sync.mjs とは別ファイルにして
// 178 項目の並びと採番・アーカイブ件数に影響しないようにしている。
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
for (const [n, r] of [['山田', 'member'], ['佐藤', 'member'], ['閲覧', 'viewer']]) {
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

// ---- ⑧ サイドバーの編集フォーム ------------------------------------------
head('⑧ 編集フォーム: 連絡票・明細行')
const sel1 = async (p) => p.evaluate(() => window.__qcEditor.getSnapshot().selection[0] ?? null)
const shapeOf = (p, id) => p.evaluate((i) => window.__qcEditor.getShape(i), id)

await a.evaluate((id) => window.__qcEditor.select(id), demo)
await a.waitForSelector('[data-testid="slip-editor"]')
ok('連絡票を選ぶと連絡票のフォームが出る', await a.locator('[data-testid="slip-editor"]').isVisible())
ok('依頼カードのフォームは出ない（素キャストなら描画中に throw する）', (await a.locator('[data-testid="card-editor"]').count()) === 0)

// ヘッダの入力が図形と相手に届く
await a.fill('[data-testid="slip-editor"] [data-field="projectName"]', 'F4-フォーム入力')
ok('入力欄の編集が図形に入る', !!(await waitFor(async () => (await shapeOf(a, demo)).projectName === 'F4-フォーム入力')))
ok('入力欄の編集が相手にも届く', !!(await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id)?.projectName === 'F4-フォーム入力', demo))))

// 安全情報: 3 状態（未記入 / 良 / 否）
ok('安全情報は未記入から始まる', (await shapeOf(a, demo)).s_scaffold === '')
await a.click('[data-safety="s_scaffold:否"]')
ok('チップを押すと値が入る', !!(await waitFor(async () => (await shapeOf(a, demo)).s_scaffold === '否')))
ok('注意側を選ぶと警告が出る', await a.locator('[data-testid="safety-alerts"]').isVisible())
await a.click('[data-safety="s_scaffold:否"]')
ok('同じチップをもう一度押すと未記入に戻る', !!(await waitFor(async () => (await shapeOf(a, demo)).s_scaffold === '')))
ok('未記入に戻ると警告も消える', (await a.locator('[data-testid="safety-alerts"]').count()) === 0)
await a.click('[data-safety="s_changed:有"]')
await a.click('[data-safety="s_sheet:無"]')
const alertText = await waitFor(async () => (await a.locator('[data-testid="safety-alerts"]').textContent()) || null)
ok('状況変化ありで確認シート無しは組み合わせ警告も出る', (alertText || '').includes('添付されていません'), (alertText || '').slice(0, 40))
ok('記入数が数えられる', ((await a.locator('[data-testid="safety-filled"]').textContent()) || '').startsWith('2/7'))

// 押印: 1 回の更新で名前（検査員は検査実施日も）が入る
await a.click('[data-stamp="techBy"]')
ok('押印すると自分の名前が入る', !!(await waitFor(async () => (await shapeOf(a, demo)).techBy === '山田')))
const beforeStamp = await shapeOf(a, demo)
ok('検査実施日はまだ空', beforeStamp.inspectedAt === '', beforeStamp.inspectedAt)
await a.click('[data-stamp="qaInspector"]')
const stamped = await waitFor(async () => {
  const s = await shapeOf(a, demo)
  return s.qaInspector === '山田' ? s : null
})
ok('検査員の押印で検査実施日も同時に入る', !!stamped && /^\d{4}-\d{2}-\d{2}$/.test(stamped.inspectedAt), stamped?.inspectedAt)

// 締切（前日 11:00）は警告するが入力は止めない
await a.fill('[data-testid="slip-editor"] [data-field="desiredDate"]', '2020-01-06')
ok('締切を過ぎた希望日には警告が出る', !!(await waitFor(async () => (await a.locator('[data-testid="slip-deadline"]').count()) > 0)))
ok('警告が出ても値は入る（送信は止めない）', (await shapeOf(a, demo)).desiredDate === '2020-01-06')

// 明細の追加。表に収まらない行は「+N 行」と省略されてしまうので、
// 高さが足りなくなったら連絡票が自動で伸びること（＝行が隠れないこと）まで見る
const nLines = (p) => p.evaluate((id) => window.__qcEditor.getShapes().filter((s) => s.slipId === id).length, demo)
// A モードの表の寸法（ShapeView / useCards と同じ値）
const capacityOf = (h) => Math.floor((h - 134 - 16 - 20) / 22)
const linesBefore = await nLines(a)
const hBefore = (await shapeOf(a, demo)).h
await a.click('[data-testid="add-line"]')
await sleep(400)
const linesAfter = await nLines(a)
ok('「+ 行」で明細が 1 行増える', linesAfter === linesBefore + 1, `${linesBefore} → ${linesAfter}`)
ok('追加した行が選ばれて明細のフォームに切り替わる', await a.locator('[data-testid="line-editor"]').isVisible())
const h4 = (await shapeOf(a, demo)).h
ok('まだ収まる高さなら伸ばさない（無駄に大きくしない）', h4 === hBefore && capacityOf(h4) >= linesAfter, `h=${h4} 収容=${capacityOf(h4)} 行=${linesAfter}`)
// 行を足すと明細のフォームに切り替わるので、連絡票に戻してからもう 1 行足す
await a.click('[data-testid="line-back"]')
await a.waitForSelector('[data-testid="add-line"]')
await a.click('[data-testid="add-line"]')
await sleep(400)
const n5 = await nLines(a)
const h5 = (await shapeOf(a, demo)).h
ok('収まらなくなったら連絡票の高さが伸びる', h5 > h4, `${h4} → ${h5}`)
ok('伸びた後は全行が表に収まる', capacityOf(h5) >= n5, `収容=${capacityOf(h5)} 行=${n5}`)
ok('高さの変更も相手に届く', !!(await waitFor(() => b.evaluate(([id, h]) => window.__qcEditor.getShape(id)?.h === h, [demo, h5]))))
const newLine = await sel1(a)

// 明細フォーム: 欠陥カウンタ
await a.click(`[data-defect-add="UC"]`)
await a.click(`[data-defect-add="UC"]`)
await a.click(`[data-defect-add="CR"]`)
ok('欠陥チップを押すと個数が増える', !!(await waitFor(async () => { const s = await shapeOf(a, newLine); return s.d_UC === 2 && s.d_CR === 1 })))
const total = await a.locator('[data-testid="defect-total"]').textContent()
ok('重み合計が表示される (UC2 + CR1 = 5)', (total || '').includes('5'), (total || '').slice(0, 20))
await a.click(`[data-defect-sub="UC"]`)
ok('− で 1 減る', !!(await waitFor(async () => (await shapeOf(a, newLine)).d_UC === 1)))
ok('0 の欠陥には − が出ない', (await a.locator('[data-defect-sub="SL"]').count()) === 0)
await a.click(`[data-defect-sub="CR"]`)
ok('0 まで減らすと − が消える', !!(await waitFor(async () => (await a.locator('[data-defect-sub="CR"]').count()) === 0)))
ok('0 未満にはならない', (await shapeOf(a, newLine)).d_CR === 0)

// 判定と是正処置（名前と日付を 1 回で書く）
await a.click('[data-testid="judgment-row"] [data-judgment="不適合"]')
ok('判定を押すと入る', !!(await waitFor(async () => (await shapeOf(a, newLine)).judgment === '不適合')))
await a.check('[data-testid="line-editor"] [data-field="corrected"]')
const corrected = await waitFor(async () => { const s = await shapeOf(a, newLine); return s.corrected ? s : null })
ok('是正処置のチェックで記入者と日付が同時に入る', !!corrected && corrected.correctedBy === '山田' && /^\d{4}-\d{2}-\d{2}$/.test(corrected.correctedAt), corrected ? `${corrected.correctedBy} / ${corrected.correctedAt}` : '')
await a.uncheck('[data-testid="line-editor"] [data-field="corrected"]')
const uncorrected = await waitFor(async () => { const s = await shapeOf(a, newLine); return s.corrected === false ? s : null })
ok('チェックを外すと記入者と日付も消える', !!uncorrected && uncorrected.correctedBy === '' && uncorrected.correctedAt === '')

// 行の取消は物理削除しない
await a.click('[data-testid="line-void"]')
ok('「この行を取消」で voided になる', !!(await waitFor(async () => (await shapeOf(a, newLine)).voided === true)))
ok('取消しても図形は残る', !!(await shapeOf(a, newLine)))
await a.click('[data-testid="line-restore"]')
ok('取消は戻せる', !!(await waitFor(async () => (await shapeOf(a, newLine)).voided === false)))

// 連絡票へ戻る導線と、明細一覧
await a.click('[data-testid="line-back"]')
ok('「連絡票へ」で親に戻れる', !!(await waitFor(async () => (await sel1(a)) === demo)))
const listed = await a.locator('[data-testid="slip-lines"] [data-line]').count()
ok('明細一覧に全行が並ぶ', listed === n5, `${listed} 行 / 図形 ${n5} 行`)
await a.click(`[data-line="${newLine}"]`)
ok('一覧から明細を開ける', !!(await waitFor(async () => (await sel1(a)) === newLine)))

// 依頼カードは従来どおり（回帰）
await a.evaluate(() => {
  const e = window.__qcEditor
  const c = e.createShape({ type: 'request-card', x: 200, y: 1600, title: 'F4-回帰確認' })
  e.select(c.id)
})
await a.waitForSelector('[data-testid="card-editor"]')
ok('依頼カードを選ぶと従来のフォームが出る', await a.locator('[data-testid="card-editor"]').isVisible())
ok('連絡票のフォームは出ない', (await a.locator('[data-testid="slip-editor"]').count()) === 0)
await a.fill('[data-testid="card-editor"] [data-field="title"]', 'F4-回帰確認2')
ok('依頼カードの入力欄も従来どおり動く', !!(await waitFor(async () => {
  const c = await a.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'request-card' && s.title.startsWith('F4-回帰確認')))
  return c?.title === 'F4-回帰確認2'
})))

// 閲覧者は書けない（フォームを追加しても読み取り専用が保たれること）
head('⑧-2 閲覧者は編集できない')
await a.evaluate((id) => window.__qcEditor.select(id), demo)
await a.waitForSelector('[data-testid="slip-editor"]')
ok('編集できる利用者では押印ボタンが出ている', (await a.locator('[data-stamp="techBy"]').count()) === 1)

const v = await login('閲覧')
// 選択は byId に載っている図形しか通らないので、同期が届くまで待つ
ok('閲覧者にも連絡票が同期される', !!(await waitFor(() => v.evaluate((id) => !!window.__qcEditor.getShape(id), demo))))
await v.evaluate((id) => window.__qcEditor.select(id), demo)
await v.waitForSelector('[data-testid="slip-editor"]')
ok('閲覧者にも連絡票のフォームは見える', await v.locator('[data-testid="slip-editor"]').isVisible())
ok('閲覧者には押印ボタンが出ない', (await v.locator('[data-stamp="techBy"]').count()) === 0)
ok('閲覧者の入力欄は無効', await v.locator('[data-testid="slip-editor"] [data-field="projectName"]').isDisabled())
ok('閲覧者には取消ボタンが出ない', (await v.locator('[data-testid="slip-cancel"]').count()) === 0)
ok('閲覧者には「+ 行」が出ない', (await v.locator('[data-testid="add-line"]').count()) === 0)
ok('閲覧者の安全情報チップは無効', await v.locator('[data-safety="s_scaffold:否"]').isDisabled())
const beforeViewer = (await shapeOf(a, demo)).projectName
await v.evaluate((id) => { try { window.__qcEditor.updateShape(id, { projectName: 'F4-閲覧者が書いた' }) } catch {} }, demo)
await sleep(900)
ok('閲覧者が API を直接叩いても書き込めない', (await shapeOf(a, demo)).projectName === beforeViewer, (await shapeOf(a, demo)).projectName)
await v.evaluate((id) => window.__qcEditor.select(id), newLine)
await v.waitForSelector('[data-testid="line-editor"]')
ok('閲覧者には欠陥の + が無効', await v.locator('[data-defect-add="UC"]').isDisabled())
ok('閲覧者には行の取消ボタンが出ない', (await v.locator('[data-testid="line-void"]').count()) === 0)

// ---- ⑨ 検索とミニマップ --------------------------------------------------
head('⑨ 検索')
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
