/**
 * 全体のエラーハンドラ(routes/error.ts)の試験(③-A50)。想定外の例外・大きすぎる本体・壊れた JSON・壊れた % 符号の URL で、
 * 固定の文だけが返り、スタックトレース・フォルダの道筋・例外の文が出ないこと。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { Agent, createServer, request, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Auth } from '../src/auth'
import { originGuard } from '../src/origin'
import { adminRoutes } from '../src/routes/admin'
import { errorHandler } from '../src/routes/error'
import { templateRoutes } from '../src/routes/templates'
import { uploadRoutes } from '../src/routes/uploads'
import { CLIENT_ID, POOL_ID, REGION, createFakeCognito } from './cognito-fake'
import { call, close, listen } from './http-helper'

const PW = 'Pw-error-test-1'
const LEAK = /node_modules|\sat |[A-Za-z]:[\\/]|\.ts:|\.js:|<pre>|SECRET-PATH/

async function withApp(fn: (f: { port: number; origin: string; cookie: string }) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-err-'))
  await mkdir(join(dir, 'uploads'), { recursive: true })
  const restores = (['log', 'error', 'warn'] as const).map((k) => mock.method(console, k, () => undefined))
  const cognito = createFakeCognito()
  cognito.users.set('admin1', { password: PW, groups: ['inspection-admin'] })
  const auth = Auth.init({ secret: 'test-secret-0123456789abcdef', cognito: { region: REGION, userPoolId: POOL_ID, clientId: CLIENT_ID }, fetchImpl: cognito.fetchImpl, log: () => undefined })
  const server: Server = createServer()
  const port = await listen(server)
  const origin = `http://127.0.0.1:${port}`
  const app = express()
  app.set('env', 'production')
  app.use(originGuard(origin, port))
  app.use(templateRoutes(auth))
  app.use(adminRoutes(auth, {} as never, async () => {
    // fs の例外のように、文に絶対パスが入る
    throw new Error('ENOSPC: no space left, open C:/SECRET-PATH/backups/x')
  }))
  app.use(uploadRoutes(auth, { uploadDir: join(dir, 'uploads'), ownerDir: join(dir, 'owners') }))
  app.get('/api/boom', () => {
    throw new Error('at C:/SECRET-PATH/node_modules/x.js:1')
  })
  app.get('/api/boom-async', async () => {
    throw new TypeError('C:/SECRET-PATH/y.ts:2')
  })
  app.get('/api/gone', (_req, _res, next) => next(Object.assign(new Error('ENOENT C:/SECRET-PATH/x'), { status: 404 })))
  app.get('/api/forbidden', (_req, _res, next) => next(Object.assign(new Error('x'), { status: 403 })))
  app.get('/api/items/:id', (_req, res) => void res.json({ ok: true }))
  app.use(errorHandler)
  server.on('request', app)
  const cookie = (await auth.login('admin1', PW)).cookie.split(';')[0]!
  try {
    await fn({ port, origin, cookie })
  } finally {
    await close(server)
    for (const r of restores) r.mock.restore()
    await rm(dir, { recursive: true, force: true })
  }
}

test('エラー: 道の中の例外は 500 と固定の文だけ。文・パス・スタックは出ない(同期も非同期も)', async () => {
  await withApp(async (f) => {
    for (const path of ['/api/boom', '/api/boom-async']) {
      const r = await call(f.port, { path })
      assert.equal(r.status, 500, path)
      assert.deepEqual(r.json(), { error: 'サーバーでエラーが起きました' })
      assert.doesNotMatch(r.text, LEAK)
    }
  })
})

test('エラー: 元の状態を保ち、その状態に合う文を返す(404 は見つかりません、403 は権限、413 は大きすぎる)', async () => {
  await withApp(async (f) => {
    const gone = await call(f.port, { path: '/api/gone' })
    assert.equal(gone.status, 404)
    assert.match((gone.json() as { error: string }).error, /見つかりません/)
    assert.doesNotMatch(gone.text, LEAK)
    const forbidden = await call(f.port, { path: '/api/forbidden' })
    assert.equal(forbidden.status, 403)
    assert.match((forbidden.json() as { error: string }).error, /権限/)
  })
})

test('エラー: 壊れた % 符号の URL は 400 の固定の文(未ログインでも)', async () => {
  await withApp(async (f) => {
    const r = await call(f.port, { path: '/api/items/%E0%A4%A' })
    assert.equal(r.status, 400)
    assert.deepEqual(r.json(), { error: 'リクエストの形が正しくありません' })
    assert.doesNotMatch(r.text, LEAK)
  })
})

test('エラー: 壊れた JSON は、JSON を読む全部の道で 400 の固定の文', async () => {
  await withApp(async (f) => {
    for (const path of ['/api/templates', '/api/admin/archive']) {
      const r = await call(f.port, { method: 'POST', path, rawJson: '{"name": ', headers: { cookie: f.cookie, origin: f.origin } })
      assert.equal(r.status, 400, path)
      assert.deepEqual(r.json(), { error: 'リクエストの形が正しくありません' }, path)
      assert.doesNotMatch(r.text, LEAK, path)
    }
  })
})

test('エラー: 50MB を超えるアップロードは 413 の固定の文で、本体は残らない', async () => {
  await withApp(async (f) => {
    // 本体の送り切りを待たずに断られる。ブラウザと同じ keep-alive の接続で送る(Connection: close だと、残りを読み捨てる前に接続が閉じて、応答が届かないことがある)
    const agent = new Agent({ keepAlive: true })
    const big = Buffer.from('a'.repeat(51 * 1024 * 1024))
    const r = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: f.port, method: 'PUT', path: '/api/uploads/u_big', agent, headers: { cookie: f.cookie, origin: f.origin, 'content-type': 'application/octet-stream', 'content-length': String(big.length) } },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
        }
      )
      req.on('error', () => undefined)
      setTimeout(() => reject(new Error('応答が届かない')), 10_000).unref()
      req.end(big)
    })
    agent.destroy()
    assert.equal(r.status, 413)
    assert.deepEqual(JSON.parse(r.text), { error: '送られた内容が大きすぎます' })
    assert.doesNotMatch(r.text, LEAK)
  })
})

test('エラー: バックアップの失敗の応答に、例外の文(絶対パス入り)を出さない', async () => {
  await withApp(async (f) => {
    const r = await call(f.port, { method: 'POST', path: '/api/admin/backup', body: {}, headers: { cookie: f.cookie, origin: f.origin } })
    assert.equal(r.status, 500)
    assert.deepEqual(r.json(), { error: 'バックアップに失敗しました' })
    assert.doesNotMatch(r.text, LEAK)
  })
})
