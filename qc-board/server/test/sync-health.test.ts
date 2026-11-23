/**
 * gembase の読み戻しの失敗の見え方(③-A10)。
 * 読み戻しが失敗し続けても、ログに 1 行出るだけで画面・/api/health には出なかった。
 * 最後に読めた時刻・失敗中の印(種類と、いつから)を BoardSync.health() に持ち、失敗が続けば ok:false にする。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { GembaseError } from '../src/gembase/client'
import { PULL_FAIL_GRACE_MS } from '../src/gembase/sync-context'
import { Client, VALID, linkedCard, user, withHarness, type Harness } from './sync-harness'

async function setup(h: Harness): Promise<void> {
  h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
  const room = await h.newRoom()
  const a = new Client(room, user('試験者A', 'sid-a'))
  await linkedCard(h, a, 's1')
  assert.equal(room.getCard('s1')!.gembaseId, '1')
}

const iso = (ms: number): string => new Date(ms).toISOString()

test('health: 読み戻しが成功する前は ok で、成功時刻は null・失敗中ではない', async () => {
  await withHarness(async (h) => {
    assert.deepEqual(h.sync.health(), {
      ok: true,
      lastPullOkAt: null,
      pullFailing: false,
      pullFailKind: null,
      pullFailingSince: null,
      requestFailing: false,
      requestFailKind: null,
      requestFailingSince: null
    })
  })
})

test('受付の読み戻しが 401 を返し続ける: pullFailing・種類 token・いつから。猶予を過ぎたら ok:false。読めたら消えて最後の成功が進む', async () => {
  await withHarness(async (h) => {
    await setup(h)
    await h.clock.advance(60_000) // 定期の読み戻しが成功
    const okAt = h.clock.t
    assert.equal(h.sync.health().lastPullOkAt, iso(okAt))
    assert.equal(h.sync.health().pullFailing, false)

    h.gembase.queryScript = () => new GembaseError('rejected', 401, 'UNAUTHORIZED', 'token expired')
    await h.clock.advance(60_000)
    const failAt = h.clock.t
    let s = h.sync.health()
    assert.equal(s.pullFailing, true)
    assert.equal(s.pullFailKind, 'token')
    assert.equal(s.pullFailingSince, iso(failAt))
    assert.equal(s.lastPullOkAt, iso(okAt), '最後の成功は動かない')
    assert.equal(s.ok, true, '猶予の間は ok のまま(一時の失敗で止めない)')

    await h.clock.advance(PULL_FAIL_GRACE_MS)
    s = h.sync.health()
    assert.equal(s.ok, false)
    assert.equal(s.pullFailingSince, iso(failAt), '失敗の始まりは続けて失敗しても動かない')

    h.gembase.queryScript = () => 'ok'
    await h.clock.advance(60_000)
    s = h.sync.health()
    assert.equal(s.ok, true)
    assert.equal(s.pullFailing, false)
    assert.equal(s.pullFailKind, null)
    assert.equal(s.pullFailingSince, null)
    assert.equal(s.lastPullOkAt, iso(h.clock.t))
  })
})

test('依頼の状態だけ読めない: requestFailing(受付は読めているので pullFailing ではない)。猶予を過ぎたら ok:false、読めたら消える', async () => {
  await withHarness(async (h) => {
    await setup(h)
    h.gembase.queryScript = (_n, call) => (call.app === 'request' ? new GembaseError('rejected', 403, 'FORBIDDEN', 'no') : 'ok')
    await h.clock.advance(60_000)
    let s = h.sync.health()
    assert.equal(s.pullFailing, false)
    assert.equal(s.lastPullOkAt, iso(h.clock.t), '受付は読めている')
    assert.equal(s.requestFailing, true)
    assert.equal(s.requestFailKind, 'token')
    assert.equal(s.requestFailingSince, iso(h.clock.t))
    assert.equal(s.ok, true)
    await h.clock.advance(PULL_FAIL_GRACE_MS)
    assert.equal(h.sync.health().ok, false)

    h.gembase.queryScript = () => 'ok'
    await h.clock.advance(60_000)
    s = h.sync.health()
    assert.equal(s.requestFailing, false)
    assert.equal(s.requestFailKind, null)
    assert.equal(s.ok, true)
  })
})

test('gembase が止まっている(5xx)は種類 unavailable。ログは 1 回だけでなく、1 時間ごとに再掲する', async () => {
  await withHarness(async (h) => {
    await setup(h)
    h.gembase.queryScript = () => new GembaseError('unavailable', 503, 'HTTP_503', 'down')
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().pullFailKind, 'unavailable')
    const lines = () => h.errors.filter((e) => e.includes('gembase から受付を読めません')).length
    assert.equal(lines(), 1)
    await h.clock.advance(50 * 60_000) // 1 時間たたないうちは増やさない
    assert.equal(lines(), 1)
    await h.clock.advance(11 * 60_000)
    assert.equal(lines(), 2)
    await h.clock.advance(60 * 60_000)
    assert.equal(lines(), 3)
  })
})

// ---- 部屋ごとの失敗(③-A10 follow-up) ---------------------------------------------------------
/** 受付が別々の部屋に 1 件ずつ(gembase の受付 id は '1' と '2')。どちらも読み戻せる状態 */
async function setupTwoRooms(h: Harness): Promise<{ roomA: Awaited<ReturnType<Harness['newRoom']>>; roomB: Awaited<ReturnType<Harness['newRoom']>> }> {
  h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
  const roomA = await h.newRoom()
  const roomB = await h.newRoom()
  await linkedCard(h, new Client(roomA, user('試験者A', 'sid-a')), 's1')
  await linkedCard(h, new Client(roomB, user('試験者A', 'sid-a')), 's2')
  assert.equal(roomA.getCard('s1')!.gembaseId, '1')
  assert.equal(roomB.getCard('s2')!.gembaseId, '2')
  return { roomA, roomB }
}
const only = (id: string) => (_n: number, call: { app: string; query: string }) =>
  call.app === 'intake' && call.query.includes(`"${id}"`) ? new GembaseError('rejected', 401, 'UNAUTHORIZED', 'token expired') : ('ok' as const)

test('失敗は部屋ごとに持つ: 別の部屋の成功では消えない。始まりは一番古い失敗の時刻。自分の部屋が読めたときだけ消える', async () => {
  await withHarness(async (h) => {
    const { roomB } = await setupTwoRooms(h)
    h.gembase.queryScript = only('1') // 部屋 A の受付だけ読めない。部屋 B は毎回読める
    await h.clock.advance(60_000)
    const startA = h.clock.t
    await h.pull(roomB) // 部屋 B の成功が、A の失敗のあとに来る順にする
    let s = h.sync.health()
    assert.equal(s.pullFailing, true, '部屋 B が読めても、部屋 A の失敗は消えない')
    assert.equal(s.pullFailingSince, iso(startA))

    // 部屋 B も読めなくなる(あとから): 始まりは古い方(A)のまま
    h.gembase.queryScript = (n, call) => (call.app === 'intake' ? new GembaseError('unavailable', 503, 'HTTP_503', 'down') : only('1')(n, call))
    await h.clock.advance(60_000)
    s = h.sync.health()
    assert.equal(s.pullFailKind, 'unavailable', '一番古い失敗(A)の、いまの種類')
    assert.equal(s.pullFailingSince, iso(startA))

    // 部屋 A が読めるようになる(B はまだ)。始まりは B の失敗の時刻に変わる
    h.gembase.queryScript = only('2')
    await h.clock.advance(60_000)
    await h.pull(roomB)
    s = h.sync.health()
    assert.equal(s.pullFailing, true)
    assert.equal(s.pullFailKind, 'token')
    assert.ok(s.pullFailingSince !== null && Date.parse(s.pullFailingSince) > startA)

    h.gembase.queryScript = () => 'ok'
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().pullFailing, false)
  })
})

test('受付に紐付いたカードが無くなった部屋の失敗は残らない(読むものが無いので、次の読み戻しで消える)', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    const roomA = await h.newRoom()
    await linkedCard(h, new Client(roomA, user('試験者A', 'sid-a')), 's1')
    h.gembase.queryScript = () => new GembaseError('rejected', 401, 'UNAUTHORIZED', 'token expired')
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().pullFailing, true)
    roomA.shapes.delete('s1') // 紐付いたカードが 1 枚も無くなる
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().pullFailing, false, '古い失敗を出し続けない')
  })
})

test('巡回の対象から外れた部屋(メタが消えた)の失敗の印は消える。残っている部屋の印は残る(③-A169)', async () => {
  await withHarness(async (h) => {
    const { roomA, roomB } = await setupTwoRooms(h)
    h.gembase.queryScript = (_n, call) => (call.app === 'intake' ? new GembaseError('rejected', 401, 'UNAUTHORIZED', 'token expired') : 'ok')
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().pullFailing, true)
    // 部屋 A が一覧から外れる(メタが無くなる)。部屋 B はまだ失敗している
    await rm(join(h.dir, `${roomA.id}.meta.json`))
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().pullFailing, true, '部屋 B の失敗は残る')
    // 部屋 B も外れたら、バナーの元の印は何も残らない
    await rm(join(h.dir, `${roomB.id}.meta.json`))
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().pullFailing, false, '対象外の部屋の古い失敗を出し続けない')
    assert.equal(h.sync.health().ok, true)
  })
})

test('依頼の状態の失敗も部屋ごと: 別の部屋の依頼が読めても消えない', async () => {
  await withHarness(async (h) => {
    await setupTwoRooms(h)
    h.gembase.queryScript = (_n, call) => (call.app === 'request' && call.query.includes('"1"') ? new GembaseError('rejected', 403, 'FORBIDDEN', 'no') : 'ok')
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().requestFailing, true)
    assert.equal(h.sync.health().pullFailing, false)
    h.gembase.queryScript = () => 'ok'
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().requestFailing, false)
  })
})

test('塊(100 件)をまたぐ部屋: 2 つ目の塊が読めないままなら、1 つ目の成功で失敗の始まりが戻らない。猶予を過ぎたら ok:false', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    const room = await h.newRoom()
    const a = new Client(room, user('試験者A', 'sid-a'))
    for (let i = 1; i <= 101; i++) {
      a.addCard(`s${i}`, { ...VALID })
      room.setServerFields(`s${i}`, { gembaseId: String(i), gembaseRevision: '1' }) // gembase に送らず、紐付いた形にする
    }
    // 101 件目(= 2 つ目の塊)を含む検索だけが落ちる
    h.gembase.queryScript = (_n, call) => (call.app === 'intake' && call.query.includes('"101"') ? new GembaseError('unavailable', 503, 'HTTP_503', 'down') : 'ok')
    await h.clock.advance(60_000)
    const since = h.sync.health().pullFailingSince
    assert.ok(since !== null, '失敗が出る')
    await h.clock.advance(60_000)
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().pullFailingSince, since, '1 つ目の塊が読めても、失敗の始まりは戻らない')
    await h.clock.advance(PULL_FAIL_GRACE_MS)
    assert.equal(h.sync.health().ok, false)

    // カードが減って塊が 1 つになれば、2 つ目の塊の失敗は残らない
    room.shapes.delete('s101')
    await h.clock.advance(60_000)
    assert.equal(h.sync.health().pullFailing, false)
    assert.equal(h.sync.health().ok, true)
  })
})
