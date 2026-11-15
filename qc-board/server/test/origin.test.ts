import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer, type IncomingMessage } from 'node:http'
import type { WebSocket as WsSocket } from 'ws'
import { Auth } from '../src/auth'
import { resolvePublicUrl } from '../src/config'
import { checkHost, checkOrigin, originGuard } from '../src/origin'
import type { RoomManager } from '../src/rooms'
import { attachWebSocket } from '../src/ws'
import { CLIENT_ID, POOL_ID, REGION, createFakeCognito } from './cognito-fake'
import { call, close, listen, wsAttempt } from './http-helper'

const fakeReq = (headers: Record<string, string | undefined>): IncomingMessage => ({ headers }) as unknown as IncomingMessage

// ---- checkHost ------------------------------------------------------------
test('checkHost: 127.0.0.1:<port> と localhost:<port> だけ通る', () => {
  assert.equal(checkHost(fakeReq({ host: '127.0.0.1:5999' }), 5999), true)
  assert.equal(checkHost(fakeReq({ host: 'localhost:5999' }), 5999), true)
})

test('checkHost: 別のポート・別のホスト名・ポート無し・Host 無しは断る', () => {
  for (const host of [
    '127.0.0.1:5998',
    'localhost:5998',
    'evil',
    'evil:5999',
    'evil.test:5999',
    '127.0.0.1',
    'localhost',
    '127.0.0.1:59990',
    '127.0.0.1:5999.evil.test',
    'localhost.evil.test:5999',
    '192.168.0.10:5999',
    '[::1]:5999',
    '127.0.0.1:5999, evil',
    ''
  ]) {
    assert.equal(checkHost(fakeReq({ host }), 5999), false, `通ってしまった: "${host}"`)
  }
  assert.equal(checkHost(fakeReq({}), 5999), false, 'Host 無しが通った')
  // X-Forwarded-Host は信用しない
  assert.equal(checkHost(fakeReq({ host: 'evil', 'x-forwarded-host': '127.0.0.1:5999' }), 5999), false)
})

// ---- checkOrigin ----------------------------------------------------------
test('checkOrigin: 公開 URL のオリジンと一字一句同じときだけ通る', () => {
  const pub = 'http://127.0.0.1:5999'
  assert.equal(checkOrigin(fakeReq({ origin: 'http://127.0.0.1:5999' }), pub), true)
  // 公開 URL に道筋や末尾の / があっても、比べるのはオリジン
  assert.equal(checkOrigin(fakeReq({ origin: 'http://127.0.0.1:5999' }), 'http://127.0.0.1:5999/'), true)
  assert.equal(checkOrigin(fakeReq({ origin: 'http://127.0.0.1:5999' }), 'http://127.0.0.1:5999/board/'), true)
  assert.equal(checkOrigin(fakeReq({ origin: 'https://board.test' }), 'https://board.test/'), true)
})

test('checkOrigin: 別ポート・別ホスト・別の綴り・null・無しは断る', () => {
  const pub = 'http://127.0.0.1:5999'
  for (const origin of [
    'http://127.0.0.1:5998',
    'http://127.0.0.1',
    'http://localhost:5999',
    'https://127.0.0.1:5999',
    'http://127.0.0.1:5999/',
    'http://127.0.0.1:5999.evil.test',
    'http://evil.test',
    'http://127.0.0.1:5999, http://evil.test',
    'null',
    ''
  ]) {
    assert.equal(checkOrigin(fakeReq({ origin }), pub), false, `通ってしまった: "${origin}"`)
  }
  assert.equal(checkOrigin(fakeReq({}), pub), false, 'Origin 無しが通った')
})

test('checkOrigin: 公開 URL が読めない・http(s) でないときは何も通さない', () => {
  assert.equal(checkOrigin(fakeReq({ origin: 'null' }), 'file:///board'), false)
  assert.equal(checkOrigin(fakeReq({ origin: 'null' }), 'not a url'), false)
  assert.equal(checkOrigin(fakeReq({ origin: '' }), ''), false)
})

// ---- resolvePublicUrl -----------------------------------------------------
test('resolvePublicUrl: QC_PUBLIC_URL が gembase.json の publicUrl より先', () => {
  assert.equal(resolvePublicUrl({ QC_PUBLIC_URL: 'http://127.0.0.1:6001/' }, { publicUrl: 'http://127.0.0.1:6002' }, 6003), 'http://127.0.0.1:6001')
})

test('resolvePublicUrl: QC_PUBLIC_URL が無ければ gembase.json の publicUrl', () => {
  assert.equal(resolvePublicUrl({}, { publicUrl: 'http://127.0.0.1:6002' }, 6003), 'http://127.0.0.1:6002')
  assert.equal(resolvePublicUrl({ QC_PUBLIC_URL: '  ' }, { publicUrl: 'http://127.0.0.1:6002' }, 6003), 'http://127.0.0.1:6002')
})

test('resolvePublicUrl: どちらも無ければ http://127.0.0.1:<PORT>', () => {
  assert.equal(resolvePublicUrl({}, {}, 6003), 'http://127.0.0.1:6003')
  assert.equal(resolvePublicUrl({ QC_PUBLIC_URL: '' }, { publicUrl: undefined }, 6003), 'http://127.0.0.1:6003')
})

test('resolvePublicUrl: QC_PUBLIC_URL が http(s) の URL でなければ投げる(黙って別の値にしない)', () => {
  for (const bad of ['ftp://127.0.0.1:6001', 'board.test', 'javascript:alert(1)']) {
    assert.throws(
      () => resolvePublicUrl({ QC_PUBLIC_URL: bad }, { publicUrl: 'http://127.0.0.1:6002' }, 6003),
      (e: unknown) => e instanceof Error && e.message.includes('QC_PUBLIC_URL'),
      bad
    )
  }
})

// ---- originGuard(Express)-------------------------------------------------
async function guardedServer() {
  const server = createServer()
  const port = await listen(server)
  const publicUrl = `http://127.0.0.1:${port}`
  const hits: string[] = []
  const app = express()
  app.use(originGuard(publicUrl, port))
  app.all('/x', (req, res) => {
    hits.push(req.method)
    res.json({ ok: true })
  })
  server.on('request', app)
  return { server, port, publicUrl, hits }
}

test('originGuard: GET・HEAD は Origin が無くても通る(Host が合っていれば)', async () => {
  const s = await guardedServer()
  try {
    const get = await call(s.port, { path: '/x' })
    assert.equal(get.status, 200)
    const head = await call(s.port, { method: 'HEAD', path: '/x' })
    assert.equal(head.status, 200)
    // 別ポートの Origin が付いていても、読むだけの GET は Host だけを見る
    const getWithOrigin = await call(s.port, { path: '/x', headers: { origin: 'http://127.0.0.1:1' } })
    assert.equal(getWithOrigin.status, 200)
    assert.deepEqual(s.hits, ['GET', 'HEAD', 'GET'])
  } finally {
    await close(s.server)
  }
})

test('originGuard: Host が 127.0.0.1:<port> でも localhost:<port> でもなければ GET も 403', async () => {
  const s = await guardedServer()
  try {
    for (const host of ['evil', 'evil.test', `127.0.0.1:${s.port + 1}`, `localhost:${s.port + 1}`, `evil.test:${s.port}`]) {
      const r = await call(s.port, { path: '/x', headers: { host } })
      assert.equal(r.status, 403, `Host ${host}`)
    }
    const ok = await call(s.port, { path: '/x', headers: { host: `localhost:${s.port}` } })
    assert.equal(ok.status, 200)
    assert.deepEqual(s.hits, ['GET'], '断るはずの要求が中に届いた')
  } finally {
    await close(s.server)
  }
})

test('originGuard: POST は Origin が公開 URL と同じときだけ通る', async () => {
  const s = await guardedServer()
  try {
    const good = await call(s.port, { method: 'POST', path: '/x', body: {}, headers: { origin: s.publicUrl } })
    assert.equal(good.status, 200)
    // Origin の比較先は公開 URL。Host が localhost でも、Origin が公開 URL と同じなら通る
    const viaLocalhost = await call(s.port, { method: 'POST', path: '/x', body: {}, headers: { host: `localhost:${s.port}`, origin: s.publicUrl } })
    assert.equal(viaLocalhost.status, 200)
    assert.deepEqual(s.hits, ['POST', 'POST'])
  } finally {
    await close(s.server)
  }
})

test('originGuard: Origin 無し・別ポート・別ホスト・null の POST/PUT/PATCH/DELETE/OPTIONS は 403 で、中には届かない', async () => {
  const s = await guardedServer()
  try {
    const wrongOrigins: Array<string | undefined> = [undefined, `http://127.0.0.1:${s.port + 1}`, `http://localhost:${s.port}`, 'http://evil.test', 'null', `${s.publicUrl}/`]
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      for (const origin of wrongOrigins) {
        const r = await call(s.port, { method, path: '/x', body: {}, headers: origin === undefined ? {} : { origin } })
        assert.equal(r.status, 403, `${method} Origin=${String(origin)}`)
        assert.deepEqual(r.json(), { error: '別の画面からの操作は受け付けません' })
      }
    }
    assert.deepEqual(s.hits, [], '断るはずの要求が中に届いた')
  } finally {
    await close(s.server)
  }
})

test('originGuard: Origin が合っていても Host が違えば 403', async () => {
  const s = await guardedServer()
  try {
    const r = await call(s.port, { method: 'POST', path: '/x', body: {}, headers: { host: 'evil.test', origin: s.publicUrl } })
    assert.equal(r.status, 403)
    assert.deepEqual(s.hits, [])
  } finally {
    await close(s.server)
  }
})

// ---- WebSocket の upgrade -------------------------------------------------
interface Connect {
  roomId: string
  name: string
  readonly: boolean
}

async function wsFixture() {
  const cognito = createFakeCognito()
  cognito.users.set('admin1', { password: 'pw-admin', groups: ['inspection-admin'] })
  cognito.users.set('member1', { password: 'pw-member', groups: ['requester'] })
  const auth = Auth.init({
    secret: 'test-secret-0123456789abcdef',
    cognito: { region: REGION, userPoolId: POOL_ID, clientId: CLIENT_ID },
    fetchImpl: cognito.fetchImpl
  })
  const connects: Connect[] = []
  const rooms = {
    async get(roomId: string) {
      return {
        connect(ws: WsSocket, user: { name: string }, readonly: boolean) {
          connects.push({ roomId, name: user.name, readonly })
          ws.close(1000)
        }
      }
    }
  } as unknown as RoomManager
  const server = createServer()
  const port = await listen(server)
  const publicUrl = `http://127.0.0.1:${port}`
  attachWebSocket(server, auth, rooms, { port, publicUrl })
  const cookieFor = async (name: string, password: string): Promise<string> => (await auth.login(name, password)).cookie.split(';')[0]!
  return { server, port, publicUrl, connects, cookieFor }
}

test('WS upgrade: Host と Origin が合い、ログイン済みなら繋がる(admin・member とも書き込み可)', async () => {
  const f = await wsFixture()
  try {
    const admin = await f.cookieFor('admin1', 'pw-admin')
    const member = await f.cookieFor('member1', 'pw-member')
    assert.deepEqual(await wsAttempt(f.port, { origin: f.publicUrl, cookie: admin }), { kind: 'open' })
    assert.deepEqual(await wsAttempt(f.port, { origin: f.publicUrl, cookie: member, host: `localhost:${f.port}`, roomId: 'r2' }), { kind: 'open' })
    assert.deepEqual(f.connects, [
      { roomId: 'r1', name: 'admin1', readonly: false },
      { roomId: 'r2', name: 'member1', readonly: false }
    ])
  } finally {
    await close(f.server)
  }
})

test('WS upgrade: ログイン済みでも Origin が違う・無いなら 403 で、部屋には繋がらない', async () => {
  const f = await wsFixture()
  try {
    const cookie = await f.cookieFor('admin1', 'pw-admin')
    for (const origin of [undefined, `http://127.0.0.1:${f.port + 1}`, 'http://evil.test', `http://localhost:${f.port}`, 'null']) {
      assert.deepEqual(await wsAttempt(f.port, { origin, cookie }), { kind: 'rejected', status: 403 }, `Origin=${String(origin)}`)
    }
    assert.deepEqual(f.connects, [])
  } finally {
    await close(f.server)
  }
})

test('WS upgrade: ログイン済みでも Host が違えば 403 で、部屋には繋がらない', async () => {
  const f = await wsFixture()
  try {
    const cookie = await f.cookieFor('admin1', 'pw-admin')
    for (const host of ['evil.test', `127.0.0.1:${f.port + 1}`, `evil.test:${f.port}`]) {
      assert.deepEqual(await wsAttempt(f.port, { origin: f.publicUrl, cookie, host }), { kind: 'rejected', status: 403 }, `Host=${host}`)
    }
    assert.deepEqual(f.connects, [])
  } finally {
    await close(f.server)
  }
})

test('WS upgrade: 壊れたパーセント符号の URL でもプロセスは落ちず、ほかの接続は通る', async () => {
  const f = await wsFixture()
  try {
    const cookie = await f.cookieFor('admin1', 'pw-admin')
    for (const roomId of ['%E0%A4%A', '%', '%zz']) {
      assert.deepEqual(await wsAttempt(f.port, { origin: f.publicUrl, cookie, roomId }), { kind: 'dropped' }, roomId)
    }
    assert.deepEqual(await wsAttempt(f.port, { origin: f.publicUrl, cookie }), { kind: 'open' })
    assert.deepEqual(f.connects, [{ roomId: 'r1', name: 'admin1', readonly: false }])
  } finally {
    await close(f.server)
  }
})

test('WS upgrade: Host・Origin が合っていても、Cookie が無い・壊れていれば繋がらない', async () => {
  const f = await wsFixture()
  try {
    assert.deepEqual(await wsAttempt(f.port, { origin: f.publicUrl }), { kind: 'dropped' })
    assert.deepEqual(await wsAttempt(f.port, { origin: f.publicUrl, cookie: 'qc_session=abc.def' }), { kind: 'dropped' })
    assert.deepEqual(f.connects, [])
  } finally {
    await close(f.server)
  }
})
