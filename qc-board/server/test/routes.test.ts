/**
 * ボードの道(routes/rooms.ts・routes/intake-state.ts・routes/admin.ts)の試験。
 * 本物の Auth(作り物の Cognito)・RoomManager(一時フォルダ)・createBoardSync(作り物の gembase と時計)をつなぎ、
 * アプリをポート 0 で listen して HTTP で叩く。番号を待つ 10 秒は、作り物の時計を進めるだけで過ぎる。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as Y from 'yjs'
import { Auth } from '../src/auth'
import { GembaseError } from '../src/gembase/client'
import { healthRoutes } from '../src/health'
import { createBoardSync, type BoardSync } from '../src/gembase/sync'
import { originGuard } from '../src/origin'
import { HourlyQuota } from '../src/quota'
import { RoomManager, type Room } from '../src/rooms'
import { adminRoutes } from '../src/routes/admin'
import { intakeStateRoutes } from '../src/routes/intake-state'
import { roomRoutes } from '../src/routes/rooms'
import { templateRoutes } from '../src/routes/templates'
import { versionRoutes } from '../src/routes/versions'
import { defaultsFor, type RequestCardShape } from '../../shared/shapes'
import { CLIENT_ID, POOL_ID, REGION, createFakeCognito } from './cognito-fake'
import { call, close, listen, type Reply } from './http-helper'
import { Client, FakeClock, FakeGembase, PUBLIC_URL, REQUEST_TOKEN, SECRET, TOKEN, user } from './sync-harness'

const PW = 'Pw-SECRET-do-not-leak-1'
const RECORD_URL = 'https://gembase.test/#/intake/{id}'
const MSG_AFTER_SORT = '仕分け後は朝の画面で操作してください'

/** 依頼フォームの本文(値は作り物) */
const FORM = {
  project: '試験工事',
  requester: '試験者',
  dept: '試験部',
  partNo: 'Z9-M0001',
  lot: 'L1',
  qty: '3',
  inspMethod: '外観',
  weldNo: '',
  title: '試験依頼',
  dueDate: '2026-12-01',
  priority: '至急',
  note: '試験のメモ',
  images: []
}

interface Fixture {
  dir: string
  server: Server
  port: number
  publicUrl: string
  auth: Auth
  rm: RoomManager
  sync: BoardSync
  gembase: FakeGembase
  clock: FakeClock
  room: Room
  /** 添付の置き場(フォームが、添付の id のファイルがあるかを見る)と、上げた人の覚えの置き場(自分が上げた物だけ紐付ける) */
  uploadDir: string
  ownerDir: string
  /** 雛形の保存先(data/templates.json の代わり) */
  templatesFile: string
  /** 標準出力・標準エラーに出た物(トークンが無いことを見る) */
  logs: string[]
  admin: string
  member: string
  sidOf(cookie: string): string
  post(path: string, cookie: string | undefined, body: unknown, headers?: Record<string, string>): Promise<Reply>
  get(path: string, cookie?: string): Promise<Reply>
  dispose(): Promise<void>
}

async function fixture(over: { auth?: (a: Auth) => Auth; requestQuota?: HourlyQuota } = {}): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-routes-'))
  const uploadDir = join(dir, 'uploads-x')
  const ownerDir = join(dir, 'owners-x')
  const templatesFile = join(dir, 'templates-x.json')
  await mkdir(uploadDir, { recursive: true })
  await mkdir(ownerDir, { recursive: true })
  const logs: string[] = []
  const restores = (['log', 'error', 'warn', 'info'] as const).map((k) => mock.method(console, k, (...args: unknown[]) => void logs.push(args.map(String).join(' '))))
  const cognito = createFakeCognito()
  cognito.users.set('admin1', { password: PW, groups: ['inspection-admin'] })
  cognito.users.set('member1', { password: PW, groups: ['requester'] })
  cognito.users.set('member2', { password: PW, groups: ['requester'] })
  const auth = Auth.init({
    secret: 'test-secret-0123456789abcdef',
    cognito: { region: REGION, userPoolId: POOL_ID, clientId: CLIENT_ID },
    fetchImpl: cognito.fetchImpl,
    log: (line) => void logs.push(line)
  })
  const routeAuth = over.auth ? over.auth(auth) : auth
  const rooms = new RoomManager(dir)
  const gembase = new FakeGembase()
  const clock = new FakeClock()
  const sync = createBoardSync({
    rooms,
    gembase,
    auth,
    config: { intakeToken: TOKEN, requestToken: REQUEST_TOKEN, publicUrl: PUBLIC_URL, retrySec: 30 },
    clientKey: SECRET,
    now: clock.now,
    setTimer: clock.setTimer
  })
  await sync.start()
  const meta = await rooms.create('試験ボード')
  const room = (await rooms.get(meta.id))!

  const server = createServer()
  const port = await listen(server)
  const publicUrl = `http://127.0.0.1:${port}`
  const app = express()
  app.use(originGuard(publicUrl, port))
  // 番号を待つ間は、実時間ではなく作り物の時計を進める(setImmediate を挟んで、gembase への送信の続きを先に走らせる)
  const sleepClock = {
    now: clock.now,
    sleep: async (ms: number): Promise<void> => {
      await new Promise((r) => setImmediate(r))
      await clock.advance(ms)
    }
  }
  app.use(healthRoutes(routeAuth, { rooms, sync, version: 'test' }))
  app.use(roomRoutes(routeAuth, rooms, { sync, recordUrl: RECORD_URL, clock: sleepClock, uploadDir, ownerDir, ...(over.requestQuota ? { requestQuota: over.requestQuota } : {}) }))
  app.use(intakeStateRoutes(routeAuth, rooms, { gembase, sync }))
  app.use(adminRoutes(routeAuth, rooms, async () => null))
  app.use(versionRoutes(routeAuth, rooms))
  app.use(templateRoutes(routeAuth, templatesFile))
  server.on('request', app)

  const cookieFor = async (name: string): Promise<string> => (await auth.login(name, PW)).cookie.split(';')[0]!
  const f: Fixture = {
    dir,
    server,
    port,
    publicUrl,
    auth,
    rm: rooms,
    sync,
    gembase,
    clock,
    room,
    uploadDir,
    ownerDir,
    templatesFile,
    logs,
    admin: await cookieFor('admin1'),
    member: await cookieFor('member1'),
    sidOf: (cookie) => auth.userFromRequest({ headers: { cookie } } as never)!.sid,
    post: (path, cookie, body, headers = {}) => call(port, { method: 'POST', path, body, headers: { origin: publicUrl, ...(cookie ? { cookie } : {}), ...headers } }),
    get: (path, cookie) => call(port, { path, headers: cookie ? { cookie } : {} }),
    async dispose() {
      gembase.releaseAll()
      await close(server)
      await sync.stop()
      await rooms.closeAll()
      for (const r of restores) r.mock.restore()
      await rm(dir, { recursive: true, force: true })
    }
  }
  return f
}

/** 添付のファイルと、上げた人の覚えを置く(owner が null なら覚え無し = 上げた人が分からない昔のファイル) */
async function putUpload(f: Fixture, id: string, owner: string | null = 'member1'): Promise<void> {
  await writeFile(join(f.uploadDir, id), 'x')
  if (owner !== null) await writeFile(join(f.ownerDir, id), owner)
}

async function withFixture(fn: (f: Fixture) => Promise<void>, over: Parameters<typeof fixture>[0] = {}): Promise<void> {
  const f = await fixture(over)
  try {
    await fn(f)
  } finally {
    await f.dispose()
  }
}

const formPath = (f: Fixture): string => `/api/rooms/${f.room.id}/requests`
const cardPath = (f: Fixture, shapeId: string): string => `/api/rooms/${f.room.id}/cards/${shapeId}`
const statePath = (f: Fixture, shapeId: string): string => `${cardPath(f, shapeId)}/intake-state`

/** フォームから受付を作り、番号が付くまで進める。作ったカードの id を返す */
async function createLinked(f: Fixture, body: Record<string, unknown> = {}): Promise<string> {
  const r = await f.post(formPath(f), f.member, { ...FORM, ...body })
  assert.equal(r.status, 201, r.text)
  const { id, no } = r.json() as { id: string; no: string }
  assert.match(no, /^R-\d{4}$/)
  return id
}

const protectedOf = (f: Fixture, id: string) => {
  const c = f.room.getCard(id)!
  return { no: c.no, gembaseId: c.gembaseId, gembaseRevision: c.gembaseRevision, status: c.status, intakeState: c.intakeState, syncState: c.syncState, syncError: c.syncError }
}

// ---- 既定のボード ----------------------------------------------------------------
test('既定のボードは「ボード1」だけ(部署名を既定にしない)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qc-rooms-'))
  const log = mock.method(console, 'log', () => undefined)
  try {
    const rooms = new RoomManager(dir)
    await rooms.init()
    assert.deepEqual((await rooms.list()).map((m) => m.name), ['ボード1'])
  } finally {
    log.mock.restore()
    await rm(dir, { recursive: true, force: true })
  }
})

// ---- 依頼フォーム ------------------------------------------------------------------
test('フォーム: 必須の欠けは 400 と文(errors)で断り、カードも作らず gembase にも送らない', async () => {
  await withFixture(async (f) => {
    const r = await f.post(formPath(f), f.member, { ...FORM, project: '', partNo: '  ', inspMethod: '', dueDate: 'あした' })
    assert.equal(r.status, 400)
    const { errors } = r.json() as { errors: string[] }
    assert.ok(errors.includes('工事名を入れてください'), String(errors))
    assert.ok(errors.includes('品番を入れてください'))
    assert.ok(errors.includes('検査方法を選んでください'))
    assert.ok(errors.some((e) => e.includes('希望納期')))
    assert.deepEqual(Object.keys(r.json() as object), ['errors'])
    // UT は溶接線が要る・数量は数
    const ut = await f.post(formPath(f), f.member, { ...FORM, inspMethod: 'UT', weldNo: '', qty: 'たくさん' })
    assert.equal(ut.status, 400)
    assert.ok((ut.json() as { errors: string[] }).errors.includes('UT は溶接線を入れてください'))
    assert.ok((ut.json() as { errors: string[] }).errors.some((e) => e.includes('数量')))
    // 依頼者も必須(黙ってログイン名にしない)
    const noRequester = await f.post(formPath(f), f.member, { ...FORM, requester: '' })
    assert.equal(noRequester.status, 400)
    assert.deepEqual(f.room.listShapes(), [])
    assert.equal(f.gembase.calls.length, 0)
  })
})

test('フォーム: member だけ(未ログイン 401・Origin 違い 403)。本文が壊れていれば固定の文で 400', async () => {
  await withFixture(async (f) => {
    assert.equal((await f.post(formPath(f), undefined, FORM)).status, 401)
    assert.equal((await f.post(formPath(f), f.member, FORM, { origin: 'http://evil.test' })).status, 403)
    const broken = await call(f.port, { method: 'POST', path: formPath(f), rawJson: '{"project":', headers: { cookie: f.member, origin: f.publicUrl } })
    assert.equal(broken.status, 400)
    assert.deepEqual(broken.json(), { error: 'リクエストの形が正しくありません' })
    assert.deepEqual(f.room.listShapes(), [])
  })
})

test('フォーム: ボードが無ければ 404', async () => {
  await withFixture(async (f) => {
    const r = await f.post('/api/rooms/b_nothing/requests', f.member, FORM)
    assert.equal(r.status, 404)
    assert.equal(f.gembase.calls.length, 0)
  })
})

test('フォーム: 同じ submissionId の再送(応答が途中で切れたあと)は新しいカードも gembase の受付も作らず、同じカードの状態を返す', async () => {
  await withFixture(async (f) => {
    const sub = 'sub_0123456789abcdef'
    const first = await f.post(formPath(f), f.member, { ...FORM, submissionId: sub })
    assert.equal(first.status, 201, first.text)
    const again = await f.post(formPath(f), f.member, { ...FORM, submissionId: sub, note: '再送で本文が変わっても作り直さない' })
    assert.equal(again.status, 201, again.text)
    assert.deepEqual(again.json(), first.json(), '同じカードの同じ状態')
    assert.equal(f.room.listShapes().filter((s) => s.type === 'request-card').length, 1, 'カードは 1 枚')
    assert.equal(f.gembase.calls.length, 1, 'gembase への作成は 1 回')
    // 別の submissionId・submissionId なし(古い画面)は、これまでどおり別のカード
    const other = await f.post(formPath(f), f.member, { ...FORM, submissionId: 'sub_other_0123456789' })
    assert.notEqual((other.json() as { id: string }).id, (first.json() as { id: string }).id)
    const none = await f.post(formPath(f), f.member, FORM)
    assert.equal(none.status, 201)
    assert.equal(f.room.listShapes().filter((s) => s.type === 'request-card').length, 3)
  })
})

test('フォーム: 最初の応答がまだ番号を待っている間に同じ submissionId が来ても、カードは 1 枚', async () => {
  await withFixture(async (f) => {
    const sub = 'sub_concurrent_0123456'
    const release = f.gembase.hold('create') // 番号が付かず、最初の POST は待ち続ける
    const p1 = f.post(formPath(f), f.member, { ...FORM, submissionId: sub })
    await new Promise((r) => setImmediate(r))
    const p2 = f.post(formPath(f), f.member, { ...FORM, submissionId: sub })
    await new Promise((r) => setImmediate(r))
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.status, 201, r1.text)
    assert.equal(r2.status, 201, r2.text)
    assert.equal((r1.json() as { id: string }).id, (r2.json() as { id: string }).id)
    assert.equal(f.room.listShapes().filter((s) => s.type === 'request-card').length, 1)
    assert.equal(f.gembase.calls.length, 1)
  })
})

test('フォーム: submissionId は別の人には効かない(同じ id でも、その人の分は別のカード)。形が不正なら 400', async () => {
  await withFixture(async (f) => {
    const sub = 'sub_shared_0123456789'
    const a = await f.post(formPath(f), f.member, { ...FORM, submissionId: sub })
    const b = await f.post(formPath(f), f.admin, { ...FORM, submissionId: sub })
    assert.equal(a.status, 201)
    assert.equal(b.status, 201)
    assert.notEqual((a.json() as { id: string }).id, (b.json() as { id: string }).id)
    for (const bad of ['short', 'has space in it 0123456', 'x'.repeat(65), 42]) {
      const r = await f.post(formPath(f), f.member, { ...FORM, submissionId: bad })
      assert.equal(r.status, 400, String(bad))
    }
    assert.equal(f.room.listShapes().filter((s) => s.type === 'request-card').length, 2)
  })
})

// ---- 死活監視(③-A08・A10 follow-up) ----------------------------------------------------
test('/api/health: 認証なしで返すのは ok・version・degraded・件数だけ。ok は「生きている」で、壊れた部屋・gembase の不調では落とさない', async () => {
  await withFixture(async (f) => {
    const r = await f.get('/api/health')
    assert.equal(r.status, 200)
    assert.deepEqual(Object.keys(r.json() as object).sort(), ['degraded', 'ok', 'persistFailures', 'roomFailures', 'roomRecovered', 'rooms', 'version'])
    assert.deepEqual(r.json(), { ok: true, version: 'test', degraded: false, rooms: 1, roomFailures: 0, roomRecovered: 0, persistFailures: 0 })

    // 壊れた部屋: degraded と件数には出るが、ok は true のまま。部屋の id・写しの名前・理由は認証なしの応答に入らない
    const meta = await f.rm.create('壊れる部屋')
    await writeFile(join(f.dir, `${meta.id}.yjs`), new Uint8Array([1, 2, 3, 4, 5]))
    assert.equal(await f.rm.get(meta.id), null)
    const broken = await f.get('/api/health')
    assert.deepEqual(broken.json(), { ok: true, version: 'test', degraded: true, rooms: 1, roomFailures: 1, roomRecovered: 0, persistFailures: 0 })
    assert.ok(!broken.text.includes(meta.id) && !broken.text.includes('corrupt'), broken.text)
  })
})

test('/api/health/detail: 管理者だけ(未ログイン 401・依頼者 403)。部屋の id・写しの名前・理由・読み戻しの状態を返す', async () => {
  await withFixture(async (f) => {
    assert.equal((await f.get('/api/health/detail')).status, 401)
    assert.equal((await f.get('/api/health/detail', f.member)).status, 403)
    const meta = await f.rm.create('壊れる部屋')
    await writeFile(join(f.dir, `${meta.id}.yjs`), new Uint8Array([1, 2, 3, 4, 5]))
    assert.equal(await f.rm.get(meta.id), null)
    const d = await f.get('/api/health/detail', f.admin)
    assert.equal(d.status, 200)
    const body = d.json() as { ok: boolean; degraded: boolean; roomStore: { failed: Array<{ id: string; reason: string; quarantine: string }> }; sync: { pullFailing: boolean } }
    assert.equal(body.ok, true)
    assert.equal(body.degraded, true)
    assert.equal(body.roomStore.failed[0]!.id, meta.id)
    assert.ok(body.roomStore.failed[0]!.quarantine.startsWith(`${meta.id}.yjs.corrupt-`))
    assert.equal(body.sync.pullFailing, false)
  })
})

test('/api/health: gembase の読み戻しが 5 分以上失敗し続けると degraded(ok は true のまま)。読めれば戻る', async () => {
  await withFixture(async (f) => {
    await createLinked(f)
    f.gembase.queryScript = () => new GembaseError('rejected', 401, 'UNAUTHORIZED', 'token expired')
    await f.clock.advance(2 * 60_000)
    assert.equal(((await f.get('/api/health')).json() as { degraded: boolean }).degraded, false, '猶予の間は degraded にしない')
    await f.clock.advance(5 * 60_000)
    const r = (await f.get('/api/health')).json() as { ok: boolean; degraded: boolean }
    assert.equal(r.ok, true)
    assert.equal(r.degraded, true)
    const d = (await f.get('/api/health/detail', f.admin)).json() as { sync: { pullFailing: boolean; pullFailKind: string } }
    assert.equal(d.sync.pullFailing, true)
    assert.equal(d.sync.pullFailKind, 'token')
    f.gembase.queryScript = () => 'ok'
    await f.clock.advance(60_000)
    assert.equal(((await f.get('/api/health')).json() as { degraded: boolean }).degraded, false)
  })
})

test('フォーム: gembase が速ければ 201 に番号が入る。作った人の bearer で、ボードの図面ではなく受付の欄だけを送る', async () => {
  await withFixture(async (f) => {
    const t0 = f.clock.t
    const r = await f.post(formPath(f), f.member, FORM)
    assert.equal(r.status, 201, r.text)
    const body = r.json() as { id: string; no: string; syncState: string }
    assert.deepEqual(Object.keys(body).sort(), ['id', 'no', 'syncState'])
    assert.equal(body.no, 'R-0001')
    assert.equal(body.syncState, '')
    assert.ok(f.clock.t - t0 < 1000, `番号が付いたあとも待った(${f.clock.t - t0}ms)`)

    const card = f.room.getCard(body.id)!
    assert.equal(card.no, 'R-0001')
    assert.equal(card.gembaseId, '1')
    assert.equal(card.project, '試験工事')
    assert.equal(card.priority, '至急')
    assert.equal(card.requester, '試験者')
    assert.equal(card.title, '試験依頼')
    // 作った人(member1)のトークンで作る
    assert.equal(f.gembase.calls.length, 1)
    assert.deepEqual(f.gembase.calls[0]!.cred, await f.auth.credentialFor(f.sidOf(f.member)))
    assert.equal(f.gembase.calls[0]!.record['source']!.value, 'board')
  })
})

test('フォーム: 添付の画像は安全な id だけを最大 20 枚まで、横に並べて紐付ける。守る欄は入力で決められない', async () => {
  await withFixture(async (f) => {
    const images = [{ id: '../x' }, { id: 'a b' }, { id: 'ok1.png', name: '図面', w: 600, h: 300 }, ...Array.from({ length: 30 }, (_, i) => ({ id: `img${i}.png`, w: 10, h: 10 }))]
    // 添付のファイルが無い id は断られる(③-A51 follow-up)ので、有る物として置いておく
    for (const i of images) if (i.id !== '../x' && i.id !== 'a b') await putUpload(f, i.id)
    const r = await f.post(formPath(f), f.member, { ...FORM, images, no: 'R-9999', status: '完了', intakeState: '取消', gembaseId: '77', syncState: 'エラー' })
    assert.equal(r.status, 201, r.text)
    const card = f.room.getCard((r.json() as { id: string }).id)!
    assert.equal(card.linkedShapeIds.length, 20)
    const first = f.room.shapes.get(card.linkedShapeIds[0]!)!
    assert.equal(first.get('src'), '/api/uploads/ok1.png')
    assert.equal(first.get('name'), '図面')
    assert.equal(card.no, 'R-0001')
    assert.equal(card.status, '受付')
    assert.equal(card.gembaseId, '1')
    assert.equal(card.intakeState, '確定')
  })
})

// ---- 版の復元(③-A136 follow-up) ----
test('版の復元: 無い版 id の復元は 404 で、復元前の自動保存も作らず、古い版も消さない(何度繰り返しても)', async () => {
  await withFixture(async (f) => {
    const named = await Promise.all([1, 2, 3].map((i) => f.post(roomPath(f, '/versions'), f.admin, { name: `節目${i}` })))
    for (const r of named) assert.equal(r.status, 201, r.text)
    const before = ((await f.get(roomPath(f, '/versions'), f.admin)).json() as Array<{ id: string }>).map((v) => v.id).sort()
    assert.equal(before.length, 3)
    for (let i = 0; i < 60; i++) {
      const r = await f.post(roomPath(f, `/versions/v_nothing${i}/restore`), f.admin, {})
      assert.equal(r.status, 404, r.text)
    }
    assert.equal((await f.post(roomPath(f, '/versions/not-a-version/restore'), f.admin, {})).status, 404)
    const after = ((await f.get(roomPath(f, '/versions'), f.admin)).json() as Array<{ id: string }>).map((v) => v.id).sort()
    assert.deepEqual(after, before)
    // 有る版の復元は、復元前の自動保存を 1 つ足す(自動保存の印つき)
    const ok = await f.post(roomPath(f, `/versions/${before[0]}/restore`, ), f.admin, {})
    assert.equal(ok.status, 200, ok.text)
    const list = (await f.get(roomPath(f, '/versions'), f.admin)).json() as Array<{ id: string; name: string; auto?: boolean }>
    assert.equal(list.length, 4)
    assert.equal(list.filter((v) => v.auto === true && v.name === '復元前の自動保存').length, 1)
  })
})

// ---- 雛形(③-A136) ----
const tpl = (name: string) => ({ name, shapes: [{ id: 'a', type: 'note' }] })

test('雛形: 同時に登録しても 1 件も落ちない(読んで足して書くを 1 件ずつにする)', async () => {
  await withFixture(async (f) => {
    const names = Array.from({ length: 12 }, (_, i) => `雛形${i}`)
    const replies = await Promise.all(names.map((n) => f.post('/api/templates', f.admin, tpl(n))))
    for (const r of replies) assert.equal(r.status, 201, r.text)
    const list = (await f.get('/api/templates', f.admin)).json() as Array<{ name: string }>
    assert.deepEqual(list.map((t) => t.name).sort(), [...names].sort())
    // 登録と削除が重なっても、片方を失わない
    const ids = list.map((t) => (t as unknown as { id: string }).id)
    const del = await Promise.all([...ids.slice(0, 6).map((id) => call(f.port, { method: 'DELETE', path: `/api/templates/${id}`, headers: { origin: f.publicUrl, cookie: f.admin } })), ...[100, 101, 102].map((i) => f.post('/api/templates', f.admin, tpl(`追加${i}`)))])
    for (const r of del) assert.ok(r.status === 200 || r.status === 201, r.text)
    const after = (await f.get('/api/templates', f.admin)).json() as Array<{ name: string }>
    assert.equal(after.length, 12 - 6 + 3)
  })
})

test('雛形: templates.json が壊れていたら、登録は全雛形を空の一覧で上書きせず失敗し、ファイルはそのまま。一覧も 500(空の一覧に見せない)。無ければ空', async () => {
  await withFixture(async (f) => {
    assert.deepEqual((await f.get('/api/templates', f.admin)).json(), [], 'ファイルが無いのは空')
    assert.equal((await f.post('/api/templates', f.admin, tpl('最初'))).status, 201)
    const good = readFileSync(f.templatesFile, 'utf8')
    await writeFile(f.templatesFile, good.slice(0, good.length - 5)) // 書込の途中で切れた・手で壊した
    const broken = readFileSync(f.templatesFile, 'utf8')
    const post = await f.post('/api/templates', f.admin, tpl('二つ目'))
    assert.equal(post.status, 500, post.text)
    assert.equal(readFileSync(f.templatesFile, 'utf8'), broken, '壊れたファイルを上書きした')
    assert.equal((await f.get('/api/templates', f.admin)).status, 500)
    const del = await call(f.port, { method: 'DELETE', path: '/api/templates/t_x', headers: { origin: f.publicUrl, cookie: f.admin } })
    assert.equal(del.status, 500)
    assert.equal(readFileSync(f.templatesFile, 'utf8'), broken)
  })
})

test('フォーム: 添付の w・h は 1〜10000 の整数に丸め、数でなければ既定の大きさにする。画像図形の幅・高さは 1 以上(③-A133)', async () => {
  await withFixture(async (f) => {
    const cases: Array<{ id: string; w: unknown; h: unknown }> = [
      { id: 'sz_neg', w: -5, h: 200 },
      { id: 'sz_huge', w: 1e9, h: 1e9 },
      { id: 'sz_text', w: 'abc', h: null },
      { id: 'sz_frac', w: 12.6, h: 7.4 },
      { id: 'sz_zero', w: 0, h: 0 }
    ]
    for (const c of cases) await putUpload(f, c.id)
    const r = await f.post(formPath(f), f.member, { ...FORM, images: cases.map((c) => ({ ...c, name: 'a' })) })
    assert.equal(r.status, 201, r.text)
    const card = f.room.getCard((r.json() as { id: string }).id)!
    const dims = card.linkedShapeIds.map((id) => ({ w: f.room.shapes.get(id)!.get('w') as number, h: f.room.shapes.get(id)!.get('h') as number }))
    assert.equal(dims.length, cases.length)
    for (const d of dims) {
      assert.ok(Number.isInteger(d.w) && Number.isInteger(d.h), JSON.stringify(dims))
      assert.ok(d.w >= 1 && d.h >= 1 && d.w <= 300 && d.h <= 300, JSON.stringify(dims))
    }
    // 数でない物は既定の 400×300 を 300 に縮めた大きさ(300×225)
    assert.deepEqual(dims[2], { w: 300, h: 225 })
  })
})

test('フォーム: 添付の id は、自分が上げた物だけ紐付ける(他人の物・上げた人の分からない物は無視)。管理者は在る物なら紐付けられ、無い id は 400(③-A133)', async () => {
  await withFixture(async (f) => {
    await putUpload(f, 'own1', 'member1')
    await putUpload(f, 'theirs1', 'someone-else')
    await putUpload(f, 'legacy1', null)
    const img = (id: string) => ({ id, name: 'a', w: 10, h: 10 })
    // 上げた人の覚えが無い添付(昔のファイル)は、黙って落とさず、付け直しを促す 400(画面は失われた添付と同じく、その添付だけを外す)
    const legacy = await f.post(formPath(f), f.member, { ...FORM, images: [img('own1'), img('legacy1')] })
    assert.equal(legacy.status, 400, legacy.text)
    assert.deepEqual(legacy.json(), { error: 'この添付は引き継げません。もう一度添付してください', missing: ['legacy1'] })
    assert.equal(f.room.listShapes().filter((s) => s.type === 'request-card').length, 0, 'カードができた')
    // 他人の物・上げた人の覚えが無い物・そもそも無い id は、依頼者には同じ 400(同じ文)。在るかどうかを探れない。自分の物だけが通る
    const probes = []
    for (const id of ['theirs1', 'legacy1', 'nowhere1']) {
      const p = await f.post(formPath(f), f.member, { ...FORM, images: [img(id)] })
      assert.equal(p.status, 400, `${id}: ${p.text}`)
      assert.deepEqual(p.json(), { error: 'この添付は引き継げません。もう一度添付してください', missing: [id] }, id)
      probes.push(p.text.replaceAll(id, 'X'))
    }
    assert.equal(new Set(probes).size, 1, '3 つの答えは id 以外同じ')
    assert.equal(f.room.listShapes().filter((s) => s.type === 'request-card').length, 0, 'カードができた')
    const r = await f.post(formPath(f), f.member, { ...FORM, images: [img('own1')] })
    assert.equal(r.status, 201, r.text)
    const card = f.room.getCard((r.json() as { id: string }).id)!
    assert.deepEqual(card.linkedShapeIds.map((id) => f.room.shapes.get(id)!.get('src')), ['/api/uploads/own1'])
    // 自分の物で、ファイルが失われている id は従来どおり 400
    await writeFile(join(f.ownerDir, 'gone1'), 'member1')
    const lost = await f.post(formPath(f), f.member, { ...FORM, images: [img('gone1')] })
    assert.equal(lost.status, 400)
    assert.deepEqual((lost.json() as { missing: string[] }).missing, ['gone1'])
    // 管理者は、在るファイルなら持ち主を問わず紐付けられる。無ければ 400
    const adm = await f.post(formPath(f), f.admin, { ...FORM, images: [img('theirs1'), img('legacy1')] })
    assert.equal(adm.status, 201, adm.text)
    assert.equal(f.room.getCard((adm.json() as { id: string }).id)!.linkedShapeIds.length, 2)
    assert.equal((await f.post(formPath(f), f.admin, { ...FORM, images: [img('nowhere1')] })).status, 400)
  })
})

test('フォーム: どの文字欄も前後の空白を落としてカードに入れる(validateCard・mapping の読み方と同じ)。空白だけの題名は既定の題名', async () => {
  await withFixture(async (f) => {
    const padded = {
      project: '  試験工事 ',
      requester: ' 試験者  ',
      dept: '\t試験部\n',
      partNo: ' Z9-M0001 ',
      lot: ' L1 ',
      qty: ' 3 ',
      inspMethod: ' UT ',
      weldNo: ' W-1 ',
      title: '  試験依頼 ',
      note: '\n  試験のメモ  \n',
      dueDate: ' 2026-12-01 '
    }
    const r = await f.post(formPath(f), f.member, { ...FORM, ...padded })
    assert.equal(r.status, 201, r.text)
    const card = f.room.getCard((r.json() as { id: string }).id)!
    assert.deepEqual(
      { project: card.project, requester: card.requester, dept: card.dept, partNo: card.partNo, lot: card.lot, qty: card.qty, inspMethod: card.inspMethod, weldNo: card.weldNo, title: card.title, note: card.note, dueDate: card.dueDate },
      { project: '試験工事', requester: '試験者', dept: '試験部', partNo: 'Z9-M0001', lot: 'L1', qty: '3', inspMethod: 'UT', weldNo: 'W-1', title: '試験依頼', note: '試験のメモ', dueDate: '2026-12-01' }
    )
    const blankTitle = await f.post(formPath(f), f.member, { ...FORM, title: '   ' })
    assert.equal(blankTitle.status, 201, blankTitle.text)
    assert.equal(f.room.getCard((blankTitle.json() as { id: string }).id)!.title, '検査依頼')
    // 前の空白は長さの上限に数えない(40 文字の依頼者が、前の空白のせいで欠けない)
    const long = await f.post(formPath(f), f.member, { ...FORM, requester: `   ${'あ'.repeat(40)}` })
    assert.equal(f.room.getCard((long.json() as { id: string }).id)!.requester, 'あ'.repeat(40))
  })
})

test('フォーム: gembase が遅ければ 10 秒待って 201(no は空・送信待ち)。あとで番号が付く', async () => {
  await withFixture(async (f) => {
    const release = f.gembase.hold('create')
    const t0 = f.clock.t
    const r = await f.post(formPath(f), f.member, FORM)
    assert.equal(r.status, 201, r.text)
    const body = r.json() as { id: string; no: string; syncState: string }
    assert.equal(body.no, '')
    assert.equal(body.syncState, '送信待ち')
    const waited = f.clock.t - t0
    assert.ok(waited >= 10_000 && waited < 11_000, `待ちは 10 秒(${waited}ms)`)

    // 番号を待つ画面は GET で見る
    const before = await f.get(cardPath(f, body.id), f.member)
    assert.deepEqual(before.json(), { no: '', syncState: '送信待ち', syncError: '', status: '受付', intakeState: '' })
    release()
    await f.sync.kick(f.room.id)
    const after = await f.get(cardPath(f, body.id), f.member)
    assert.deepEqual(after.json(), { no: 'R-0001', syncState: '', syncError: '', status: '受付', intakeState: '確定' })
    assert.equal(f.gembase.calls.length, 1, '二重に作った')
  })
})

test('フォーム: gembase が入力を断ったら、10 秒待たずに エラー で返す(GET で文が読める)', async () => {
  await withFixture(async (f) => {
    f.gembase.script = () => new GembaseError('invalid', 400, 'INVALID_RECORD', 'x', [{ field: 'project', message: '登録されていない工事です' }])
    const t0 = f.clock.t
    const r = await f.post(formPath(f), f.member, FORM)
    assert.equal(r.status, 201)
    const body = r.json() as { id: string; no: string; syncState: string }
    assert.deepEqual({ no: body.no, syncState: body.syncState }, { no: '', syncState: 'エラー' })
    assert.ok(f.clock.t - t0 < 1000)
    // 管理者には gembase が返した理由をそのまま。依頼者には固定の文だけ(gembase の欄コード・内部の言い回しを見せない: ③-A134)
    assert.equal(((await f.get(cardPath(f, body.id), f.admin)).json() as { syncError: string }).syncError, 'project: 登録されていない工事です')
    const asRequester = await f.get(cardPath(f, body.id), f.member)
    assert.equal((asRequester.json() as { syncError: string }).syncError, '確認が必要です。担当にお問い合わせください')
    assert.equal(asRequester.text.includes('project'), false)
    assert.equal(asRequester.text.includes('登録されていない工事'), false)
  })
})

test('GET カード: gembase の返した FIELD_LOCKED などの文は、依頼者の応答に出ない(要求・応答のどちらにも)。理由が無ければ空のまま(③-A134)', async () => {
  await withFixture(async (f) => {
    f.gembase.script = () => new GembaseError('rejected', 400, 'FIELD_LOCKED', 'FIELD_LOCKED: items[0].x', [])
    const r = await f.post(formPath(f), f.member, FORM)
    assert.equal(r.status, 201, r.text)
    const id = (r.json() as { id: string }).id
    assert.equal(r.text.includes('FIELD_LOCKED'), false)
    const own = await f.get(cardPath(f, id), f.member)
    assert.equal(own.text.includes('FIELD_LOCKED'), false, own.text)
    assert.equal((own.json() as { syncState: string }).syncState, 'エラー')
    assert.equal((own.json() as { syncError: string }).syncError, '確認が必要です。担当にお問い合わせください')
    // 管理者の画面には詳細
    assert.ok((await f.get(cardPath(f, id), f.admin)).text.includes('FIELD_LOCKED'))
  })
})

// ---- カードの状態の読み出し ----------------------------------------------------------
test('GET カード: 番号・同期・状態・受付の状態だけを返す。ボード・カード・図形の種類が違えば 404、未ログインは 401', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const ok = await f.get(cardPath(f, id), f.member)
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.json(), { no: 'R-0001', syncState: '', syncError: '', status: '受付', intakeState: '確定' })
    assert.equal((await f.get(cardPath(f, id), f.admin)).status, 200)

    f.room.putShape({ ...defaultsFor('note'), id: 's_note', x: 0, y: 0, z: 1, by: 'x', updatedAt: 1 } as never, 'x')
    // 見つからない物の 404 は管理者に返す(依頼者には、自分の物でなければ存在も分からない 403。論点 B2 の試験を見る)
    assert.equal((await f.get(cardPath(f, 's_note'), f.admin)).status, 404, '依頼カードでない図形')
    assert.equal((await f.get(cardPath(f, 's_nothing'), f.admin)).status, 404)
    assert.equal((await f.get(`/api/rooms/b_nothing/cards/${id}`, f.admin)).status, 404)
    assert.equal((await f.get(cardPath(f, id))).status, 401)
  })
})

// ---- 受付の操作 ----------------------------------------------------------------------
test('受付の操作: member は 403、未ログインは 401、Origin 違いは 403。gembase には何も送らない', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const updates = f.gembase.updates.length
    const queries = f.gembase.queries.length
    assert.equal((await f.post(statePath(f, id), f.member, { to: '取消', reason: '理由' })).status, 403)
    assert.equal((await f.post(statePath(f, id), undefined, { to: '取消', reason: '理由' })).status, 401)
    assert.equal((await f.post(statePath(f, id), f.admin, { to: '取消', reason: '理由' }, { origin: 'http://evil.test' })).status, 403)
    assert.equal(f.gembase.updates.length, updates)
    assert.equal(f.gembase.queries.length, queries)
    assert.equal(f.room.getCard(id)!.intakeState, '確定')
  })
})

test('確定: 差戻しの受付を、操作した人の bearer と読んだ版で、intake_state だけを PUT する。カードは読み戻されて 確定・受付', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    f.gembase.byId('1').intakeState = '差戻し'
    f.gembase.change('1', { return_reason: '品番を直してください' }) // 版が進む(カードの版は古い)
    const r = await f.post(statePath(f, id), f.admin, { to: '確定', reason: '無視される理由' })
    assert.equal(r.status, 200, r.text)
    assert.deepEqual(r.json(), { no: 'R-0001', syncState: '', syncError: '', status: '受付', intakeState: '確定' })

    assert.equal(f.gembase.updates.length, 1)
    const u = f.gembase.updates[0]!
    assert.equal(u.app, 'intake')
    assert.equal(u.id, '1')
    assert.deepEqual(u.record, { intake_state: { value: '確定' } })
    assert.equal(u.revision, '2', '読んだ版で送る(カードが覚えていた版ではない)')
    const adminCred = await f.auth.credentialFor(f.sidOf(f.admin))
    assert.deepEqual(u.cred, adminCred)
    // 読んだのも同じ人。読み戻しはボード用トークン
    const reads = f.gembase.queries.filter((q) => q.app === 'intake')
    assert.deepEqual(reads.at(-2)!.cred, adminCred)
    assert.deepEqual(reads.at(-1)!.cred, { token: TOKEN })

    const card = f.room.getCard(id)!
    assert.equal(card.intakeState, '確定')
    assert.equal(card.gembaseRevision, f.gembase.byId('1').revision)
    assert.equal(card.syncState, '')
  })
})

test('直しの送信待ち(更新待ち)のカードでも、操作の結果と新しい版をカードに写す(次の送信が古い版で衝突しない)。直しは残る', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const member = new Client(f.room, user('member1', f.sidOf(f.member)))
    member.set(id, { note: '送る前の直し' })
    assert.equal(f.room.getCard(id)!.syncState, '更新待ち')
    const r = await f.post(statePath(f, id), f.admin, { to: '差戻し', reason: '理由' })
    assert.equal(r.status, 200, r.text)
    const card = f.room.getCard(id)!
    assert.equal(card.intakeState, '差戻し')
    assert.equal(card.status, '差戻し')
    assert.equal(card.gembaseRevision, f.gembase.byId('1').revision, '版が古いまま')
    assert.equal(card.syncState, '更新待ち')
    assert.equal(card.note, '送る前の直し')
    // そのあとの直しの送信は、新しい版で通る(衝突して読み直しにならない)
    await f.clock.advance(2000)
    assert.equal(f.room.getCard(id)!.syncState, '')
    assert.equal(f.gembase.byId('1').record['note']!.value, '送る前の直し')
    assert.equal(f.gembase.byId('1').intakeState, '差戻し')
  })
})

test('差戻し: 確定の受付を、理由(前後の空白は落とす)つきで intake_state・return_reason・sorted_at(空)だけ PUT する。カードは 差戻し', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const r = await f.post(statePath(f, id), f.admin, { to: '差戻し', reason: '  図面が足りません  ' })
    assert.equal(r.status, 200, r.text)
    assert.deepEqual(r.json(), { no: 'R-0001', syncState: '', syncError: '', status: '差戻し', intakeState: '差戻し' })
    assert.deepEqual(f.gembase.updates[0]!.record, {
      intake_state: { value: '差戻し' },
      return_reason: { value: '図面が足りません' },
      sorted_at: { value: '' }
    })
    assert.equal(f.gembase.byId('1').intakeState, '差戻し')
    assert.equal(f.room.getCard(id)!.status, '差戻し')
  })
})

test('取消: 確定の受付を、理由つきで intake_state・return_reason だけ PUT する。カードは 取消', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const r = await f.post(statePath(f, id), f.admin, { to: '取消', reason: '依頼の取り下げ' })
    assert.equal(r.status, 200, r.text)
    assert.deepEqual(f.gembase.updates[0]!.record, { intake_state: { value: '取消' }, return_reason: { value: '依頼の取り下げ' } })
    assert.equal(f.room.getCard(id)!.intakeState, '取消')
    assert.equal(f.room.getCard(id)!.status, '取消')
  })
})

test('差戻し・取消の理由: 空・空白だけ・文字でない・2000 文字超は 400 で、gembase に何も送らない。確定は理由が要らない', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const queries = f.gembase.queries.length
    for (const to of ['差戻し', '取消']) {
      for (const reason of [undefined, '', '   ', '\n\t', 5, null, ['x'], 'あ'.repeat(2001)]) {
        const r = await f.post(statePath(f, id), f.admin, { to, ...(reason === undefined ? {} : { reason }) })
        assert.equal(r.status, 400, `${to} ${JSON.stringify(reason)?.slice(0, 20)}`)
        assert.equal(typeof (r.json() as { error: string }).error, 'string')
      }
    }
    assert.equal(f.gembase.updates.length, 0)
    assert.equal(f.gembase.queries.length, queries, '検査に落ちた操作が gembase を読んだ')
    // ちょうど 2000 文字は通る
    const ok = await f.post(statePath(f, id), f.admin, { to: '取消', reason: 'あ'.repeat(2000) })
    assert.equal(ok.status, 200, ok.text)
    // 大きすぎる本体も固定の文で 400
    const id2 = await createLinked(f)
    const huge = await f.post(statePath(f, id2), f.admin, { to: '取消', reason: 'x'.repeat(100_000) })
    assert.equal(huge.status, 400)
    assert.equal(huge.text.includes('xxxxxxxx'), false)
  })
})

test('行き先が 確定・差戻し・取消 でなければ 400', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    for (const body of [{}, { to: '完了' }, { to: '要確認' }, { to: 5 }, { to: ['確定'] }, { reason: 'x' }]) {
      assert.equal((await f.post(statePath(f, id), f.admin, body)).status, 400, JSON.stringify(body))
    }
    assert.equal(f.gembase.updates.length, 0)
  })
})

test('遷移の表: 確定は 要確認・差戻し から、差戻しは 要確認・確定 から、取消は 要確認・確定・差戻し から。ほかは 409 で何も書かない', async () => {
  const table: Record<string, Record<string, number>> = {
    要確認: { 確定: 200, 差戻し: 200, 取消: 200 },
    確定: { 確定: 409, 差戻し: 200, 取消: 200 },
    差戻し: { 確定: 200, 差戻し: 409, 取消: 200 },
    取消: { 確定: 409, 差戻し: 409, 取消: 409 }
  }
  for (const [from, row] of Object.entries(table)) {
    for (const [to, want] of Object.entries(row)) {
      await withFixture(async (f) => {
        const id = await createLinked(f)
        f.gembase.byId('1').intakeState = from
        const r = await f.post(statePath(f, id), f.admin, { to, reason: '理由' })
        assert.equal(r.status, want, `${from} → ${to}: ${r.text}`)
        assert.equal(f.gembase.updates.length, want === 200 ? 1 : 0, `${from} → ${to}`)
        if (want === 409) {
          assert.equal(typeof (r.json() as { error: string }).error, 'string')
          assert.equal(f.gembase.byId('1').intakeState, from)
        }
      })
    }
  }
})

test('遷移の検査はカードの intakeState ではなく、読み直した gembase の受付で行う', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f) // カードは 確定
    f.gembase.byId('1').intakeState = '取消' // ほかで取り消された(カードはまだ知らない)
    assert.equal(f.room.getCard(id)!.intakeState, '確定')
    const r = await f.post(statePath(f, id), f.admin, { to: '差戻し', reason: '理由' })
    assert.equal(r.status, 409)
    assert.equal(f.gembase.updates.length, 0)
    // 逆に、カードが古く「取消」でも、gembase が 確定 なら動かせる
    const id2 = await createLinked(f)
    f.room.setServerFields(id2, { intakeState: '取消' })
    assert.equal((await f.post(statePath(f, id2), f.admin, { to: '差戻し', reason: '理由' })).status, 200)
  })
})

test('仕分け済み(sorted_at が空でない)は 409「仕分け後は朝の画面で操作してください」。何も書かず、カードも変えない', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    f.gembase.change('1', { sorted_at: '2026-12-01T09:00:00+09:00' })
    const before = protectedOf(f, id)
    for (const to of ['確定', '差戻し', '取消']) {
      const r = await f.post(statePath(f, id), f.admin, { to, reason: '理由' })
      assert.equal(r.status, 409, to)
      assert.deepEqual(r.json(), { error: MSG_AFTER_SORT })
    }
    assert.equal(f.gembase.updates.length, 0)
    assert.deepEqual(protectedOf(f, id), before)
  })
})

test('gembase が断ったら 4xx(GembaseError の文)で返し、カードの守る欄は変えない(403・409・400・404)', async () => {
  const cases: Array<[string, GembaseError, number]> = [
    ['FIELD_LOCKED', new GembaseError('rejected', 403, 'FIELD_LOCKED', 'この欄は固定されています'), 403],
    ['RECORD_LOCKED', new GembaseError('rejected', 403, 'RECORD_LOCKED', '受付が固定されています'), 403],
    ['CONFLICT', new GembaseError('conflict', 409, 'CONFLICT', '版が違います'), 409],
    ['INVALID_RECORD', new GembaseError('invalid', 400, 'INVALID_RECORD', 'x', [{ field: 'return_reason', message: '長すぎます' }]), 400],
    ['NOT_FOUND', new GembaseError('rejected', 404, 'RECORD_NOT_FOUND', '受付がありません'), 404]
  ]
  for (const [label, err, status] of cases) {
    await withFixture(async (f) => {
      const id = await createLinked(f)
      const before = protectedOf(f, id)
      f.gembase.updateScript = () => err
      const r = await f.post(statePath(f, id), f.admin, { to: '取消', reason: '理由' })
      assert.equal(r.status, status, `${label}: ${r.text}`)
      assert.equal(typeof (r.json() as { error: string }).error, 'string')
      if (label === 'FIELD_LOCKED') assert.ok((r.json() as { error: string }).error.includes('この欄は固定されています'))
      if (label === 'INVALID_RECORD') assert.ok((r.json() as { error: string }).error.includes('長すぎます'))
      assert.deepEqual(protectedOf(f, id), before, `${label}: カードが変わった`)
      assert.equal(f.gembase.byId('1').intakeState, '確定')
    })
  }
})

test('gembase に届かなければ 503(読めない・書けないどちらでも)。カードは変えず、書けなかった PUT は 1 回だけ', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const before = protectedOf(f, id)
    f.gembase.queryScript = () => new GembaseError('unavailable', 0, 'NETWORK_ERROR', 'down')
    const readFail = await f.post(statePath(f, id), f.admin, { to: '取消', reason: '理由' })
    assert.equal(readFail.status, 503)
    assert.equal(f.gembase.updates.length, 0)
    f.gembase.queryScript = () => 'ok'
    f.gembase.updateScript = () => new GembaseError('unavailable', 503, 'HTTP_503', 'down')
    const writeFail = await f.post(statePath(f, id), f.admin, { to: '取消', reason: '理由' })
    assert.equal(writeFail.status, 503)
    assert.equal(f.gembase.updates.length, 1)
    assert.deepEqual(protectedOf(f, id), before)
  })
})

test('見つからない・まだ gembase に無いカードは 404・409', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    assert.equal((await f.post(`/api/rooms/b_nothing/cards/${id}/intake-state`, f.admin, { to: '確定' })).status, 404)
    assert.equal((await f.post(statePath(f, 's_nothing'), f.admin, { to: '確定' })).status, 404)
    f.room.putShape({ ...defaultsFor('note'), id: 's_note', x: 0, y: 0, z: 1, by: 'x', updatedAt: 1 } as never, 'x')
    assert.equal((await f.post(statePath(f, 's_note'), f.admin, { to: '確定' })).status, 404)
    // 受付が無いカード(送信待ちのまま)
    const release = f.gembase.hold('create')
    const draft = (await f.post(formPath(f), f.member, FORM)).json() as { id: string }
    const r = await f.post(statePath(f, draft.id), f.admin, { to: '取消', reason: '理由' })
    assert.equal(r.status, 409)
    release()
    // 受付が gembase から消えている
    f.gembase.stored.clear()
    assert.equal((await f.post(statePath(f, id), f.admin, { to: '確定' })).status, 404)
    assert.equal(f.gembase.updates.length, 0)
  })
})

test('操作した人の資格が取れないとき: セッションが無ければ 401、今は取れないだけなら 503。どちらも gembase に触らない', async () => {
  for (const [cred, status] of [
    [null, 401],
    [{ unavailable: true as const }, 503]
  ] as const) {
    await withFixture(
      async (f) => {
        const id = await createLinked(f)
        const queries = f.gembase.queries.length
        const r = await f.post(statePath(f, id), f.admin, { to: '取消', reason: '理由' })
        assert.equal(r.status, status, JSON.stringify(cred))
        assert.equal(f.gembase.updates.length, 0)
        assert.equal(f.gembase.queries.length, queries)
      },
      { auth: (a) => Object.assign(Object.create(a) as Auth, { credentialFor: async () => cred }) }
    )
  }
})

test('gembase が 401(トークンが通らない)なら、読むときも書くときも 401「ログインし直してください」を返す。カードは変えない', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const before = protectedOf(f, id)
    f.gembase.queryScript = () => new GembaseError('rejected', 401, 'UNAUTHORIZED', 'token expired')
    const readFail = await f.post(statePath(f, id), f.admin, { to: '取消', reason: '理由' })
    assert.equal(readFail.status, 401)
    assert.deepEqual(readFail.json(), { error: 'ログインし直してください' })
    assert.equal(f.gembase.updates.length, 0)
    f.gembase.queryScript = () => 'ok'
    f.gembase.updateScript = () => new GembaseError('rejected', 401, 'UNAUTHORIZED', 'token expired')
    const writeFail = await f.post(statePath(f, id), f.admin, { to: '取消', reason: '理由' })
    assert.equal(writeFail.status, 401)
    assert.deepEqual(writeFail.json(), { error: 'ログインし直してください' })
    assert.equal(f.gembase.updates.length, 1)
    assert.deepEqual(protectedOf(f, id), before)
    assert.equal(f.logs.join('\n').includes('token expired'), false, 'gembase の応答の文をログに出した')
  })
})

test('想定外の例外(GembaseError でない)は 500 の固定の文で返し、種類の名前だけをログに出す。カードは変えない', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const before = protectedOf(f, id)
    for (const target of ['query', 'update'] as const) {
      const m = mock.method(f.gembase, target, async () => {
        throw new TypeError('boom SECRET-DETAIL')
      })
      const r = await f.post(statePath(f, id), f.admin, { to: '取消', reason: '理由' })
      m.mock.restore()
      assert.equal(r.status, 500, target)
      assert.deepEqual(r.json(), { error: '操作に失敗しました' })
      assert.deepEqual(protectedOf(f, id), before, target)
    }
    const all = f.logs.join('\n')
    assert.ok(all.includes('TypeError'), '種類の名前が出ていない')
    assert.equal(all.includes('SECRET-DETAIL'), false, '例外の文をログに出した')
  })
})

test('PUT が成功したあとのカードへの写しで例外が出ても、PUT の失敗(500)とは返さない。受付は更新済みで、読み戻して 200', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const original = f.room.setServerFields.bind(f.room)
    let first = true
    const m = mock.method(f.room, 'setServerFields', (...args: Parameters<Room['setServerFields']>) => {
      if (first) {
        first = false
        throw new RangeError('after-put SECRET-DETAIL')
      }
      return original(...args)
    })
    try {
      const r = await f.post(statePath(f, id), f.admin, { to: '取消', reason: '理由' })
      assert.equal(r.status, 200, r.text)
      assert.deepEqual(r.json(), { no: 'R-0001', syncState: '', syncError: '', status: '取消', intakeState: '取消' })
    } finally {
      m.mock.restore()
    }
    assert.equal(f.gembase.updates.length, 1, 'PUT は 1 回だけ(失敗として再送しない)')
    assert.equal(f.gembase.byId('1').intakeState, '取消')
    const all = f.logs.join('\n')
    assert.ok(all.includes('RangeError'), '失敗の種類がログに無い')
    assert.equal(all.includes('SECRET-DETAIL'), false)
  })
})

test('cardView は routes/card-view.ts にあり、フォームの道と受付の操作の道の両方がそこから読む(道どうしで読み合わない)', async () => {
  const { cardView } = await import('../src/routes/card-view')
  const card = { ...defaultsFor('request-card'), id: 's_v', no: 'R-0009', syncState: '更新待ち', syncError: 'e', status: '完了', intakeState: '確定', note: '出さない' } as RequestCardShape
  assert.deepEqual(cardView(card, 'admin'), { no: 'R-0009', syncState: '更新待ち', syncError: 'e', status: '完了', intakeState: '確定' })
  assert.deepEqual(cardView(card, 'requester'), { no: 'R-0009', syncState: '更新待ち', syncError: '確認が必要です。担当にお問い合わせください', status: '完了', intakeState: '確定' })
  assert.equal(cardView({ ...card, syncError: '' }, 'requester').syncError, '')
  const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  const rooms = read('../src/routes/rooms.ts')
  const intake = read('../src/routes/intake-state.ts')
  assert.ok(/from '\.\/card-view'/.test(rooms), 'rooms.ts が card-view から読んでいない')
  assert.ok(/from '\.\/card-view'/.test(intake), 'intake-state.ts が card-view から読んでいない')
  assert.ok(!/from '\.\/rooms'/.test(intake), 'intake-state.ts が rooms.ts から読んでいる')
  assert.ok(!/export function cardView/.test(rooms), 'rooms.ts に cardView が残っている')
})

// ---- 設定・外した道 ----------------------------------------------------------------
test('/api/board-config: recordUrl だけ(机の URL の形は共有の定義 shared/links.ts にあり、画面に渡す設定ではない)。トークン・bearer を入れない。未ログインは 401', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    await f.post(statePath(f, id), f.admin, { to: '差戻し', reason: '理由' })
    for (const cookie of [f.member, f.admin]) {
      const r = await f.get('/api/board-config', cookie)
      assert.equal(r.status, 200)
      assert.deepEqual(r.json(), { recordUrl: RECORD_URL })
      for (const secret of [TOKEN, REQUEST_TOKEN, 'eyJ', 'Bearer', PW]) assert.equal(r.text.includes(secret), false, `board-config に ${secret} が入った`)
    }
    assert.equal((await f.get('/api/board-config')).status, 401)
  })
})

test('どの道も、ログにトークンを出さない(ボード用・依頼用・利用者の bearer・パスワード・理由の文)', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    f.gembase.updateScript = (n) => (n === 0 ? new GembaseError('rejected', 403, 'FIELD_LOCKED', 'この欄は固定されています') : 'ok')
    await f.post(statePath(f, id), f.admin, { to: '取消', reason: 'REASON-SECRET-文' })
    await f.post(statePath(f, id), f.admin, { to: '取消', reason: 'REASON-SECRET-文' })
    await f.get('/api/board-config', f.member)
    const bearer = (await f.auth.credentialFor(f.sidOf(f.admin))) as { bearer: string }
    const all = f.logs.join('\n')
    for (const secret of [TOKEN, REQUEST_TOKEN, bearer.bearer, PW, 'REASON-SECRET']) assert.equal(all.includes(secret), false, `ログに ${secret.slice(0, 12)} が出た`)
  })
})

test('外した道: kintone 送信・通知は 404(ログイン済みでも)。保守の道(バックアップ・アーカイブ)は admin だけ残る', async () => {
  await withFixture(async (f) => {
    for (const cookie of [f.admin, f.member]) {
      assert.equal((await f.post(`/api/rooms/${f.room.id}/kintone/sync`, cookie, {})).status, 404)
      assert.equal((await f.get('/api/notify/status', cookie)).status, 404)
      assert.equal((await f.get('/api/notify/recent', cookie)).status, 404)
    }
    assert.equal((await f.post('/api/admin/archive', f.member, { days: 1 })).status, 403)
    assert.equal((await f.post('/api/admin/archive', f.admin, { days: 1 })).status, 200)
    assert.equal((await f.post('/api/admin/backup', f.admin, {})).status, 400) // QC_BACKUP_DIR が無い(runBackup が null)
  })
})

test('自動アーカイブの days は数だけ受ける。空の文字列・false・文字・負の数は 400 で、完了済みをアーカイブしない(③-A127)', async () => {
  await withFixture(async (f) => {
    for (const bad of ['', false, 'abc', -1, '7', [], {}]) {
      const r = await f.post('/api/admin/archive', f.admin, { days: bad })
      assert.equal(r.status, 400, JSON.stringify(bad))
    }
    assert.equal((await f.post('/api/admin/archive', f.admin, { days: 0 })).status, 200)
    assert.equal((await f.post('/api/admin/archive', f.admin, {})).status, 200)
  })
})

test('依頼フォーム: 依頼者は 1 時間に上限の件数まで。超えたら 429 と Retry-After でカードも受付も作らない。形の誤りは数えず、管理者には掛からない(③-A51)', async () => {
  await withFixture(
    async (f) => {
      assert.equal((await f.post(formPath(f), f.member, { ...FORM, project: '' })).status, 400, '形の誤りは数えない')
      for (let i = 0; i < 2; i++) assert.equal((await f.post(formPath(f), f.member, FORM)).status, 201, `${i}`)
      const before = f.room.listShapes().filter((s) => s.type === 'request-card').length
      const calls = f.gembase.calls.length
      const over = await f.post(formPath(f), f.member, FORM)
      assert.equal(over.status, 429)
      assert.ok(Number(over.headers['retry-after']) >= 1)
      assert.equal(f.room.listShapes().filter((s) => s.type === 'request-card').length, before, '上限を超えたのにカードができた')
      assert.equal(f.gembase.calls.length, calls, '上限を超えたのに gembase へ送った')
      // 管理者は掛からない
      for (let i = 0; i < 3; i++) assert.equal((await f.post(formPath(f), f.admin, FORM)).status, 201, `admin ${i}`)
    },
    { requestQuota: new HourlyQuota(2) }
  )
})

test('依頼フォーム: 添付のファイルが失われていたら(掃除・消えた)カードを作らず、400 と失われた id を返す。枠も使わない。有る添付なら通る(③-A51 follow-up)', async () => {
  await withFixture(
    async (f) => {
      await putUpload(f, 'u_alive')
      const img = (id: string) => ({ id, name: 'a.png', w: 10, h: 10 })
      await writeFile(join(f.ownerDir, 'u_gone'), 'member1') // 自分の覚えは在り、ファイルだけが失われた(覚えも掃除された場合は「引き継げません」の同じ 400)
      const before = f.room.listShapes().length
      const r = await f.post(formPath(f), f.member, { ...FORM, images: [img('u_alive'), img('u_gone')] })
      assert.equal(r.status, 400)
      const body = r.json() as { error: string; missing: string[] }
      assert.equal(body.error, 'ファイルが失われました。もう一度添付してください')
      assert.deepEqual(body.missing, ['u_gone'])
      assert.equal(f.room.listShapes().length, before, 'カードも画像も作られていない')
      // 枠(1 件)を使っていない: このあと 1 件通る
      assert.equal((await f.post(formPath(f), f.member, { ...FORM, images: [img('u_alive')] })).status, 201)
      assert.equal((await f.post(formPath(f), f.member, FORM)).status, 429)
    },
    { requestQuota: new HourlyQuota(1) }
  )
})

test('依頼フォーム: 受け付け済みの submissionId の再送は、そのあと添付が掃除されても 400 にならず同じカードを返す。枠も使わない(③-A12 follow-up)', async () => {
  await withFixture(
    async (f) => {
      await putUpload(f, 'u_alive2')
      const body = { ...FORM, submissionId: 'sub_resend_after_sweep', images: [{ id: 'u_alive2', name: 'a.png', w: 10, h: 10 }] }
      const first = await f.post(formPath(f), f.member, body)
      assert.equal(first.status, 201, first.text)
      // 孤児の掃除などで添付のファイルが消えたあとに、応答が切れていた画面が同じ提出を再送する
      await rm(join(f.uploadDir, 'u_alive2'))
      const again = await f.post(formPath(f), f.member, body)
      assert.equal(again.status, 201, again.text)
      assert.equal((again.json() as { id: string }).id, (first.json() as { id: string }).id, '同じカード')
      assert.equal(f.room.listShapes().filter((s) => s.type === 'request-card').length, 1, 'カードは 1 枚')
      // 新しい提出で同じ失われた添付なら、従来どおり 400
      const fresh = await f.post(formPath(f), f.member, { ...body, submissionId: 'sub_another_one_0001' })
      assert.equal(fresh.status, 400)
    },
    { requestQuota: new HourlyQuota(5) }
  )
})

// ---- 「gembase へ送る」(ボードで作ったカード) -----------------------------------------
const sendPath = (f: Fixture, shapeId: string): string => `${cardPath(f, shapeId)}/send`
const VALID_CARD = { project: '試験工事', requester: '試験者', dueDate: '2026-12-01', partNo: 'Z9-M0001', inspMethod: '外観' }

test('gembase へ送る: ボードで作ったカードは止まり、押すと(サーバーで中身を確かめ直して)押した人の bearer で 1 回だけ作る', async () => {
  await withFixture(async (f) => {
    const c = new Client(f.room, user('member1', f.sidOf(f.member)))
    c.addCard('s_canvas1', { project: '試験工事' })
    await f.sync.kick(f.room.id)
    assert.equal(f.room.getCard('s_canvas1')!.sendHeld, true)
    assert.equal(f.room.getCard('s_canvas1')!.syncState, '下書き')
    assert.equal(f.gembase.calls.length, 0)

    // 足りない欄があれば 400(errors)。止めたまま、gembase には送らない
    const missing = await f.post(sendPath(f, 's_canvas1'), f.admin, {})
    assert.equal(missing.status, 400, missing.text)
    assert.ok((missing.json() as { errors: string[] }).errors.some((e) => /品番/.test(e)))
    assert.equal(f.room.getCard('s_canvas1')!.sendHeld, true)

    // 未ログイン 401・Origin 違い 403(何も変えない)
    c.set('s_canvas1', VALID_CARD)
    assert.equal((await f.post(sendPath(f, 's_canvas1'), undefined, {})).status, 401)
    assert.equal((await f.post(sendPath(f, 's_canvas1'), f.admin, {}, { origin: 'http://evil.test' })).status, 403)
    await f.sync.kick(f.room.id)
    assert.equal(f.gembase.calls.length, 0)
    assert.equal(f.room.getCard('s_canvas1')!.sendHeld, true)

    const ok = await f.post(sendPath(f, 's_canvas1'), f.admin, {})
    assert.equal(ok.status, 200, ok.text)
    await f.sync.kick(f.room.id)
    assert.equal(f.gembase.calls.length, 1)
    assert.ok('bearer' in f.gembase.calls[0]!.cred, '押した人の bearer で作っていない')
    const card = f.room.getCard('s_canvas1')!
    assert.equal(card.sendHeld, false)
    assert.equal(card.no, 'R-0001')
    assert.equal(card.syncState, '')

    // 紐付いたあとに押しても 409。もう一度は作らない(止めを外す道で何かを送り直さない)
    const again = await f.post(sendPath(f, 's_canvas1'), f.admin, {})
    assert.equal(again.status, 409)
    await f.sync.kick(f.room.id)
    assert.equal(f.gembase.calls.length, 1)
  })
})

test('gembase へ送る: 受付に紐付いたカード・止めていないフォームのカード・ボードから外したカード・古い番号・無いカードには使えない', async () => {
  await withFixture(async (f) => {
    const linked = await createLinked(f)
    const calls = f.gembase.calls.length
    assert.equal((await f.post(sendPath(f, linked), f.admin, {})).status, 409)
    // 紐付いたカードの守る欄をクライアントが偽っても、止めは戻らず送れない
    const c = new Client(f.room, user('member1', f.sidOf(f.member)))
    c.set(linked, { sendHeld: true, gembaseId: '' })
    assert.equal(f.room.getCard(linked)!.gembaseId, '1')
    assert.equal(f.room.getCard(linked)!.sendHeld, false)
    assert.equal((await f.post(sendPath(f, linked), f.admin, {})).status, 409)
    // 止めの印が残ったまま受付に紐付いたカード(サーバーの書込で紐付いた)も 409。止めを外さない(紐付いたカードには使えない)
    c.addCard('s_heldlinked', VALID_CARD)
    f.room.setServerFields('s_heldlinked', { gembaseId: '77', gembaseRevision: '1', syncState: '' })
    assert.equal(f.room.getCard('s_heldlinked')!.sendHeld, true)
    const linkedHeld = await f.post(sendPath(f, 's_heldlinked'), f.admin, {})
    assert.equal(linkedHeld.status, 409)
    assert.equal((linkedHeld.json() as { error: string }).error, 'このカードは gembase に送ってあります')
    assert.equal(f.room.getCard('s_heldlinked')!.sendHeld, true)

    // フォームで作った(止めていない)カード
    f.gembase.script = () => new GembaseError('unavailable', 503, 'HTTP_503', 'down')
    const form = await f.post(formPath(f), f.member, FORM)
    const formId = (form.json() as { id: string }).id
    assert.equal(f.room.getCard(formId)!.sendHeld, false)
    assert.equal((await f.post(sendPath(f, formId), f.admin, {})).status, 409)
    f.gembase.script = () => 'ok'

    c.addCard('s_arch', { ...VALID_CARD, archived: true })
    assert.equal((await f.post(sendPath(f, 's_arch'), f.admin, {})).status, 409)
    assert.equal(f.room.getCard('s_arch')!.sendHeld, true)
    assert.equal((await f.post(sendPath(f, 's_nothing'), f.admin, {})).status, 404)
    await f.sync.kick(f.room.id)
    assert.equal(f.gembase.calls.length, calls + 1, 'フォームのカードの 1 回のほかに作った')
  })
})

test('取消の操作: 更新待ちで読み戻しが飛ばされるカードでも、取消にした時刻を closedAt に写す', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const member = new Client(f.room, user('member1', f.sidOf(f.member)))
    member.set(id, { note: '送る前の直し' })
    assert.equal(f.room.getCard(id)!.syncState, '更新待ち')
    const before = Date.now()
    const r = await f.post(statePath(f, id), f.admin, { to: '取消', reason: '取り下げ' })
    assert.equal(r.status, 200, r.text)
    assert.equal(f.room.getCard(id)!.status, '取消')
    assert.ok(f.room.getCard(id)!.closedAt >= before)
  })
})

// ---- 依頼者(requester)は部屋を開けない: 論点 B2 ----------------------------------------
// 依頼者はフォーム(POST /api/rooms/:id/requests)だけを使う。部屋の一覧・カードの一覧・カード 1 枚(他人の物)・部屋の作成・履歴・版・雛形は 403、
// WebSocket は origin.test.ts で 403。画面のルートで隠すだけでなく、サーバーの入口で断る。管理者は今までどおり。
const roomPath = (f: Fixture, tail = ''): string => `/api/rooms/${f.room.id}${tail}`

test('B2 入口 1: 部屋の一覧は依頼者に 403(管理者は 200・未ログインは 401)。部屋の名前も返さない', async () => {
  await withFixture(async (f) => {
    const denied = await f.get('/api/rooms', f.member)
    assert.equal(denied.status, 403)
    assert.equal(denied.text.includes('試験ボード'), false)
    assert.equal(denied.text.includes(f.room.id), false)
    const ok = await f.get('/api/rooms', f.admin)
    assert.equal(ok.status, 200)
    assert.ok((ok.json() as Array<{ name: string }>).some((r) => r.name === '試験ボード'))
    assert.equal((await f.get('/api/rooms')).status, 401)
  })
})

test('B2 入口 2: カードの一覧は依頼者に 403(部屋の id を知っていても)。管理者は今までどおり。カードの中身は出ない', async () => {
  await withFixture(async (f) => {
    await createLinked(f, { note: 'ひみつの備考-B2' })
    const denied = await f.get(roomPath(f, '/requests'), f.member)
    assert.equal(denied.status, 403)
    assert.equal(denied.text.includes('ひみつの備考-B2'), false)
    assert.equal(denied.text.includes('Z9-M0001'), false)
    const ok = await f.get(roomPath(f, '/requests'), f.admin)
    assert.equal(ok.status, 200)
    assert.ok(ok.text.includes('Z9-M0001'))
    assert.equal((await f.get(roomPath(f, '/requests'))).status, 401)
    // ボードが無くても、依頼者には 403(ボードがあるかも分からない)・管理者は 404
    assert.equal((await f.get('/api/rooms/b_nothing/requests', f.member)).status, 403)
    assert.equal((await f.get('/api/rooms/b_nothing/requests', f.admin)).status, 404)
  })
})

test('B2 入口 3: カード 1 枚は、依頼者には自分が作った物だけ。ほかの人の物・無い物は同じ 403(存在も分からない)。管理者は全部', async () => {
  await withFixture(async (f) => {
    const mine = await createLinked(f)
    // 管理者がフォームで作ったカード(by は管理者)
    const theirs = await f.post(formPath(f), f.admin, { ...FORM, partNo: 'Z9-OTHER' })
    assert.equal(theirs.status, 201, theirs.text)
    const theirId = (theirs.json() as { id: string }).id
    const own = await f.get(cardPath(f, mine), f.member)
    assert.equal(own.status, 200)
    assert.deepEqual(own.json(), { no: 'R-0001', syncState: '', syncError: '', status: '受付', intakeState: '確定' })
    const other = await f.get(cardPath(f, theirId), f.member)
    assert.equal(other.status, 403)
    assert.equal(other.text.includes('R-0002'), false)
    // 無いカード・無いボード・依頼カードでない図形も、依頼者には同じ 403
    f.room.putShape({ ...defaultsFor('note'), id: 's_note', x: 0, y: 0, z: 1, by: 'member1', updatedAt: 1 } as never, 'x')
    for (const p of [cardPath(f, 's_nothing'), `/api/rooms/b_nothing/cards/${mine}`]) assert.equal((await f.get(p, f.member)).status, 403, p)
    // 管理者は、他人の物も見られる。無い物は 404
    assert.equal((await f.get(cardPath(f, theirId), f.admin)).status, 200)
    assert.equal((await f.get(cardPath(f, 's_nothing'), f.admin)).status, 404)
    assert.equal((await f.get(cardPath(f, mine))).status, 401)
  })
})

test('B2: 部屋の作成・履歴・版・雛形も依頼者には 403(作らない・読まない・戻さない)。管理者は通る', async () => {
  await withFixture(async (f) => {
    const id = await createLinked(f)
    const rooms = (await f.rm.list()).length
    assert.equal((await f.post('/api/rooms', f.member, { name: '依頼者の部屋' })).status, 403)
    assert.equal((await f.rm.list()).length, rooms, '依頼者が部屋を作れてしまった')
    assert.equal((await f.post('/api/rooms', f.admin, { name: '統括の部屋' })).status, 201)

    // 履歴(カードの中身を含む)・版の一覧・版の保存・雛形の一覧
    for (const p of [roomPath(f, '/history'), roomPath(f, `/history?shapeId=${id}`), roomPath(f, '/versions'), '/api/templates']) {
      const r = await f.get(p, f.member)
      assert.equal(r.status, 403, p)
      assert.equal(r.text.includes('Z9-M0001'), false, p)
    }
    assert.equal((await f.post(roomPath(f, '/versions'), f.member, { name: 'x' })).status, 403)
    assert.equal((await f.post(roomPath(f, '/versions/v1/restore'), f.member, {})).status, 403)
    assert.equal((await f.post('/api/templates', f.member, { name: 't', shapes: [{ id: 'a' }] })).status, 403)
    for (const p of [roomPath(f, '/history'), roomPath(f, '/versions'), '/api/templates']) assert.equal((await f.get(p, f.admin)).status, 200, p)
  })
})

test('B2: フォームは依頼者に今までどおり開く。送れて、自分のカードの番号を読める(フォームの完了の画面)', async () => {
  await withFixture(async (f) => {
    const r = await f.post(formPath(f), f.member, FORM)
    assert.equal(r.status, 201, r.text)
    const { id, no } = r.json() as { id: string; no: string }
    assert.equal(no, 'R-0001')
    const card = await f.get(cardPath(f, id), f.member)
    assert.equal(card.status, 200)
    assert.equal((card.json() as { no: string }).no, 'R-0001')
    assert.equal((await f.get('/api/board-config', f.member)).status, 200)
  })
})

test('B2: 「gembase へ送る」は管理者だけ。依頼者は 403(止めたカードも・紐付いたカードも・無いカードも・無いボードも同じ)で、gembase に何も送らず、止めも外れない', async () => {
  await withFixture(async (f) => {
    // 管理者がボードで作って止めたカード
    const c = new Client(f.room, user('admin1', f.sidOf(f.admin)))
    c.addCard('s_admin_draft', { project: '試験工事' })
    await f.sync.kick(f.room.id)
    c.set('s_admin_draft', VALID_CARD)
    await f.sync.kick(f.room.id)
    assert.equal(f.room.getCard('s_admin_draft')!.sendHeld, true)
    const linked = await createLinked(f)
    const calls = f.gembase.calls.length
    for (const id of ['s_admin_draft', linked, 's_nothing']) {
      const r = await f.post(sendPath(f, id), f.member, {})
      assert.equal(r.status, 403, id)
      assert.equal(r.text.includes('R-0001'), false, id)
    }
    assert.equal((await f.post(`/api/rooms/b_nothing/cards/s_admin_draft/send`, f.member, {})).status, 403)
    await f.sync.kick(f.room.id)
    assert.equal(f.gembase.calls.length, calls, '依頼者の send で gembase に送られた')
    assert.equal(f.room.getCard('s_admin_draft')!.sendHeld, true, '依頼者が止めを外した')
    // 管理者は押せる
    assert.equal((await f.post(sendPath(f, 's_admin_draft'), f.admin, {})).status, 200)
    assert.equal((await f.post(sendPath(f, 's_nothing'), f.admin, {})).status, 404)
  })
})

// ---- ③-A52: 依頼者が自分のカードを読める条件は、作った人(createdBy。守る欄)。最後に触った人(by)ではない ----
const adminClient = (f: Fixture): Client => new Client(f.room, user('admin1', f.sidOf(f.admin)))
const member2 = async (f: Fixture): Promise<string> => (await f.auth.login('member2', PW)).cookie.split(';')[0]!

test('③-A52: 依頼者がフォームで作ったカードは、管理者が備考を直して by が替わっても、依頼者が番号と状態を読める', () =>
  withFixture(async (f) => {
    // フォームの本文で作った人は決められない
    const id = await createLinked(f, { createdBy: 'member2', by: 'member2' })
    assert.equal(f.room.getCard(id)!.createdBy, 'member1')
    adminClient(f).set(id, { note: '管理者が直した', by: 'admin1', updatedAt: Date.now() })
    assert.equal(f.room.getCard(id)!.by, 'admin1')
    const r = await f.get(cardPath(f, id), f.member)
    assert.equal(r.status, 200, r.text)
    assert.match((r.json() as { no: string }).no, /^R-\d{4}$/)
    assert.equal((await f.get(cardPath(f, id), await member2(f))).status, 403, 'ほかの依頼者は読めない')
  }))

test('③-A52: createdBy は利用者の画面からは書き換えも削除もできない(欄ごと・図形の置き換え・削除と取り消し)。by を書いても読める人は増えない', () =>
  withFixture(async (f) => {
    const id = await createLinked(f)
    const other = await member2(f)
    const admin = adminClient(f)
    const check = async (label: string): Promise<void> => {
      assert.equal(f.room.getCard(id)!.createdBy, 'member1', label)
      assert.equal(admin.json(id)['createdBy'], 'member1', `${label}(利用者の画面)`)
      assert.equal((await f.get(cardPath(f, id), f.member)).status, 200, label)
      assert.equal((await f.get(cardPath(f, id), other)).status, 403, label)
    }
    admin.set(id, { createdBy: 'member2', by: 'member2' })
    await check('欄の書き換え')
    admin.doc.transact(() => admin.shapes.get(id)!.delete('createdBy'))
    await check('欄の削除')
    const whole = { ...admin.json(id), createdBy: 'member2' }
    admin.doc.transact(() => {
      const m = new Y.Map<unknown>()
      for (const [k, v] of Object.entries(whole)) m.set(k, v)
      admin.shapes.set(id, m)
    })
    await check('図形の置き換え')
    // 依頼カードでなくして戻す(受付に紐付いたカードは、同じカードが戻ったものとして扱う)
    admin.set(id, { type: 'note' })
    admin.set(id, { type: 'request-card', createdBy: 'member2' })
    await check('種類を変えて戻す')
    // 図形ごと消す(受付に紐付いたカードは archived で戻る)
    admin.doc.transact(() => admin.shapes.delete(id))
    assert.equal(f.room.getCard(id)!.archived, true)
    await check('図形ごと削除')
    // 同じ受付を指す 2 枚目があって守る欄を空に戻すときも、作った人は消さない
    f.room.putShape({ ...f.room.getCard(id)!, id: 's_dup', createdBy: 'member2' } as never, 'x')
    admin.set('s_dup', { title: '2 枚目' })
    assert.equal(f.room.getCard('s_dup')!.gembaseId, '')
    assert.equal(f.room.getCard('s_dup')!.createdBy, 'member2')
    await check('重複の整理')
  }))

test('③-A52: 利用者の画面で現れたカード(貼り付け・複製・雛形)は、書かれた createdBy ではなく接続の利用者が作った人になる', () =>
  withFixture(async (f) => {
    const source = await createLinked(f)
    const admin = adminClient(f)
    admin.addCard('s_copy', { ...admin.json(source), id: 's_copy' }) // 全部の欄を写した複製
    admin.addCard('s_claim', { createdBy: 'member1', by: 'member1' })
    admin.addCard('s_none', {})
    for (const id of ['s_copy', 's_claim', 's_none']) {
      assert.equal(f.room.getCard(id)!.createdBy, 'admin1', id)
      assert.equal(admin.json(id)['createdBy'], 'admin1', id)
      assert.equal((await f.get(cardPath(f, id), f.member)).status, 403, id)
    }
    assert.equal(f.room.getCard(source)!.createdBy, 'member1', '元のカードは変わらない')
  }))

test('③-A52: 同じ submissionId の再送は作った人を変えない。別の人の同じ submissionId は、その人が作った人の別のカード', () =>
  withFixture(async (f) => {
    const other = await member2(f)
    const body = { ...FORM, submissionId: 'sub-a52-000001' }
    const first = (await f.post(formPath(f), f.member, body)).json() as { id: string }
    adminClient(f).set(first.id, { note: '直した', by: 'admin1' })
    const again = (await f.post(formPath(f), f.member, body)).json() as { id: string }
    assert.equal(again.id, first.id)
    assert.equal(f.room.getCard(first.id)!.createdBy, 'member1')
    const theirs = (await f.post(formPath(f), other, body)).json() as { id: string }
    assert.notEqual(theirs.id, first.id)
    assert.equal(f.room.getCard(theirs.id)!.createdBy, 'member2')
  }))

test('③-A52: createdBy の無い古いカードは、今までどおり by で判定する。利用者の画面から createdBy は足せない', () =>
  withFixture(async (f) => {
    const { createdBy: _none, ...old } = defaultsFor('request-card') as unknown as Record<string, unknown>
    f.room.putShape({ ...old, id: 's_old', x: 0, y: 0, z: 1, by: 'member1', updatedAt: 1 } as never, 'x')
    const other = await member2(f)
    assert.equal((await f.get(cardPath(f, 's_old'), f.member)).status, 200)
    assert.equal((await f.get(cardPath(f, 's_old'), other)).status, 403)
    const admin = adminClient(f)
    admin.set('s_old', { createdBy: 'member2' })
    assert.equal(f.room.getCard('s_old')!.createdBy, '')
    assert.equal((await f.get(cardPath(f, 's_old'), other)).status, 403)
    admin.set('s_old', { note: '直した', by: 'admin1' })
    assert.equal((await f.get(cardPath(f, 's_old'), f.member)).status, 403, '古いカードは by が替わると読めない(今までどおり)')
  }))

test('③-A54: フォーム: 依頼者の資格が今は取れない間は受付を作らず 送信待ち(管理者には待っている理由)。取れるようになったら依頼者の bearer で作る', () =>
  withFixture(async (f) => {
    const down = mock.method(f.auth, 'credentialFor', async () => ({ unavailable: true as const }))
    const r = await f.post(formPath(f), f.member, FORM)
    assert.equal(r.status, 201, r.text)
    const { id, no, syncState } = r.json() as { id: string; no: string; syncState: string }
    assert.deepEqual({ no, syncState }, { no: '', syncState: '送信待ち' })
    assert.equal(f.gembase.calls.length, 0)
    assert.equal(((await f.get(cardPath(f, id), f.admin)).json() as { syncError: string }).syncError, 'gembase に届かないので待っています')
    down.mock.restore()
    await f.clock.advance(30_000)
    assert.equal(f.gembase.calls.length, 1)
    const cred = f.gembase.calls[0]!.cred
    assert.ok('bearer' in cred, 'ボード用トークンで作った')
    assert.equal(JSON.parse(Buffer.from(cred.bearer.split('.')[1]!, 'base64url').toString('utf8')).username, 'member1')
    assert.match(f.room.getCard(id)!.no, /^R-\d{4}$/)
  }))
