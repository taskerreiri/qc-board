/**
 * 添付(routes/uploads.ts)の持ち主の試験(論点 B2)。依頼者は自分が上げたファイルだけ読め、自分が上げた id にだけ書ける。
 * ほかの人の id・上げた人の分からない昔のファイル・無い物は、読むのも上書きも同じ 403。管理者は今までどおり全部。
 */
import { test, mock } from 'node:test'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'
import express from 'express'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { request, createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Auth } from '../src/auth'
import { originGuard } from '../src/origin'
import { uploadRoutes } from '../src/routes/uploads'
import { CLIENT_ID, POOL_ID, REGION, createFakeCognito } from './cognito-fake'
import { close, listen } from './http-helper'

const PW = 'Pw-upload-test-1'
// PNG の頭(8 バイト)に中身を足した、画像として受け入れられる最小の物
const PNG = (tag: string): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(tag)])

interface Reply {
  status: number
  body: Buffer
}

function send(port: number, method: string, path: string, cookie: string | undefined, origin: string, body?: Buffer): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { origin }
    if (cookie) headers['cookie'] = cookie
    if (body) {
      headers['content-length'] = String(body.length)
      headers['content-type'] = 'application/octet-stream'
    }
    const req = request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function withUploads(fn: (f: {
  put: (id: string, cookie: string | undefined, body: Buffer) => Promise<Reply>
  get: (id: string, cookie?: string) => Promise<Reply>
  admin: string
  alice: string
  bob: string
  uploadDir: string
  ownerDir: string
}) => Promise<void>, under = ''): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-uploads-'))
  // under: 置き場の途中に入れるフォルダ名(例 '.hid' = 名前が . で始まるフォルダの下に置く)
  const uploadDir = join(dir, under, 'uploads')
  const ownerDir = join(dir, under, 'owners')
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
  app.use(uploadRoutes(auth, { uploadDir, ownerDir }))
  server.on('request', app)
  const cookieFor = async (name: string): Promise<string> => (await auth.login(name, PW)).cookie.split(';')[0]!
  try {
    await fn({
      put: (id, cookie, body) => send(port, 'PUT', `/api/uploads/${id}`, cookie, origin, body),
      get: (id, cookie) => send(port, 'GET', `/api/uploads/${id}`, cookie, origin),
      admin: await cookieFor('admin1'),
      alice: await cookieFor('alice'),
      bob: await cookieFor('bob'),
      uploadDir,
      ownerDir
    })
  } finally {
    await close(server)
    await rm(dir, { recursive: true, force: true })
  }
}

test('添付: 依頼者は自分が上げたファイルを読める。上げた人は覚えに残り、本人の名前が入る', async () => {
  await withUploads(async (f) => {
    assert.equal((await f.put('u_alice1', f.alice, PNG('a1'))).status, 200)
    const got = await f.get('u_alice1', f.alice)
    assert.equal(got.status, 200)
    assert.deepEqual(got.body, PNG('a1'))
    assert.equal((await readFile(join(f.ownerDir, 'u_alice1'), 'utf8')).trim(), 'alice')
    // 自分の id には、上げ直せる(フォームで画像を差し替える)
    assert.equal((await f.put('u_alice1', f.alice, PNG('a2'))).status, 200)
    assert.deepEqual((await f.get('u_alice1', f.alice)).body, PNG('a2'))
  })
})

test('添付: 依頼者は、ほかの人の添付を読めず、上書きもできない(403)。無い id も同じ 403。中身は変わらない', async () => {
  await withUploads(async (f) => {
    assert.equal((await f.put('u_alice1', f.alice, PNG('a1'))).status, 200)
    assert.equal((await f.put('u_admin1', f.admin, PNG('ad'))).status, 200)
    for (const id of ['u_alice1', 'u_admin1', 'u_nothing']) {
      const r = await f.get(id, f.bob)
      assert.equal(r.status, 403, id)
      assert.equal(r.body.length, 0, id)
    }
    for (const id of ['u_alice1', 'u_admin1']) assert.equal((await f.put(id, f.bob, PNG('xx'))).status, 403, id)
    assert.deepEqual(await readFile(join(f.uploadDir, 'u_alice1')), PNG('a1'))
    assert.deepEqual(await readFile(join(f.uploadDir, 'u_admin1')), PNG('ad'))
    // 負けた PUT は、上げた人の覚えを書き替えない
    assert.equal((await readFile(join(f.ownerDir, 'u_alice1'), 'utf8')).trim(), 'alice')
  })
})

test('添付: 上げた人の分からない昔のファイルは、依頼者は読めず上書きもできない。管理者は読める', async () => {
  await withUploads(async (f) => {
    await writeFile(join(f.uploadDir, 'u_legacy'), PNG('lg'))
    assert.equal((await f.get('u_legacy', f.alice)).status, 403)
    assert.equal((await f.put('u_legacy', f.alice, PNG('xx'))).status, 403)
    assert.deepEqual(await readFile(join(f.uploadDir, 'u_legacy')), PNG('lg'))
    assert.equal((await f.get('u_legacy', f.admin)).status, 200)
  })
})

test('添付: 管理者は今までどおり、誰の添付も読め、上書きもでき、無ければ 404。上げた id は本人の物として覚える', async () => {
  await withUploads(async (f) => {
    assert.equal((await f.put('u_alice1', f.alice, PNG('a1'))).status, 200)
    assert.equal((await f.get('u_alice1', f.admin)).status, 200)
    assert.equal((await f.put('u_alice1', f.admin, PNG('ad'))).status, 200)
    assert.equal((await readFile(join(f.ownerDir, 'u_alice1'), 'utf8')).trim(), 'alice', '管理者が上書きしても、上げた人は変わらない')
    assert.equal((await f.get('u_nothing', f.admin)).status, 404)
    assert.equal((await f.put('u_admin1', f.admin, PNG('ad'))).status, 200)
    assert.equal((await f.get('u_admin1', f.alice)).status, 403)
  })
})

test('添付: 画像でない中身・空・変な id は今までどおり断り、持ち主の覚えを残さない。未ログインは 401', async () => {
  await withUploads(async (f) => {
    assert.equal((await f.put('u_text', f.alice, Buffer.from('<svg onload=alert(1)>'))).status, 415)
    assert.equal((await f.put('u_empty', f.alice, Buffer.alloc(0))).status, 400)
    await assert.rejects(readFile(join(f.ownerDir, 'u_text')), 'ファイルを受け入れなかったのに、持ち主の覚えが残った')
    // 画像でなかった id は、ほかの人が先に取れる(覚えが無いので、誰の物でもない)
    assert.equal((await f.put('u_text', f.bob, PNG('bb'))).status, 200)
    for (const id of ['..', '.']) {
      assert.equal((await f.put(id, f.alice, PNG('xx'))).status, 400, id)
      assert.equal((await f.get(id, f.alice)).status, 400, id)
    }
    assert.equal((await f.put('u_x', undefined, PNG('xx'))).status, 401)
    assert.equal((await f.get('u_x')).status, 401)
  })
})

test('添付: 置き場の絶対パスに「.」で始まるフォルダがあっても、上げた画像を読める(③-A55)', async () => {
  await withUploads(async (f) => {
    assert.equal((await f.put('u_hid1', f.alice, PNG('h1'))).status, 200)
    const got = await f.get('u_hid1', f.alice)
    assert.equal(got.status, 200)
    assert.deepEqual(got.body, PNG('h1'))
    // 「.」で始まる id(SAFE_ID が許す)の添付も読める
    assert.equal((await f.put('.dot1', f.admin, PNG('d1'))).status, 200)
    assert.equal((await f.get('.dot1', f.admin)).status, 200)
  }, '.hid')
})

test('添付: 本体は一時ファイルへ書いてから置く(途中の姿が添付の名前で見えない)(③-A167)', async () => {
  await withUploads(async (f) => {
    const written: string[] = []
    const real = fsp.writeFile
    const m = mock.method(fsp, 'writeFile', async (p: string, ...rest: unknown[]) => {
      written.push(String(p))
      return (real as (...a: unknown[]) => Promise<void>)(p, ...rest)
    })
    syncBuiltinESMExports()
    try {
      assert.equal((await f.put('u_alice1', f.alice, PNG('a1'))).status, 200)
    } finally {
      m.mock.restore()
      syncBuiltinESMExports()
    }
    assert.ok(!written.includes(join(f.uploadDir, 'u_alice1')), `添付の名前へ直接書いた: ${written.join(', ')}`)
    assert.ok(written.some((p) => p.startsWith(join(f.uploadDir, 'u_alice1.tmp-'))), written.join(', '))
    assert.deepEqual(await readFile(join(f.uploadDir, 'u_alice1')), PNG('a1'))
    assert.deepEqual(await readdir(f.uploadDir), ['u_alice1'])
  })
})
