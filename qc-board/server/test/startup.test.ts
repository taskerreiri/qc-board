/**
 * 起動の試験: server/src/index.ts を本当に起動して確かめる。
 * - 設定が足りなければ、文を出して終了コード 2 で止まる(オープンモードで立ち上がることは無い)
 * - 揃っていれば Cognito(作り物の窓口を localhost で立てる)でログインでき、Host・Origin の検査が配線されている
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createFakeCognito } from './cognito-fake'
import { call, close, listen, wsAttempt } from './http-helper'

const ROOT = resolve(import.meta.dirname, '..', '..')
const PW = 'Pw-SECRET-do-not-leak-1'
const GOOD_JSON = {
  apiBase: 'https://gembase.test/api',
  recordUrl: 'https://gembase.test/#/intake/{id}',
  cognito: { region: 'ap-northeast-1', userPoolId: 'ap-northeast-1_TESTPOOL', clientId: 'testclientid' }
}

/** 周りの環境変数(QC_*・PORT など)に左右されない、起動用の環境 */
function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('QC_') || k.startsWith('KINTONE') || k === 'PORT') delete env[k]
  return { ...env, ...extra }
}

function workDir(): string {
  return mkdtempSync(join(tmpdir(), 'qc-startup-'))
}

function writeConfig(dir: string, json: unknown): string {
  const path = join(dir, 'gembase.json')
  writeFileSync(path, JSON.stringify(json))
  return path
}

function runToExit(env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 })
}

test('起動: gembase.json が無ければ、文を出して終了コード 2 で止まる', () => {
  const dir = workDir()
  try {
    const r = runToExit(cleanEnv({ PORT: '5999', QC_DATA_DIR: join(dir, 'data'), QC_GEMBASE_CONFIG: join(dir, 'no-such.json'), QC_GEMBASE_INTAKE_TOKEN: 'a', QC_GEMBASE_REQUEST_TOKEN: 'b' }))
    assert.equal(r.status, 2, r.stderr)
    assert.ok(r.stderr.includes('起動できません'), r.stderr)
    assert.ok(r.stderr.includes('no-such.json'), r.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('起動: Cognito の欄・トークンが欠けていれば何が欠けたかを出して終了コード 2(値は出さない)', () => {
  const dir = workDir()
  try {
    const config = writeConfig(dir, { ...GOOD_JSON, cognito: { region: 'ap-northeast-1' } })
    const r = runToExit(cleanEnv({ PORT: '5999', QC_DATA_DIR: join(dir, 'data'), QC_GEMBASE_CONFIG: config, QC_GEMBASE_INTAKE_TOKEN: 'intake-SECRET-value' }))
    assert.equal(r.status, 2, r.stderr)
    for (const name of ['cognito.userPoolId', 'cognito.clientId', 'QC_GEMBASE_REQUEST_TOKEN']) assert.ok(r.stderr.includes(name), `${name}: ${r.stderr}`)
    assert.equal(r.stderr.includes('SECRET'), false)
    assert.equal(r.stdout.includes('SECRET'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('起動: QC_PUBLIC_URL が URL でない・PORT が整数でないときも終了コード 2', () => {
  const dir = workDir()
  try {
    const config = writeConfig(dir, GOOD_JSON)
    const base = { QC_DATA_DIR: join(dir, 'data'), QC_GEMBASE_CONFIG: config, QC_GEMBASE_INTAKE_TOKEN: 'a', QC_GEMBASE_REQUEST_TOKEN: 'b' }
    const badUrl = runToExit(cleanEnv({ ...base, PORT: '5999', QC_PUBLIC_URL: 'not a url' }))
    assert.equal(badUrl.status, 2, badUrl.stderr)
    assert.ok(badUrl.stderr.includes('QC_PUBLIC_URL'), badUrl.stderr)
    const badPort = runToExit(cleanEnv({ ...base, PORT: 'abc' }))
    assert.equal(badPort.status, 2, badPort.stderr)
    assert.ok(badPort.stderr.includes('PORT'), badPort.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

/** 作り物の Cognito を localhost の HTTP で立てる(窓口 = / への POST、JWKS = /jwks.json)。起動したサーバーが本物の fetch で叩く */
async function fakeCognitoOverHttp() {
  const server = createServer()
  const port = await listen(server)
  const base = `http://127.0.0.1:${port}`
  const cognito = createFakeCognito({ endpoint: `${base}/`, jwksUri: `${base}/jwks.json` })
  cognito.users.set('alice', { password: PW, groups: ['inspection-admin'] })
  cognito.users.set('nogroup', { password: PW })
  server.on('request', (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', async () => {
      const init: RequestInit = { method: req.method ?? 'GET', headers: req.headers as Record<string, string> }
      if (req.method === 'POST') init.body = Buffer.concat(chunks).toString('utf8')
      try {
        const reply = await cognito.fetchImpl(`${base}${req.url}`, init)
        res.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') ?? 'application/json' }).end(await reply.text())
      } catch {
        res.writeHead(500).end('{}')
      }
    })
  })
  return { server, base, cognito }
}

async function freePort(): Promise<number> {
  const s = createServer()
  const port = await listen(s)
  await close(s)
  return port
}

async function waitFor(child: ChildProcess, logs: string[], marker: string): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (logs.join('').includes(marker)) return
    if (child.exitCode !== null) throw new Error(`サーバーが先に終了した(${child.exitCode}): ${logs.join('')}`)
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`起動の表示が出なかった: ${logs.join('')}`)
}

test('起動: 設定が揃えば立ち上がり、Cognito でログインでき、Host・Origin の検査が全部の口に掛かっている', async () => {
  const dir = workDir()
  const fake = await fakeCognitoOverHttp()
  const port = await freePort()
  const config = writeConfig(dir, GOOD_JSON)
  mkdirSync(join(dir, 'data'), { recursive: true })
  const logs: string[] = []
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
    cwd: ROOT,
    env: cleanEnv({
      PORT: String(port),
      QC_DATA_DIR: join(dir, 'data'),
      QC_GEMBASE_CONFIG: config,
      QC_GEMBASE_INTAKE_TOKEN: 'intake-SECRET-value',
      QC_GEMBASE_REQUEST_TOKEN: 'request-SECRET-value',
      QC_COGNITO_ENDPOINT: `${fake.base}/`,
      QC_COGNITO_JWKS_URI: `${fake.base}/jwks.json`
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout!.on('data', (c: Buffer) => logs.push(c.toString('utf8')))
  child.stderr!.on('data', (c: Buffer) => logs.push(c.toString('utf8')))
  try {
    await waitFor(child, logs, 'auth=cognito')
    const publicUrl = `http://127.0.0.1:${port}`
    const startup = logs.join('')
    assert.ok(startup.includes(publicUrl), startup)
    for (const gone of ['embed=', 'kintone=', 'notify=']) assert.equal(startup.includes(gone), false, `起動の表示に ${gone} が残っている`)

    // Host
    assert.equal((await call(port, { path: '/api/health' })).status, 200)
    assert.equal((await call(port, { path: '/api/health', headers: { host: 'evil.test' } })).status, 403)
    assert.equal((await call(port, { path: '/', headers: { host: `evil.test:${port}` } })).status, 403)
    // もう一方の loopback 名(localhost)への GET は、公開 URL の同じ道筋へ 302
    const alias = await call(port, { path: '/b/room1?card=s_1', headers: { host: `localhost:${port}` } })
    assert.equal(alias.status, 302)
    assert.equal(alias.headers['location'], `${publicUrl}/b/room1?card=s_1`)

    // オープンモード・代理ログインは無い
    assert.equal((await call(port, { path: '/api/auth/mode' })).status, 404)
    assert.equal((await call(port, { method: 'POST', path: '/api/auth/embed', body: {}, headers: { origin: publicUrl } })).status, 404)
    assert.equal((await call(port, { method: 'POST', path: '/api/auth/token', body: {}, headers: { origin: publicUrl } })).status, 404)
    assert.equal((await call(port, { path: '/api/rooms' })).status, 401)

    // Origin(書込)
    const noOrigin = await call(port, { method: 'POST', path: '/api/auth/login', body: { username: 'alice', password: PW } })
    assert.equal(noOrigin.status, 403)
    const otherPort = await call(port, { method: 'POST', path: '/api/auth/login', body: { username: 'alice', password: PW }, headers: { origin: `http://127.0.0.1:${port + 1}` } })
    assert.equal(otherPort.status, 403)
    assert.equal(fake.cognito.initiate.length, 0, '断るはずのログインが Cognito まで届いた')

    // 権限の無い人は入れない
    const denied = await call(port, { method: 'POST', path: '/api/auth/login', body: { username: 'nogroup', password: PW }, headers: { origin: publicUrl } })
    assert.equal(denied.status, 403)

    // ログイン → 一覧 → WebSocket
    const login = await call(port, { method: 'POST', path: '/api/auth/login', body: { username: 'alice', password: PW }, headers: { origin: publicUrl } })
    assert.equal(login.status, 200, login.text)
    assert.deepEqual(login.json(), { name: 'alice', role: 'admin' })
    const cookie = String(login.headers['set-cookie']?.[0]).split(';')[0]!
    const rooms = await call(port, { path: '/api/rooms', headers: { cookie } })
    assert.equal(rooms.status, 200)
    assert.deepEqual((rooms.json() as Array<{ name: string }>).map((r) => r.name), ['ボード1'], '既定のボードは ボード1 だけ')
    assert.deepEqual(await wsAttempt(port, { origin: publicUrl, cookie, roomId: 'none' }), { kind: 'open' })

    // 画面に渡す設定(秘密を含まない)。外した道(kintone 送信・通知)は無い
    const config = await call(port, { path: '/api/board-config', headers: { cookie } })
    assert.deepEqual(config.json(), { recordUrl: GOOD_JSON.recordUrl })
    assert.equal((await call(port, { path: '/api/board-config' })).status, 401)
    assert.equal((await call(port, { path: '/api/notify/status', headers: { cookie } })).status, 404)
    assert.equal((await call(port, { path: '/api/notify/recent', headers: { cookie } })).status, 404)
    assert.equal((await call(port, { method: 'POST', path: '/api/rooms/x/kintone/sync', body: {}, headers: { cookie, origin: publicUrl } })).status, 404)
    assert.deepEqual(await wsAttempt(port, { origin: 'http://evil.test', cookie, roomId: 'none' }), { kind: 'rejected', status: 403 })
    assert.deepEqual(await wsAttempt(port, { cookie, roomId: 'none' }), { kind: 'rejected', status: 403 })
    assert.deepEqual(await wsAttempt(port, { origin: publicUrl, cookie, host: 'evil.test', roomId: 'none' }), { kind: 'rejected', status: 403 })

    // 書込: Origin が合えば通る
    const create = await call(port, { method: 'POST', path: '/api/rooms', body: { name: 'ボード2' }, headers: { cookie, origin: publicUrl } })
    assert.equal(create.status, 201, create.text)
    const forged = await call(port, { method: 'POST', path: '/api/rooms', body: { name: 'x' }, headers: { cookie, origin: 'http://evil.test' } })
    assert.equal(forged.status, 403)

    // ログアウトするとその Cookie は使えない
    await call(port, { method: 'POST', path: '/api/auth/logout', body: {}, headers: { cookie, origin: publicUrl } })
    assert.equal((await call(port, { path: '/api/rooms', headers: { cookie } })).status, 401)

    // どこにも値が出ていない
    const all = logs.join('')
    for (const secret of [PW, 'eyJ', 'refresh.', 'intake-SECRET', 'request-SECRET']) assert.equal(all.includes(secret), false, `ログに ${secret} が出た`)
  } finally {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    await close(fake.server)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
