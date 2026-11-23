/**
 * 添付の上げ放題を止める(③-A51)。
 * - 依頼者ごと・1 時間あたりの回数と合計バイトの上限(超えたら 429)。管理者には掛けない
 * - 持ち主の確認・大きさの確認は、本体(最大 50MB)を読む前に行う
 * - どのボードにも結びつかない添付を、一定時間のあとに掃除する
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer, request, type Server } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Auth } from '../src/auth'
import { originGuard } from '../src/origin'
import { HourlyQuota } from '../src/quota'
import { RoomManager } from '../src/rooms'
import { uploadRoutes } from '../src/routes/uploads'
import { sweepOrphanUploads } from '../src/upload-sweep'
import { defaultsFor, type Shape } from '../../shared/shapes'
import { CLIENT_ID, POOL_ID, REGION, createFakeCognito } from './cognito-fake'
import { close, listen } from './http-helper'

const PW = 'Pw-limits-test-1'
const PNG = (tag: string, pad = 0): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag), Buffer.alloc(pad)])

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
}

function put(port: number, origin: string, id: string, cookie: string, body: Buffer): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, method: 'PUT', path: `/api/uploads/${id}`, agent: false, headers: { origin, cookie, 'content-type': 'application/octet-stream', 'content-length': String(body.length) } },
      (res) => {
        res.resume()
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }))
      }
    )
    req.on('error', reject)
    req.end(body)
  })
}

async function withApp(
  quota: HourlyQuota | undefined,
  fn: (f: { port: number; origin: string; admin: string; alice: string; bob: string; uploadDir: string; ownerDir: string }) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-limits-'))
  const uploadDir = join(dir, 'uploads')
  const ownerDir = join(dir, 'owners')
  await mkdir(uploadDir, { recursive: true })
  const cognito = createFakeCognito()
  cognito.users.set('admin1', { password: PW, groups: ['inspection-admin'] })
  cognito.users.set('alice', { password: PW, groups: ['requester'] })
  cognito.users.set('bob', { password: PW, groups: ['requester'] })
  const auth = Auth.init({ secret: 'test-secret-0123456789abcdef', cognito: { region: REGION, userPoolId: POOL_ID, clientId: CLIENT_ID }, fetchImpl: cognito.fetchImpl, log: () => undefined })
  const server: Server = createServer()
  const port = await listen(server)
  const origin = `http://127.0.0.1:${port}`
  const app = express()
  app.use(originGuard(origin, port))
  app.use(uploadRoutes(auth, { uploadDir, ownerDir }, quota ? { quota } : {}))
  server.on('request', app)
  const cookieFor = async (name: string): Promise<string> => (await auth.login(name, PW)).cookie.split(';')[0]!
  try {
    await fn({ port, origin, admin: await cookieFor('admin1'), alice: await cookieFor('alice'), bob: await cookieFor('bob'), uploadDir, ownerDir })
  } finally {
    await close(server)
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

test('添付の回数: 依頼者は 1 時間に上限の回数まで。超えた分は 429 と Retry-After で、ディスクに残らない。ほかの人・管理者には掛からない', async () => {
  await withApp(new HourlyQuota(3, 1_000_000), async (f) => {
    for (let i = 0; i < 3; i++) assert.equal((await put(f.port, f.origin, `u_a${i}`, f.alice, PNG(`a${i}`))).status, 200, `${i}`)
    const over = await put(f.port, f.origin, 'u_a3', f.alice, PNG('a3'))
    assert.equal(over.status, 429)
    assert.ok(Number(over.headers['retry-after']) >= 1, String(over.headers['retry-after']))
    assert.equal(existsSync(join(f.uploadDir, 'u_a3')), false, '上限を超えたのにディスクに残った')
    assert.equal(existsSync(join(f.ownerDir, 'u_a3')), false)
    // 別の依頼者は別の枠。管理者(図面を上げる人)には掛けない
    assert.equal((await put(f.port, f.origin, 'u_b0', f.bob, PNG('b0'))).status, 200)
    for (let i = 0; i < 6; i++) assert.equal((await put(f.port, f.origin, `u_ad${i}`, f.admin, PNG(`ad${i}`))).status, 200, `admin ${i}`)
  })
})

test('添付の容量: 1 時間の合計バイトが上限を超える PUT は 429 で、書かれない。小さい物なら残りの枠で通る', async () => {
  await withApp(new HourlyQuota(100, 1000), async (f) => {
    assert.equal((await put(f.port, f.origin, 'u_big1', f.alice, PNG('x', 592))).status, 200) // 600 バイト
    const over = await put(f.port, f.origin, 'u_big2', f.alice, PNG('y', 592))
    assert.equal(over.status, 429)
    assert.equal(existsSync(join(f.uploadDir, 'u_big2')), false)
    assert.equal((await put(f.port, f.origin, 'u_small', f.alice, PNG('z'))).status, 200)
  })
})

test('添付の枠: 形式で断った物(画像でない・空)は数えない。PDF を展開した複数ページ分を続けて上げられる', async () => {
  await withApp(new HourlyQuota(2, 1_000_000), async (f) => {
    for (let i = 0; i < 5; i++) assert.equal((await put(f.port, f.origin, `u_t${i}`, f.alice, Buffer.from('<svg onload=alert(1)>'))).status, 415, `${i}`)
    assert.equal((await put(f.port, f.origin, 'u_e', f.alice, Buffer.alloc(0))).status, 400)
    assert.equal((await put(f.port, f.origin, 'u_ok1', f.alice, PNG('1'))).status, 200)
    assert.equal((await put(f.port, f.origin, 'u_ok2', f.alice, PNG('2'))).status, 200)
    assert.equal((await put(f.port, f.origin, 'u_ok3', f.alice, PNG('3'))).status, 429, '本物の画像 3 つ目は枠の外')
  })
})

test('既定の枠: 依頼者は 1 時間に 300 回・500MB、掃除は 7 日(PDF の展開で何枚も上げても詰まらない)', async () => {
  const cfg = await import('../src/config')
  if (process.env['QC_REQUESTER_UPLOADS_PER_HOUR'] === undefined) assert.equal(cfg.REQUESTER_UPLOADS_PER_HOUR, 300)
  if (process.env['QC_REQUESTER_UPLOAD_MB_PER_HOUR'] === undefined) assert.equal(cfg.REQUESTER_UPLOAD_MB_PER_HOUR, 500)
  if (process.env['QC_REQUESTER_REQUESTS_PER_HOUR'] === undefined) assert.equal(cfg.REQUESTER_REQUESTS_PER_HOUR, 30)
  if (process.env['QC_UPLOAD_ORPHAN_HOURS'] === undefined) assert.equal(cfg.UPLOAD_ORPHAN_HOURS, 168)
})

/** ヘッダと本体の頭だけを送り、本体の続きは送らない。返ってきた状態行と、返るまでの時間 */
function headOnly(port: number, origin: string, id: string, cookie: string, declared: number): Promise<{ status: number; ms: number }> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const s = connect({ host: '127.0.0.1', port })
    let buf = ''
    const timer = setTimeout(() => {
      s.destroy()
      reject(new Error('本体を待ったまま、応答が返らない'))
    }, 3000)
    s.on('data', (d: Buffer) => {
      buf += d.toString('latin1')
      const m = /^HTTP\/1\.1 (\d{3})/.exec(buf)
      if (m) {
        clearTimeout(timer)
        s.destroy()
        resolve({ status: Number(m[1]), ms: Date.now() - t0 })
      }
    })
    s.on('error', () => undefined)
    s.write(`PUT /api/uploads/${id} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nCookie: ${cookie}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${declared}\r\n\r\n`)
    s.write(PNG('head')) // 本体の頭だけ。残りは送らない
  })
}

test('添付: 持ち主でない id・大きすぎる宣言・枠切れは、本体(最大 50MB)を読む前に断る', async () => {
  await withApp(new HourlyQuota(2, 10_000_000), async (f) => {
    assert.equal((await put(f.port, f.origin, 'u_alice1', f.alice, PNG('a1'))).status, 200)
    // ほかの人の id: 50MB を宣言して頭だけ送っても、すぐ 403
    assert.equal((await headOnly(f.port, f.origin, 'u_alice1', f.bob, 50 * 1024 * 1024)).status, 403)
    // 上げた人の分からない昔のファイルも同じ
    await writeFile(join(f.uploadDir, 'u_legacy'), PNG('lg'))
    assert.equal((await headOnly(f.port, f.origin, 'u_legacy', f.bob, 1024 * 1024)).status, 403)
    // 容量の枠(10MB)を超える宣言は、読まずに 429
    assert.equal((await headOnly(f.port, f.origin, 'u_huge', f.bob, 20 * 1024 * 1024)).status, 429)
    // 50MB を超える宣言は 413
    assert.equal((await headOnly(f.port, f.origin, 'u_huger', f.bob, 60 * 1024 * 1024)).status, 413)
    // 変な id は 400
    assert.equal((await headOnly(f.port, f.origin, '..', f.bob, 1024)).status, 400)
  })
})

// ---- 孤児の掃除 ---------------------------------------------------------------
const imageShape = (id: string, src: string): Shape => ({ ...(defaultsFor('image') as object), id, type: 'image', src, name: 'a.png' }) as Shape

test('孤児の掃除: 1 日を過ぎて、どのボード・版・雛形にも結びつかない添付だけを消す(持ち主の覚えも)。新しい物・結びついた物は残す', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qc-sweep-'))
  const restores = (['log', 'error'] as const).map((k) => mock.method(console, k, () => undefined))
  const roomsDir = join(dir, 'rooms')
  const uploadDir = join(dir, 'uploads')
  const ownerDir = join(dir, 'upload-owners')
  const templatesFile = join(dir, 'templates.json')
  await mkdir(uploadDir, { recursive: true })
  await mkdir(ownerDir, { recursive: true })
  const rooms = new RoomManager(roomsDir)
  try {
    await rooms.init()
    const [meta] = await rooms.list()
    const room = (await rooms.get(meta!.id))!
    const day = 24 * 3600_000
    const old = new Date(Date.now() - 2 * day)
    const ids = ['u_linked', 'u_orphan', 'u_fresh', 'u_inversion', 'u_intemplate', 'u_removed_from_board_only']
    for (const id of ids) {
      await writeFile(join(uploadDir, id), PNG(id))
      await writeFile(join(ownerDir, id), 'alice')
      if (id !== 'u_fresh') await utimes(join(uploadDir, id), old, old)
    }
    room.putShape(imageShape('s_img1', '/api/uploads/u_linked'), 'x')
    room.putShape(imageShape('s_img2', '/api/uploads/u_inversion'), 'x')
    await room.saveVersion('v', 'x') // u_inversion は版にだけ残る
    // ボードからは外す(現在の図形には無いが、版には入っている)
    room.shapes.delete('s_img2')
    await writeFile(templatesFile, JSON.stringify([{ id: 't', shapes: [{ src: '/api/uploads/u_intemplate' }] }]))
    await rooms.closeAll() // 保存して閉じる

    const removed = await sweepOrphanUploads({ uploadDir, ownerDir, roomsDir, templatesFile }, day)
    assert.equal(removed, 2)
    for (const gone of ['u_orphan', 'u_removed_from_board_only']) {
      assert.equal(existsSync(join(uploadDir, gone)), false, gone)
      assert.equal(existsSync(join(ownerDir, gone)), false, `${gone} の持ち主の覚え`)
    }
    for (const kept of ['u_linked', 'u_fresh', 'u_inversion', 'u_intemplate']) assert.equal(existsSync(join(uploadDir, kept)), true, kept)
    assert.equal(await sweepOrphanUploads({ uploadDir, ownerDir, roomsDir, templatesFile }, day), 0)
  } finally {
    restores.forEach((r) => r.mock.restore())
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('孤児の掃除: 参照の元を 1 つでも読めなければ、何も消さずに投げる', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qc-sweep-'))
  const roomsDir = join(dir, 'rooms')
  const uploadDir = join(dir, 'uploads')
  await mkdir(roomsDir, { recursive: true })
  await mkdir(uploadDir, { recursive: true })
  await writeFile(join(roomsDir, 'b_x.yjs'), 'x')
  await writeFile(join(uploadDir, 'u_old'), PNG('o'))
  const old = new Date(Date.now() - 3 * 24 * 3600_000)
  await utimes(join(uploadDir, 'u_old'), old, old)
  const realRead = fsp.readFile
  const m = mock.method(fsp, 'readFile', async (p: string, ...rest: never[]) => {
    if (String(p).endsWith('b_x.yjs')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    return (realRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(sweepOrphanUploads({ uploadDir, ownerDir: join(dir, 'owners'), roomsDir, templatesFile: join(dir, 't.json') }, 24 * 3600_000), /EPERM/)
    assert.equal(existsSync(join(uploadDir, 'u_old')), true, '読めない参照があるのに消した')
  } finally {
    m.mock.restore()
    syncBuiltinESMExports()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('HourlyQuota: 窓(1 時間)から出た分は数え直され、人ごとに別。settle は実際の大きさで枠を超えたかを返す', () => {
  let t = 0
  const q = new HourlyQuota(2, 1000, 3600_000, () => t)
  assert.equal(q.reserve('a', 100).ok, true)
  t = 1000
  assert.equal(q.reserve('a', 100).ok, true)
  const refused = q.reserve('a', 100)
  assert.equal(refused.ok, false)
  assert.equal(refused.ok === false && refused.retryAfterSec, 3599, '最も古い物が窓を出るまで')
  assert.equal(q.reserve('b', 100).ok, true)
  t = 3600_000 + 1
  const again = q.reserve('a', 100)
  assert.equal(again.ok, true, '1 つ目が窓から出たので通る')
  // 宣言より大きな本体だった(chunked など): 実際の大きさで合計を超えれば false
  if (again.ok) {
    assert.equal(again.settle(500), true)
    assert.equal(again.settle(2000), false)
  }
  // 容量: 宣言の合計が上限を超える物は確保しない
  assert.equal(new HourlyQuota(10, 1000, 3600_000, () => 0).reserve('c', 1001).ok, false)
})

test('孤児の掃除: readdir のあとに rename で消えた一時ファイル(stat が ENOENT)は飛ばし、残りは掃除する(③-A167 follow-up)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qc-sweep-'))
  const roomsDir = join(dir, 'rooms')
  const uploadDir = join(dir, 'uploads')
  await mkdir(roomsDir, { recursive: true })
  await mkdir(uploadDir, { recursive: true })
  const old = new Date(Date.now() - 3 * 24 * 3600_000)
  for (const n of ['u_gone.tmp-1-1', 'u_orphan']) {
    await writeFile(join(uploadDir, n), 'x')
    await utimes(join(uploadDir, n), old, old)
  }
  const realStat = fsp.stat
  const m = mock.method(fsp, 'stat', async (p: string, ...rest: unknown[]) => {
    if (String(p).endsWith('u_gone.tmp-1-1')) {
      await rm(p, { force: true }) // readdir のあと stat の前に rename で消えた
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    }
    return (realStat as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
  })
  syncBuiltinESMExports()
  try {
    const removed = await sweepOrphanUploads({ uploadDir, ownerDir: join(dir, 'owners'), roomsDir, templatesFile: join(dir, 't.json') }, 24 * 3600_000)
    assert.equal(removed, 1)
    assert.equal(existsSync(join(uploadDir, 'u_orphan')), false)
  } finally {
    m.mock.restore()
    syncBuiltinESMExports()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
