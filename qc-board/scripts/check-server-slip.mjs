// サーバー側の検査連絡票まわりを実サーバーで検証する。
// 使い方: npm run test:slip
// 検証: 採番系列の分離 / 自動アーカイブの連鎖 / 明細だけ編集したときの誤アーカイブ防止 / 削除ログの親参照
// 副作用: PORT=3114 に一時サーバー、TEMP 配下に data。終了時に消す。本番データには触れない。
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import WebSocket from 'ws'
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'

const PORT = 3114
const BASE = `http://127.0.0.1:${PORT}`
const DATA = join(tmpdir(), 'qc-slip-' + Date.now())
const USERS = join(DATA, 'users.json')
const PW = 'slip-pw'
const MSG_SYNC = 0

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0
let fail = 0
const ok = (label, cond, detail = '') => {
  cond ? pass++ : fail++
  console.log(`${cond ? 'ok  ' : 'FAIL'}  ${label}${detail ? '  … ' + detail : ''}`)
}
const head = (s) => console.log('\n' + s)

mkdirSync(DATA, { recursive: true })
spawnSync('node', ['scripts/add-user.mjs', 'slip', PW, 'admin'], { env: { ...process.env, QC_USERS_FILE: USERS }, stdio: 'ignore' })

// 自動アーカイブを 0 日で有効にして、完了にしたらすぐ外れるようにする
const srv = spawn('node', ['--import', 'tsx', 'server/src/index.ts'], {
  env: { ...process.env, PORT: String(PORT), QC_DATA_DIR: DATA, QC_USERS_FILE: USERS, QC_AUTO_ARCHIVE_DAYS: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let srvLog = ''
srv.stdout.on('data', (d) => (srvLog += d))
srv.stderr.on('data', (d) => (srvLog += d))
const done = (c) => {
  try { srv.kill() } catch {}
  try { rmSync(DATA, { recursive: true, force: true }) } catch {}
  process.exit(c)
}
process.on('uncaughtException', (e) => { console.error(e); done(1) })
process.on('unhandledRejection', (e) => { console.error(e); done(1) })

for (let i = 0; ; i++) {
  if (i > 120) { console.error('起動せず\n' + srvLog); done(1) }
  try { if ((await fetch(`${BASE}/api/auth/mode`)).ok) break } catch {}
  await sleep(250)
}

const lg = await fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'slip', password: PW }) })
const cookie = (lg.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
const rooms = await (await fetch(`${BASE}/api/rooms`, { headers: { cookie } })).json()
const roomId = rooms[0].id

const open = () => new Promise((res, rej) => {
  const doc = new Y.Doc()
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/connect/${roomId}`, { headers: { cookie } })
  ws.binaryType = 'arraybuffer'
  let synced = false
  doc.on('update', (u, origin) => {
    if (origin === 'remote' || ws.readyState !== 1) return
    const e = encoding.createEncoder()
    encoding.writeVarUint(e, MSG_SYNC)
    syncProtocol.writeUpdate(e, u)
    ws.send(encoding.toUint8Array(e))
  })
  ws.on('message', (data) => {
    const dec = decoding.createDecoder(new Uint8Array(data))
    if (decoding.readVarUint(dec) !== MSG_SYNC) return
    const e = encoding.createEncoder()
    encoding.writeVarUint(e, MSG_SYNC)
    syncProtocol.readSyncMessage(dec, e, doc, 'remote')
    if (encoding.length(e) > 1 && ws.readyState === 1) ws.send(encoding.toUint8Array(e))
    if (!synced) { synced = true; res({ ws, doc }) }
  })
  ws.on('error', rej)
  setTimeout(() => !synced && rej(new Error('sync timeout')), 20000)
})

const c = await open()
const shapes = c.doc.getMap('shapes')
const put = (id, fields) => {
  const m = new Y.Map()
  c.doc.transact(() => {
    for (const [k, v] of Object.entries(fields)) m.set(k, v)
    shapes.set(id, m)
  })
  return m
}
const get = (id) => shapes.get(id)

// ---- ① 採番系列の分離 ----------------------------------------------------
head('① 採番: 依頼カードと検査連絡票で連番を分ける')
put('card1', { id: 'card1', type: 'request-card', x: 0, y: 0, z: 1, by: 'u', updatedAt: Date.now(), no: '', status: '未受付', archived: false })
await sleep(1200)
ok('依頼カードは QC-YYYY-0001', /^QC-\d{4}-0001$/.test(String(get('card1')?.get('no'))), String(get('card1')?.get('no')))

put('slip1', { id: 'slip1', type: 'inspection-slip', x: 0, y: 0, z: 2, by: 'u', updatedAt: Date.now(), no: '', formType: '4', status: '未受付', archived: false })
await sleep(1200)
const slipNo = String(get('slip1')?.get('no'))
ok('検査連絡票は QC4-YYYY-0001（別系列で 0001 から始まる）', /^QC4-\d{4}-0001$/.test(slipNo), slipNo)

put('card2', { id: 'card2', type: 'request-card', x: 0, y: 0, z: 3, by: 'u', updatedAt: Date.now(), no: '', status: '未受付', archived: false })
await sleep(1200)
ok('依頼カードの連番は連絡票に食われない (0002)', /^QC-\d{4}-0002$/.test(String(get('card2')?.get('no'))), String(get('card2')?.get('no')))

// 明細行は採番されない
put('line1', { id: 'line1', type: 'inspection-line', x: 0, y: 0, z: 4, by: 'u', updatedAt: Date.now(), slipId: 'slip1', order: 0, memberNo: 'G1-A', judgment: '未判定', voided: false, archived: false })
await sleep(1200)
ok('明細行は採番されない', get('line1')?.get('no') === undefined, String(get('line1')?.get('no')))

// 採番されない型が巻き込まれない（無限ループ・カウンタ暴走の検出）
put('note1', { id: 'note1', type: 'note', x: 0, y: 0, z: 5, by: 'u', updatedAt: Date.now(), text: 'メモ' })
await sleep(1500)
ok('付箋は採番対象にならない', get('note1')?.get('no') === undefined)
const counter = JSON.parse(readFileSync(join(DATA, 'rooms', 'counter.json'), 'utf8'))
const year = String(new Date().getFullYear())
ok('counter.json の既定系列は年キーのまま（既存環境の形を壊さない）', counter[year] === 2, JSON.stringify(counter))
ok('新系列は別キー', counter[`QC4:${year}`] === 1, JSON.stringify(counter))

// ---- ② 自動アーカイブの連鎖 ---------------------------------------------
head('② 自動アーカイブ: 依頼票を外すと明細も一緒に外れる')
put('line2', { id: 'line2', type: 'inspection-line', x: 0, y: 0, z: 6, by: 'u', updatedAt: Date.now(), slipId: 'slip1', order: 1, memberNo: 'G1-B', judgment: '適合', voided: false, archived: false })
await sleep(600)
// 依頼票を完了にする。updatedAt を過去にして 0 日経過の条件を満たす
const past = Date.now() - 10_000
c.doc.transact(() => {
  get('slip1').set('status', '完了')
  get('slip1').set('updatedAt', past)
  get('line1').set('updatedAt', past)
  get('line2').set('updatedAt', past)
})
await sleep(600)
const arRes = await fetch(`${BASE}/api/admin/archive`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ days: 0 }) })
const ar = arRes.ok ? await arRes.json() : { error: arRes.status }
ok('アーカイブ API が成功する', arRes.ok, JSON.stringify(ar))
ok('返り値の件数は依頼票だけを数える(明細行は含めない)', ar.archived === 1, JSON.stringify(ar))
await sleep(800)
ok('依頼票がアーカイブされる', get('slip1')?.get('archived') === true)
ok('明細行も一緒にアーカイブされる', get('line1')?.get('archived') === true && get('line2')?.get('archived') === true)

// ---- ③ 明細だけ編集し続けたときに親が誤って外れないこと -------------------
// days=1 で見る。days=0 だと「たった今より前」が全て古い扱いになり、この性質を検出できない
head('③ 明細だけ編集しても親は自動アーカイブされない (days=1)')
const twoDaysAgo = Date.now() - 2 * 86400_000
put('slip2', { id: 'slip2', type: 'inspection-slip', x: 0, y: 0, z: 7, by: 'u', updatedAt: twoDaysAgo, no: '', formType: '4', status: '完了', archived: false })
put('line3', { id: 'line3', type: 'inspection-line', x: 0, y: 0, z: 8, by: 'u', updatedAt: Date.now(), slipId: 'slip2', order: 0, memberNo: 'G2-A', judgment: '未判定', voided: false, archived: false })
await sleep(1400)
// 採番で updatedAt は動かないので slip2 は 2 日前のまま。明細 line3 だけが新しい
c.doc.transact(() => { get('slip2').set('updatedAt', twoDaysAgo) })
await sleep(400)
await fetch(`${BASE}/api/admin/archive`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ days: 1 }) })
await sleep(800)
ok('明細が新しければ親はアーカイブされない', get('slip2')?.get('archived') !== true, `archived=${String(get('slip2')?.get('archived'))}`)

// 逆に明細も古ければアーカイブされる（判定が単に無効化されていないことの確認）
c.doc.transact(() => { get('slip2').set('updatedAt', twoDaysAgo); get('line3').set('updatedAt', twoDaysAgo) })
await sleep(400)
const ar2Res = await fetch(`${BASE}/api/admin/archive`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ days: 1 }) })
const ar2 = await ar2Res.json()
await sleep(800)
ok('明細も古ければ親はアーカイブされる', get('slip2')?.get('archived') === true, JSON.stringify(ar2))
ok('連鎖して明細も外れる', get('line3')?.get('archived') === true)
// 次の④で消すために戻す
c.doc.transact(() => { get('slip2').set('archived', false); get('line3').set('archived', false) })
await sleep(400)

// ---- ④ 削除ログに親への参照が残ること ------------------------------------
head('④ 監査ログ: 明細行を消しても親が追える')
c.doc.transact(() => { shapes.delete('line3') })
await sleep(1200)
const hist = await (await fetch(`${BASE}/api/rooms/${roomId}/history`, { headers: { cookie } })).json()
const del = hist.find((h) => h.shapeId === 'line3' && h.action === 'delete')
ok('削除が記録されている', !!del)
console.log('      [観察] 削除エントリ全体: ' + JSON.stringify(del))
ok('親の依頼票 id が残る', del?.fields?.slipId === 'slip2', JSON.stringify(del?.fields ?? {}))
ok('部材番号が残る', del?.fields?.memberNo === 'G2-A', JSON.stringify(del?.fields ?? {}))

// 既存の依頼カードの削除ログが太らないこと（後方互換）
c.doc.transact(() => { shapes.delete('card2') })
await sleep(1200)
const hist2 = await (await fetch(`${BASE}/api/rooms/${roomId}/history`, { headers: { cookie } })).json()
const delCard = hist2.find((h) => h.shapeId === 'card2' && h.action === 'delete')
ok('依頼カードの削除ログは fields を増やさない', delCard && Object.keys(delCard.fields ?? {}).length === 0, JSON.stringify(delCard?.fields ?? {}))
ok('依頼カードの削除にも受付番号が残る（従来は取れていなかった）', typeof delCard?.no === 'string' && delCard.no.startsWith('QC-'), String(delCard?.no))

console.log(`\n結果: ${pass} 件成功 / ${fail} 件失敗`)
c.ws.close()
await sleep(500)
done(fail === 0 ? 0 : 1)
