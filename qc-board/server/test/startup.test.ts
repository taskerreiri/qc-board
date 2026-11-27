/**
 * 起動の試験: server/src/index.ts を本当に起動して確かめる。
 * - 設定が足りなければ、文を出して終了コード 2 で止まる(オープンモードで立ち上がることは無い)
 * - 揃っていれば Cognito(作り物の窓口を localhost で立てる)でログインでき、Host・Origin の検査が配線されている
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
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

test('起動: QC_HOST が待ち受け先として読めなければ終了コード 2(黙って全部の口で待ち受けない)', () => {
  const dir = workDir()
  try {
    const config = writeConfig(dir, GOOD_JSON)
    const base = { PORT: '5999', QC_DATA_DIR: join(dir, 'data'), QC_GEMBASE_CONFIG: config, QC_GEMBASE_INTAKE_TOKEN: 'a', QC_GEMBASE_REQUEST_TOKEN: 'b' }
    for (const bad of ['not a host', 'http://127.0.0.1', '127.0.0.1:3000', '/x']) {
      const r = runToExit(cleanEnv({ ...base, QC_HOST: bad }))
      assert.equal(r.status, 2, `${bad}: ${r.stderr}`)
      assert.ok(r.stderr.includes('QC_HOST'), r.stderr)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('起動: QC_HOST で待ち受け先を変えられる。127.0.0.2 にすると、127.0.0.1 では繋がらない(起動の表示にも出る)', async () => {
  const dir = workDir()
  const port = await freePort()
  const config = writeConfig(dir, GOOD_JSON)
  mkdirSync(join(dir, 'data'), { recursive: true })
  const logs: string[] = []
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
    cwd: ROOT,
    env: cleanEnv({ PORT: String(port), QC_HOST: '127.0.0.2', QC_DATA_DIR: join(dir, 'data'), QC_GEMBASE_CONFIG: config, QC_GEMBASE_INTAKE_TOKEN: 'a', QC_GEMBASE_REQUEST_TOKEN: 'b' }),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout!.on('data', (c: Buffer) => logs.push(c.toString('utf8')))
  child.stderr!.on('data', (c: Buffer) => logs.push(c.toString('utf8')))
  try {
    await waitFor(child, logs, 'auth=cognito')
    assert.ok(logs.join('').includes('host=127.0.0.2'), logs.join(''))
    // 公開 URL の既定は QC_HOST ではなく http://127.0.0.1:<PORT>
    assert.ok(logs.join('').includes(`http://127.0.0.1:${port}`), logs.join(''))
    assert.equal(await tcpReachable('127.0.0.2', port), true)
    assert.equal(await tcpReachable('127.0.0.1', port), false, 'QC_HOST を無視して 127.0.0.1 でも待ち受けている')
  } finally {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('npm start は .env を読み込んで起動する(node --env-file-if-exists=.env)。試験・検証の起動はこれを通さない', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
  assert.equal(pkg.scripts['start'], 'node --env-file-if-exists=.env node_modules/tsx/dist/cli.mjs server/src/index.ts')
  // 開発者の手元の .env が、試験の起動に混ざらない(.env の読み込みは npm start だけ)
  for (const rel of ['scripts/e2e-sync.mjs', 'scripts/verify-hardening.mjs']) {
    assert.ok(!readFileSync(join(ROOT, rel), 'utf8').includes('--env-file'), `${rel} が --env-file で起動している`)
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

/** その宛先へ TCP で繋がるか(Host の検査より前の、待ち受け先の確認) */
function tcpReachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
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
    // 起動の表示: 待ち受け先・ポート・gembase(ホスト名だけ)・Cognito(プール ID だけ)
    assert.ok(startup.includes('host=127.0.0.1'), startup)
    assert.ok(startup.includes(`port=${port}`), startup)
    assert.ok(startup.includes('gembase=gembase.test '), startup)
    assert.equal(startup.includes('gembase.test/api'), false, 'gembase の道筋まで出した')
    assert.ok(startup.includes('cognito=ap-northeast-1_TESTPOOL'), startup)
    assert.equal(startup.includes('testclientid'), false, 'クライアント ID を出した')
    // clientKey の鍵(data/client-key)は起動時に作られ、Cookie の鍵(data/secret)とは別
    const clientKeyText = readFileSync(join(dir, 'data', 'client-key'), 'utf8')
    assert.match(clientKeyText, /^[0-9a-f]{64}$/)
    assert.notEqual(clientKeyText, readFileSync(join(dir, 'data', 'secret'), 'utf8').trim())

    // 既定は 127.0.0.1 だけで待ち受ける(同じ端末の別の loopback 宛て・LAN からは繋がらない)
    assert.equal(await tcpReachable('127.0.0.1', port), true)
    assert.equal(await tcpReachable('127.0.0.2', port), false, '127.0.0.1 以外でも待ち受けている')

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

    // 想定外の要求(壊れた % 符号・壊れた JSON)でも、スタックトレース・フォルダの道筋を返さない(③-A50)
    for (const bad of [
      await call(port, { path: '/api/rooms/%E0%A4%A/requests', headers: { cookie } }),
      await call(port, { path: '/api/rooms/%E0%A4%A/requests' }),
      await call(port, { method: 'POST', path: '/api/rooms', rawJson: '{"name": ', headers: { cookie, origin: publicUrl } }),
      await call(port, { method: 'POST', path: '/api/rooms/x/versions', rawJson: '{"name": ', headers: { cookie, origin: publicUrl } })
    ]) {
      assert.ok(bad.status >= 400 && bad.status < 500, `${bad.status}: ${bad.text}`)
      assert.doesNotMatch(bad.text, /node_modules|\sat |[A-Za-z]:[\\/]|\.ts:|\.js:|<pre>/, bad.text)
    }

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

test('起動: 作業フォルダの絶対パスに「.」で始まるフォルダがあっても、/ も /form/<id> の直リンクも画面を返す(③-A55)', async () => {
  const dir = workDir()
  const port = await freePort()
  const config = writeConfig(dir, GOOD_JSON)
  // 作業フォルダ(cwd)= <dir>/.hid/work。ここに画面のビルド(dist/client)の代わりを置く
  const work = join(dir, '.hid', 'work')
  mkdirSync(join(work, 'dist', 'client'), { recursive: true })
  writeFileSync(join(work, 'dist', 'client', 'index.html'), '<!doctype html><title>qc-board-test-page</title>')
  mkdirSync(join(dir, 'data'), { recursive: true })
  const logs: string[] = []
  const child = spawn(process.execPath, ['--import', pathToFileURL(join(ROOT, 'node_modules/tsx/dist/esm/index.mjs')).href, join(ROOT, 'server/src/index.ts')], {
    cwd: work,
    env: cleanEnv({ PORT: String(port), QC_DATA_DIR: join(dir, 'data'), QC_GEMBASE_CONFIG: config, QC_GEMBASE_INTAKE_TOKEN: 'a', QC_GEMBASE_REQUEST_TOKEN: 'b' }),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout!.on('data', (c: Buffer) => logs.push(c.toString('utf8')))
  child.stderr!.on('data', (c: Buffer) => logs.push(c.toString('utf8')))
  try {
    await waitFor(child, logs, 'auth=cognito')
    for (const path of ['/', '/form/b_x', '/b/b_x?card=s_1']) {
      const r = await call(port, { path })
      assert.equal(r.status, 200, `${path}: ${r.text}`)
      assert.ok(r.text.includes('qc-board-test-page'), path)
    }
  } finally {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('起動: 数の環境変数(QC_BACKUP_KEEP・QC_BACKUP_INTERVAL_HOURS・QC_AUTO_ARCHIVE_DAYS)が数として読めなければ終了コード 2(③-A127)', () => {
  const dir = workDir()
  try {
    const config = writeConfig(dir, GOOD_JSON)
    const base = { PORT: '5999', QC_DATA_DIR: join(dir, 'data'), QC_GEMBASE_CONFIG: config, QC_GEMBASE_INTAKE_TOKEN: 'a', QC_GEMBASE_REQUEST_TOKEN: 'b' }
    for (const [name, bad] of [
      ['QC_BACKUP_KEEP', '0'],
      ['QC_BACKUP_KEEP', '-3'],
      ['QC_BACKUP_KEEP', 'many'],
      ['QC_BACKUP_INTERVAL_HOURS', 'daily'],
      ['QC_AUTO_ARCHIVE_DAYS', 'x14'],
      ['QC_REQUESTER_UPLOADS_PER_HOUR', '0'],
      ['QC_UPLOAD_ORPHAN_HOURS', 'day']
    ] as const) {
      const r = runToExit(cleanEnv({ ...base, [name]: bad }))
      assert.equal(r.status, 2, `${name}=${bad}: ${r.stderr}`)
      assert.ok(r.stderr.includes(name), r.stderr)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('起動: バックアップ先に書けないと、失敗が管理者の /api/health/detail に出る(認証なしの /api/health は件数・degraded だけ)(③-A56)', async () => {
  const dir = workDir()
  const fake = await fakeCognitoOverHttp()
  const port = await freePort()
  const config = writeConfig(dir, GOOD_JSON)
  mkdirSync(join(dir, 'data'), { recursive: true })
  // バックアップ先を「ファイルの下」にして、フォルダを作れないようにする
  writeFileSync(join(dir, 'a-file'), 'x')
  const logs: string[] = []
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
    cwd: ROOT,
    env: cleanEnv({
      PORT: String(port),
      QC_DATA_DIR: join(dir, 'data'),
      QC_BACKUP_DIR: join(dir, 'a-file', 'bk'),
      QC_GEMBASE_CONFIG: config,
      QC_GEMBASE_INTAKE_TOKEN: 'a',
      QC_GEMBASE_REQUEST_TOKEN: 'b',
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
    const login = await call(port, { method: 'POST', path: '/api/auth/login', body: { username: 'alice', password: PW }, headers: { origin: publicUrl } })
    const cookie = String(login.headers['set-cookie']?.[0]).split(';')[0]!
    // 起動の 5 秒後に 1 回目のバックアップが走って失敗する
    await waitFor(child, logs, '[backup] failed')
    const detail = (await call(port, { path: '/api/health/detail', headers: { cookie } })).json() as { backup: { enabled: boolean; degraded: boolean; lastBackup: { ok: boolean; errorName: string } | null; lastOkAt: string | null } }
    assert.equal(detail.backup.enabled, true)
    assert.equal(detail.backup.lastBackup?.ok, false)
    assert.match(detail.backup.lastBackup?.errorName ?? '', /^[A-Z_]+$|Error$/)
    assert.equal(detail.backup.lastOkAt, null)
    assert.equal(detail.backup.degraded, false, '失敗してすぐは degraded にしない(24 時間成功が無いとき)')
    const pub = await call(port, { path: '/api/health' })
    assert.ok(!pub.text.includes('backup') && !pub.text.includes('a-file'), pub.text)
    // 失敗の文(絶対パス入り)はログに出ない
    const failedLine = logs.join('').split(/\r?\n/).find((l) => l.includes('[backup] failed')) ?? ''
    assert.ok(failedLine !== '' && !failedLine.includes('a-file') && !failedLine.includes('bk'), failedLine)
    // 手動のバックアップの失敗の応答も、固定の文
    const manual = await call(port, { method: 'POST', path: '/api/admin/backup', body: {}, headers: { cookie, origin: publicUrl } })
    assert.equal(manual.status, 500)
    assert.ok(!manual.text.includes('a-file'), manual.text)
  } finally {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    await close(fake.server)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('起動: data/client-key が壊れている(空)と、鍵の値を出さずに終了コード 2(③-A126)', () => {
  const dir = workDir()
  try {
    const config = writeConfig(dir, GOOD_JSON)
    mkdirSync(join(dir, 'data'), { recursive: true })
    writeFileSync(join(dir, 'data', 'client-key'), '')
    const r = runToExit(cleanEnv({ PORT: '5999', QC_DATA_DIR: join(dir, 'data'), QC_GEMBASE_CONFIG: config, QC_GEMBASE_INTAKE_TOKEN: 'a', QC_GEMBASE_REQUEST_TOKEN: 'b' }))
    assert.equal(r.status, 2, r.stderr)
    assert.ok(r.stderr.includes('起動できません') && r.stderr.includes('client-key'), r.stderr)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('起動: PORT が無い(未設定・空)と、既定のポートで動かさず、run.ps1 と同じ文で終了コード 2(③-A139)', () => {
  const dir = workDir()
  try {
    const config = writeConfig(dir, GOOD_JSON)
    const base = { QC_DATA_DIR: join(dir, 'data'), QC_GEMBASE_CONFIG: config, QC_GEMBASE_INTAKE_TOKEN: 'a', QC_GEMBASE_REQUEST_TOKEN: 'b' }
    const ps1 = readFileSync(join(ROOT, 'scripts', 'windows', 'run.ps1'), 'utf8')
    const sentence = ps1.match(/Stop-Setup '([^']+)'/)![1]!
    for (const env of [cleanEnv(base), cleanEnv({ ...base, PORT: '  ' })]) {
      const r = runToExit(env)
      assert.equal(r.status, 2, r.stderr)
      assert.ok(r.stderr.includes(sentence), `run.ps1 と同じ文が無い: ${r.stderr}`)
      assert.equal(r.stdout.includes('3000') || r.stderr.includes('port=3000'), false, '既定の 3000 で待ち受けた')
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('起動: ログインの失敗の鍵の配線。前段なしは IP を鍵にしない / QC_BEHIND_HTTPS_PROXY=1 は X-Forwarded-For の IP も鍵(③-A129)', async () => {
  const dir = workDir()
  const fake = await fakeCognitoOverHttp()
  const config = writeConfig(dir, GOOD_JSON)
  mkdirSync(join(dir, 'data'), { recursive: true })
  const start = async (extra: Record<string, string>) => {
    const port = await freePort()
    const logs: string[] = []
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
      cwd: ROOT,
      env: cleanEnv({
        PORT: String(port),
        QC_DATA_DIR: join(dir, 'data'),
        QC_GEMBASE_CONFIG: config,
        QC_GEMBASE_INTAKE_TOKEN: 'a',
        QC_GEMBASE_REQUEST_TOKEN: 'b',
        QC_COGNITO_ENDPOINT: `${fake.base}/`,
        QC_COGNITO_JWKS_URI: `${fake.base}/jwks.json`,
        ...extra
      }),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    child.stdout!.on('data', (c: Buffer) => logs.push(c.toString('utf8')))
    child.stderr!.on('data', (c: Buffer) => logs.push(c.toString('utf8')))
    await waitFor(child, logs, 'auth=cognito')
    const login = async (username: string, password: string, ip: string): Promise<number> =>
      (await call(port, { method: 'POST', path: '/api/auth/login', body: { username, password }, headers: { origin: `http://127.0.0.1:${port}`, 'x-forwarded-for': ip } })).status
    return { child, login }
  }
  const stop = async (child: ChildProcess): Promise<void> => {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
  }
  try {
    const direct = await start({})
    try {
      for (let i = 0; i < 31; i++) assert.equal(await direct.login(`d-${i}`, 'wrong', '203.0.113.10'), 401, `前段なし ${i + 1} 回目`)
      assert.equal(await direct.login('alice', PW, '203.0.113.10'), 200)
    } finally {
      await stop(direct.child)
    }
    const proxied = await start({ QC_BEHIND_HTTPS_PROXY: '1' })
    try {
      for (let i = 0; i < 30; i++) assert.equal(await proxied.login(`p-${i}`, 'wrong', '203.0.113.10'), 401, `前段あり ${i + 1} 回目`)
      assert.equal(await proxied.login('alice', PW, '203.0.113.10'), 429)
      assert.equal(await proxied.login('alice', PW, '203.0.113.20'), 200)
    } finally {
      await stop(proxied.child)
    }
  } finally {
    await close(fake.server)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
