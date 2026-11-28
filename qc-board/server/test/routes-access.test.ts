/**
 * 入口の網羅(③-A137)。起動した本物のサーバー(server/src/index.ts)に登録された HTTP の道と WebSocket の upgrade を全部列挙し、
 * 下の表(誰が使えるか)と突き合わせる。道や app.use の処理を足して表に書かなければ落ちる。
 * 公開でない道は、未ログインと依頼者で実際に叩いて、表のとおりに断る・通すことを確かめる。
 * 一覧は fixtures/route-dump.mjs(起動に --import で差し込む。server/src は変えない)が書き出す。
 * 道を足したら: ROUTES に 1 行足す(access は、依頼者に開くつもりが無ければ 'admin')。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebSocket } from 'ws'
import { startFakeGembase } from '../../scripts/fake-gembase.mjs'
import { SERVER_START_GUARD_MS, cleanEnv, fakeCognitoOverHttp, freePort, waitFor } from './boot-helper'
import { close, wsAttempt } from './http-helper'

const ROOT = resolve(import.meta.dirname, '..', '..')
const HOOK = pathToFileURL(join(import.meta.dirname, 'fixtures', 'route-dump.mjs')).href
const TSX = pathToFileURL(join(ROOT, 'node_modules/tsx/dist/esm/index.mjs')).href
const PW = 'Pw-SECRET-do-not-leak-1'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const MSG_LOGIN_REQUIRED = 'ログインが必要です'
const MSG_FORBIDDEN = 'この操作の権限がありません'

/** 試験で作る実物の id(断られる要求にも、在る物の id を使う) */
interface Ids {
  room: string
  template: string
  version: string
  /** 依頼者が自分で出した依頼のカード */
  card: string
}

/**
 * - public: ログインなしで使える。status はログインなしで叩いたときの応答
 * - signed-in: ログインしていれば誰でも。requester は依頼者への応答
 * - requester: 依頼者も使える(中身は道の中で自分の物に絞る)。requester は、依頼者が自分の物を叩いたときの応答
 * - admin: 管理者だけ。依頼者は 403
 */
type Route = { url: (ids: Ids) => string; body?: unknown; raw?: Buffer } & (
  | { access: 'public'; status: number }
  | { access: 'signed-in' | 'requester'; requester: number }
  | { access: 'admin' }
)

const at = (path: string) => (): string => path
const room = (tail: string) => (ids: Ids): string => `/api/rooms/${ids.room}${tail}`

const ROUTES: Record<string, Route> = {
  'GET /api/health': { access: 'public', url: at('/api/health'), status: 200 },
  'POST /api/auth/login': { access: 'public', url: at('/api/auth/login'), body: { username: 'alice', password: PW }, status: 200 },
  'POST /api/auth/logout': { access: 'public', url: at('/api/auth/logout'), body: {}, status: 200 },
  // 画面(ビルド済みのクライアント)。api/ 以外の道は、どれも同じ index.html
  'GET /^\\/(?!api\\/).*/': { access: 'public', url: at('/form/b_x'), status: 200 },

  'GET /api/auth/me': { access: 'signed-in', url: at('/api/auth/me'), requester: 200 },
  'GET /api/board-config': { access: 'signed-in', url: at('/api/board-config'), requester: 200 },

  // 依頼フォームに要る物(論点 B2)。本体の空の依頼は、中身の検査の 400 まで届く
  'POST /api/rooms/:id/requests': { access: 'requester', url: room('/requests'), body: {}, requester: 400 },
  'GET /api/rooms/:id/cards/:shapeId': { access: 'requester', url: (i) => `/api/rooms/${i.room}/cards/${i.card}`, requester: 200 },
  'PUT /api/uploads/:id': { access: 'requester', url: at('/api/uploads/own2.png'), raw: PNG, requester: 200 },
  'GET /api/uploads/:id': { access: 'requester', url: at('/api/uploads/own.png'), requester: 200 },

  'GET /api/health/detail': { access: 'admin', url: at('/api/health/detail') },
  'GET /api/rooms': { access: 'admin', url: at('/api/rooms') },
  'POST /api/rooms': { access: 'admin', url: at('/api/rooms'), body: { name: '依頼者の部屋' } },
  'GET /api/rooms/:id/requests': { access: 'admin', url: room('/requests') },
  'POST /api/rooms/:id/cards/:shapeId/send': { access: 'admin', url: (i) => `/api/rooms/${i.room}/cards/${i.card}/send`, body: {} },
  'POST /api/rooms/:id/cards/:shapeId/intake-state': {
    access: 'admin',
    url: (i) => `/api/rooms/${i.room}/cards/${i.card}/intake-state`,
    body: { to: '取消', reason: '試験' }
  },
  'GET /api/rooms/:id/history': { access: 'admin', url: room('/history') },
  'GET /api/rooms/:id/versions': { access: 'admin', url: room('/versions') },
  'POST /api/rooms/:id/versions': { access: 'admin', url: room('/versions'), body: { name: '依頼者の版' } },
  'POST /api/rooms/:id/versions/:vid/restore': { access: 'admin', url: (i) => `/api/rooms/${i.room}/versions/${i.version}/restore`, body: {} },
  'DELETE /api/rooms/:id/versions/:vid': { access: 'admin', url: (i) => `/api/rooms/${i.room}/versions/${i.version}` },
  'GET /api/templates': { access: 'admin', url: at('/api/templates') },
  'POST /api/templates': { access: 'admin', url: at('/api/templates'), body: { name: '依頼者の雛形', shapes: [{ type: 'text' }] } },
  'DELETE /api/templates/:id': { access: 'admin', url: (i) => `/api/templates/${i.template}` },
  'POST /api/admin/backup': { access: 'admin', url: at('/api/admin/backup'), body: {} },
  'POST /api/admin/archive': { access: 'admin', url: at('/api/admin/archive'), body: { days: 0 } }
}

/** WebSocket の入口(express の道ではない。ws.ts が upgrade を受ける)。管理者だけ */
const UPGRADE_PATH = '/api/connect/:roomId'

/**
 * 道ではない処理(app.use)。登録の順の「道 関数名」: Host・Origin の検査 / セキュリティヘッダ / 静的配信 / エラーの受け皿。
 * app.use で応答する処理を足すと、ここと合わずに落ちる
 */
const MIDDLEWARE = ['/ ', '/ ', '/ serveStatic', '/ errorHandler']

type Entry = { kind: 'route'; method: string; path: string } | { kind: 'use'; path: string; name: string }
interface Dump {
  servers: number
  requestListeners: number
  upgradeListeners: number
  entries: Entry[]
}
const routeKeys = (dump: Dump): string[] => dump.entries.flatMap((e) => (e.kind === 'route' ? [`${e.method} ${e.path}`] : []))
const uses = (dump: Dump): string[] => dump.entries.flatMap((e) => (e.kind === 'use' ? [`${e.path} ${e.name}`] : []))

test('③-A137: 一覧の書き出しは、前の道を付けて載せたルーター(入れ子も)と、道に付けた処理を、道ごと読み取る', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qc-routes-'))
  try {
    const file = join(dir, 'dump.json')
    const code = `
      import express from 'express'
      import { createServer } from 'node:http'
      const app = express(), outer = express.Router(), inner = express.Router()
      inner.delete('/y/:id', () => {})
      inner.all('/z', () => {})
      outer.get('/x', () => {})
      outer.use('/in', inner)
      app.use('/api/pre', outer)
      app.use('/api/mw', function extra() {})
      const s = createServer(app)
      s.listen(0, '127.0.0.1', () => s.close())
    `
    const r = spawnSync(process.execPath, ['--import', HOOK, '--input-type=module', '-e', code], {
      cwd: ROOT,
      env: cleanEnv({ QC_TEST_ROUTE_DUMP: file }),
      encoding: 'utf8',
      timeout: SERVER_START_GUARD_MS
    })
    assert.equal(r.status, 0, r.stderr)
    const dump = JSON.parse(readFileSync(file, 'utf8')) as Dump
    assert.deepEqual(routeKeys(dump), ['GET /api/pre/x', 'DELETE /api/pre/in/y/:id', 'ALL /api/pre/in/z'])
    assert.deepEqual(uses(dump), ['/api/mw extra'])
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('③-A137: 起動した本物のサーバーの入口は、表に全部あり、未ログイン・依頼者への応答が表のとおり', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'qc-routes-'))
  const fake = await fakeCognitoOverHttp({ alice: { password: PW, groups: ['inspection-admin'] }, bob: { password: PW, groups: ['requester'] } })
  const gembase = await startFakeGembase({
    tokens: { 'board-token': { label: 'board', apps: ['intake'] }, 'view-token': { label: 'view', apps: ['request'], write: false } }
  })
  // 画面の道(SPA)も登録されるよう、ビルドの代わりを置いたフォルダで起動する
  const work = join(dir, 'work')
  mkdirSync(join(work, 'dist', 'client'), { recursive: true })
  writeFileSync(join(work, 'dist', 'client', 'index.html'), '<!doctype html><title>qc-board-test-page</title>')
  mkdirSync(join(dir, 'data'), { recursive: true })
  const config = join(dir, 'gembase.json')
  writeFileSync(
    config,
    JSON.stringify({
      apiBase: gembase.url,
      recordUrl: `${gembase.url}/app/intake/{id}`,
      cognito: { region: 'ap-northeast-1', userPoolId: 'ap-northeast-1_TESTPOOL', clientId: 'testclientid' }
    })
  )
  const port = await freePort()
  const origin = `http://127.0.0.1:${port}`
  const dumpFile = join(dir, 'routes.json')
  const logs: string[] = []
  const child = spawn(process.execPath, ['--import', TSX, '--import', HOOK, join(ROOT, 'server/src/index.ts')], {
    cwd: work,
    env: cleanEnv({
      PORT: String(port),
      QC_DATA_DIR: join(dir, 'data'),
      QC_GEMBASE_CONFIG: config,
      QC_GEMBASE_INTAKE_TOKEN: 'board-token',
      QC_GEMBASE_REQUEST_TOKEN: 'view-token',
      QC_COGNITO_ENDPOINT: `${fake.base}/`,
      QC_COGNITO_JWKS_URI: `${fake.base}/jwks.json`,
      QC_TEST_ROUTE_DUMP: dumpFile
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout!.on('data', (c: Buffer) => logs.push(c.toString('utf8')))
  child.stderr!.on('data', (c: Buffer) => logs.push(c.toString('utf8')))

  /** 画面と同じ Origin を付けて叩く(Origin の検査の 403 と、役割の 403 を取り違えないように) */
  const send = async (method: string, path: string, opts: { cookie?: string; body?: unknown; raw?: Buffer } = {}) => {
    const headers: Record<string, string> = { origin, ...(opts.cookie ? { cookie: opts.cookie } : {}) }
    const init: RequestInit = { method, headers }
    if (opts.raw) {
      headers['content-type'] = 'image/png'
      init.body = new Uint8Array(opts.raw)
    } else if (opts.body !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(opts.body)
    }
    const res = await fetch(`${origin}${path}`, init)
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try {
      json = JSON.parse(text) as Record<string, unknown>
    } catch {
      /* JSON でない応答(画面・画像・空) */
    }
    return { status: res.status, text, json, setCookie: res.headers.getSetCookie()[0]?.split(';')[0] ?? '' }
  }

  try {
    await waitFor(child, logs, 'auth=cognito')
    const dump = JSON.parse(readFileSync(dumpFile, 'utf8')) as Dump

    await t.test('一覧と表が一致する(HTTP の道・道でない処理・サーバーと聞き手の数)', () => {
      const found = routeKeys(dump)
      assert.deepEqual(found.filter((k) => !Object.hasOwn(ROUTES, k)), [], '表(ROUTES)に無い道がある。誰が使えるかを決めて足す')
      assert.deepEqual(Object.keys(ROUTES).filter((k) => !found.includes(k)), [], '表にあって、登録されていない道がある')
      assert.deepEqual(found.filter((k, i) => found.indexOf(k) !== i), [], '同じ道が 2 回登録されている')
      assert.deepEqual(uses(dump), MIDDLEWARE, '道でない処理(app.use)が表と違う')
      assert.deepEqual([dump.servers, dump.requestListeners, dump.upgradeListeners], [1, 1, 1], 'express の外の入口が増えた')
    })

    // ---- 実物を 1 つずつ用意する -------------------------------------------
    const signIn = async (username: string): Promise<string> => {
      const r = await send('POST', '/api/auth/login', { body: { username, password: PW } })
      assert.equal(r.status, 200, r.text)
      return r.setCookie
    }
    const admin = await signIn('alice')
    const requester = await signIn('bob')
    const made = async (cookie: string, path: string, body: unknown): Promise<string> => {
      const r = await send('POST', path, { cookie, body })
      assert.equal(r.status, 201, `${path}: ${r.text}`)
      return String(r.json['id'])
    }
    const roomId = await made(admin, '/api/rooms', { name: 'ボード1' })
    const templateId = await made(admin, '/api/templates', { name: '雛形1', shapes: [{ type: 'text' }] })
    const versionId = await made(admin, `/api/rooms/${roomId}/versions`, { name: '版1' })
    assert.equal((await send('PUT', '/api/uploads/own.png', { cookie: requester, raw: PNG })).status, 200)
    const cardId = await made(requester, `/api/rooms/${roomId}/requests`, {
      title: '試験の依頼',
      requester: '依頼者1',
      project: '試験工事',
      partNo: 'Z9-M0001',
      inspMethod: '外観',
      qty: '1',
      dueDate: '2026-12-01'
    })
    const ids: Ids = { room: roomId, template: templateId, version: versionId, card: cardId }
    /** 雛形・版・部屋の id の一覧(管理者で読む)。依頼者の要求の前後で変わらないこと */
    const stored = async (): Promise<string[][]> =>
      Promise.all(
        ['/api/templates', `/api/rooms/${roomId}/versions`, '/api/rooms'].map(async (path) =>
          ((await send('GET', path, { cookie: admin })).json as unknown as Array<{ id: string }>).map((x) => x.id).sort()
        )
      )
    const before = await stored()
    assert.deepEqual([before[0], before[1]], [[templateId], [versionId]])
    assert.ok(before[2]!.includes(roomId))

    for (const [key, route] of Object.entries(ROUTES)) {
      await t.test(`${route.access}: ${key}`, async () => {
        const method = key.split(' ')[0]!
        const opts = { ...(route.body === undefined ? {} : { body: route.body }), ...(route.raw ? { raw: route.raw } : {}) }
        const anon = await send(method, route.url(ids), opts)
        if (route.access === 'public') {
          assert.equal(anon.status, route.status, anon.text)
          return
        }
        assert.deepEqual([anon.status, anon.json['error']], [401, MSG_LOGIN_REQUIRED], `未ログイン: ${anon.text}`)
        const asRequester = await send(method, route.url(ids), { ...opts, cookie: requester })
        if (route.access === 'admin') assert.deepEqual([asRequester.status, asRequester.json['error']], [403, MSG_FORBIDDEN], `依頼者: ${asRequester.text}`)
        else assert.equal(asRequester.status, route.requester, `依頼者: ${asRequester.text}`)
      })
    }

    await t.test('依頼者に断った操作(雛形・版の削除、版の復元、部屋・版・雛形の追加)は、何も変えていない', async () => {
      assert.deepEqual(await stored(), before)
    })

    await t.test(`admin: UPGRADE ${UPGRADE_PATH}(未ログインは応答なしで切る・依頼者は 403)。ほかの道への upgrade は管理者でも切る`, async () => {
      const path = UPGRADE_PATH.replace(':roomId', roomId)
      assert.deepEqual(await wsAttempt(port, { origin, roomId }), { kind: 'dropped' })
      assert.deepEqual(await wsAttempt(port, { origin, roomId, cookie: requester }), { kind: 'rejected', status: 403 })
      assert.deepEqual(await wsAttempt(port, { origin, roomId, cookie: admin }), { kind: 'open' })
      for (const other of ['/', '/api/rooms', '/api/connect', `${path}/more`, '/api/other/x']) {
        const outcome = await new Promise<string>((done) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}${other}`, { headers: { Cookie: admin }, origin })
          ws.on('open', () => {
            done('open')
            ws.close()
          })
          ws.on('error', () => done('closed'))
        })
        assert.equal(outcome, 'closed', other)
      }
    })
  } finally {
    child.kill()
    await new Promise((r) => setTimeout(r, 200))
    await gembase.close()
    await close(fake.server)
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
