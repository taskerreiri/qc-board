/**
 * gembase の読み戻しの失敗の見え方(③-A10)。
 * 読み戻しが失敗し続けても、ログに 1 行出るだけで画面・/api/health には出なかった。
 * 最後に読めた時刻・失敗中の印(種類と、いつから)を BoardSync.health() に持ち、失敗が続けば ok:false にする。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GembaseError } from '../src/gembase/client'
import { PULL_FAIL_GRACE_MS } from '../src/gembase/sync-context'
import { Client, linkedCard, user, withHarness, type Harness } from './sync-harness'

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
