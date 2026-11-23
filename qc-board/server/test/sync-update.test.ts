import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import * as Y from 'yjs'
import { GembaseError } from '../src/gembase/client'
import { boardUrl, clientKeyFor } from '../src/gembase/mapping'
import type { Room } from '../src/rooms'
import { defaultsFor } from '../../shared/shapes'
import { Client, PUBLIC_URL, REQUEST_TOKEN, SECRET, TOKEN, VALID, cardJson, linkedCard, user, withHarness, type Harness } from './sync-harness'

const MSG_UNSENT = '送れなかった変更を元に戻しました'
const MSG_CONFLICT = 'ほかで変わったので読み直しました'
const MSG_MULTI_ROW = '複数行の受付は朝の画面で直してください'
const MSG_WAITING = 'gembase に届かないので待っています'

/** 受付に紐付いたカード s1 を 1 枚用意する(A が作る。A・B のセッションあり)。gembase の受付 id は '1'、版は '1' */
async function setup(h: Harness, over: Record<string, unknown> = {}): Promise<{ room: Room; a: Client; b: Client }> {
  h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
  h.sessions.set('sid-b', { bearer: 'bearer-of-b' })
  const room = await h.newRoom()
  const a = new Client(room, user('試験者A', 'sid-a'))
  const b = new Client(room, user('試験者B', 'sid-b'))
  await linkedCard(h, a, 's1', over)
  assert.equal(room.getCard('s1')!.gembaseId, '1')
  assert.equal(room.getCard('s1')!.gembaseRevision, '1')
  assert.equal(h.gembase.updates.length, 0)
  return { room, a, b }
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r))
const intakeQueries = (h: Harness): string[] => h.gembase.queries.filter((q) => q.app === 'intake').map((q) => q.query)
const requestQueries = (h: Harness): string[] => h.gembase.queries.filter((q) => q.app === 'request').map((q) => q.query)

test('欄を直すとすぐ 更新待ち。2 秒後に 1 回だけ、変えた欄だけを、その人の bearer と版つきで送り、版を更新して同期済みに戻る', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    a.set('s1', { note: 'メモ' })
    assert.equal(room.getCard('s1')!.syncState, '更新待ち') // 読み戻しに上書きされないよう、すぐ印を付ける

    await h.clock.advance(1999)
    assert.equal(h.gembase.updates.length, 0)
    await h.clock.advance(1)
    assert.equal(h.gembase.updates.length, 1)
    const u = h.gembase.updates[0]!
    assert.equal(u.app, 'intake')
    assert.equal(u.id, '1')
    assert.equal(u.revision, '1')
    assert.deepEqual(u.cred, { bearer: 'bearer-of-a' })
    assert.deepEqual(Object.keys(u.record), ['note']) // 変えていない欄は送らない
    assert.equal(u.record['note']!.value, 'メモ')
    const card = room.getCard('s1')!
    assert.equal(card.syncState, '')
    assert.equal(card.syncError, '')
    assert.equal(card.gembaseRevision, '2')
    assert.equal(h.gembase.byId('1').record['note']!.value, 'メモ')

    // 次の直しは新しい版で送る
    a.set('s1', { priority: '至急' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 2)
    assert.equal(h.gembase.updates[1]!.revision, '2')
    assert.deepEqual(Object.keys(h.gembase.updates[1]!.record), ['priority'])
    assert.equal(room.getCard('s1')!.gembaseRevision, '3')
    assert.deepEqual(h.errors, [])
  })
})

test('続けて 3 回直しても 1 回にまとまる(最後の直しから 2 秒)。直した欄だけが入る', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    a.set('s1', { note: '1' })
    await h.clock.advance(1000)
    a.set('s1', { note: '12', project: '試験工事B' })
    await h.clock.advance(500)
    a.set('s1', { note: '123' })
    await h.clock.advance(1999)
    assert.equal(h.gembase.updates.length, 0)
    await h.clock.advance(1)
    assert.equal(h.gembase.updates.length, 1)
    assert.deepEqual(Object.keys(h.gembase.updates[0]!.record).sort(), ['note', 'project'])
    assert.equal(h.gembase.updates[0]!.record['note']!.value, '123')
    assert.equal(h.gembase.updates[0]!.record['project']!.value, '試験工事B')
    assert.equal(room.getCard('s1')!.syncState, '')
  })
})

test('待ちの間に別の人が直したら、最後に直した人の bearer で送る。動かしただけの人は送る人を変えない', async () => {
  await withHarness(async (h) => {
    const { room, a, b } = await setup(h)
    a.set('s1', { note: 'Aが直した' })
    await h.clock.advance(1000)
    b.set('s1', { lot: 'L-9' }) // B が直した(最後に直した人)
    a.set('s1', { x: 400, y: 300 }) // A が動かしただけ
    await h.clock.advance(1999)
    assert.equal(h.gembase.updates.length, 0, 'B の直しから 2 秒たつまで送らない(動かしても待ちは延びない)')
    await h.clock.advance(1)
    assert.equal(h.gembase.updates.length, 1)
    assert.deepEqual(h.gembase.updates[0]!.cred, { bearer: 'bearer-of-b' })
    assert.deepEqual(Object.keys(h.gembase.updates[0]!.record).sort(), ['items', 'note'])
    assert.equal(room.getCard('s1')!.syncState, '')

    // 逆: B が直したあと A が動かしただけなら、送る人は B
    b.set('s1', { note: 'Bが直した' })
    a.set('s1', { x: 10 })
    await h.clock.advance(2000)
    assert.deepEqual(h.gembase.updates[1]!.cred, { bearer: 'bearer-of-b' })
  })
})

test('ボードだけの欄(位置・件名・担当・机の URL)を直しても 更新待ち にならず、送らない。直したあと元に戻したら送らずに畳む', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    a.set('s1', { x: 80, y: 90, title: '件名', assignee: '検査員', deskUrl: 'https://example.invalid/desk' })
    assert.equal(room.getCard('s1')!.syncState, '')
    await h.clock.advance(5000)
    assert.equal(h.gembase.updates.length, 0)

    a.set('s1', { note: '一時的' })
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    a.set('s1', { note: '' }) // 元に戻した
    assert.equal(room.getCard('s1')!.syncState, '')
    await h.clock.advance(5000)
    assert.equal(h.gembase.updates.length, 0)
  })
})

test('409: gembase でほかの人が変えていたら、読み直して gembase の値に戻り、文が出る。そのあとの直しは新しい版で通る', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.gembase.change('1', { priority: '至急', note: '他人のメモ' }) // 版 2
    a.set('s1', { note: '自分のメモ' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.equal(h.gembase.updates[0]!.revision, '1')
    const card = room.getCard('s1')!
    assert.equal(card.note, '他人のメモ')
    assert.equal(card.priority, '至急')
    assert.equal(card.gembaseRevision, '2')
    assert.equal(card.syncState, '')
    assert.equal(card.syncError, MSG_CONFLICT)

    a.set('s1', { lot: 'L-1' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 2)
    assert.equal(h.gembase.updates[1]!.revision, '2')
    assert.equal(room.getCard('s1')!.syncError, '') // 送れたら文は消える
    assert.deepEqual(h.errors, [])
  })
})

test('409 のあと読み直せなければ 更新待ち のまま。定期で送り直し、読めれば直る', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.gembase.change('1', { note: '他人のメモ' })
    h.gembase.queryScript = (n) => (n < 2 ? new GembaseError('unavailable', 503, 'HTTP_503', 'down') : 'ok') // 最初の読み(受付・明細)が落ちる
    a.set('s1', { project: '試験工事B' })
    await h.clock.advance(2000)
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    assert.equal(room.getCard('s1')!.project, '試験工事B') // 直しは捨てない
    h.gembase.queryScript = () => 'ok'
    await h.clock.advance(30_000)
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(room.getCard('s1')!.note, '他人のメモ')
    assert.equal(room.getCard('s1')!.project, '試験工事')
  })
})

test('403 FIELD_LOCKED: 変更は gembase の値に戻り「gembase が変更を断りました」。送り直さない', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.gembase.updateScript = () => new GembaseError('rejected', 403, 'FIELD_LOCKED', 'この欄は固定されています')
    a.set('s1', { partNo: 'Z9-M0002' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    const card = room.getCard('s1')!
    assert.equal(card.partNo, 'Z9-M0001')
    assert.equal(card.syncState, '')
    assert.equal(card.syncError, 'gembase が変更を断りました: この欄は固定されています')
    await h.clock.advance(120_000)
    assert.equal(h.gembase.updates.length, 1)
    assert.deepEqual(h.errors, [])
  })
})

test('セッションが無い人の変更は、ボード用トークンで送らず捨てて gembase の値に戻す', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.sessions.delete('sid-a') // サーバーの再起動・期限切れなど
    a.set('s1', { note: '送れない直し' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 0, '欄の変更をボード用トークンで送ってはいけない')
    assert.ok(h.gembase.updates.every((u) => !('token' in u.cred)))
    const card = room.getCard('s1')!
    assert.equal(card.note, '')
    assert.equal(card.syncState, '')
    assert.equal(card.syncError, MSG_UNSENT)
    assert.equal(a.json('s1')['note'], '') // 利用者の画面にも戻る
    await h.clock.advance(120_000)
    assert.equal(h.gembase.updates.length, 0)
  })
})

test('資格が一時的に取れないだけ(unavailable・例外)なら、直しを捨てず 更新待ち のまま待ち、取れるようになった定期の巡回で送る', async () => {
  for (const fault of ['unavailable', 'throw'] as const) {
    await withHarness(async (h) => {
      const { room, a } = await setup(h)
      h.credentialFaults.set('sid-a', fault)
      a.set('s1', { note: '待たされる直し' })
      await h.clock.advance(2000)
      assert.equal(h.gembase.updates.length, 0)
      let card = room.getCard('s1')!
      assert.equal(card.syncState, '更新待ち', fault)
      assert.equal(card.note, '待たされる直し', '直しを捨ててはいけない')
      assert.equal(card.syncError, MSG_WAITING, '待っていることを画面に出す(「元に戻しました」と嘘を言ってはいけない)')

      await h.clock.advance(30_000) // 定期の巡回: まだ取れない
      await h.clock.advance(30_000)
      assert.equal(h.gembase.updates.length, 0)
      assert.equal(room.getCard('s1')!.syncState, '更新待ち')
      assert.equal(room.getCard('s1')!.note, '待たされる直し')

      h.credentialFaults.delete('sid-a') // 取れるようになった
      await h.clock.advance(30_000)
      assert.equal(h.gembase.updates.length, 1)
      assert.deepEqual(h.gembase.updates[0]!.cred, { bearer: 'bearer-of-a' })
      assert.deepEqual(Object.keys(h.gembase.updates[0]!.record), ['note'])
      card = room.getCard('s1')!
      assert.equal(card.syncState, '')
      assert.equal(card.syncError, '')
      assert.equal(h.gembase.byId('1').record['note']!.value, '待たされる直し')
      assert.deepEqual(h.errors, [])
    })
  }
})

test('送れずに待っている間は「gembase に届かないので待っています」を出し、送れたら消す(資格・gembase のどちらが届かなくても)', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    // 資格が取れない
    h.credentialFaults.set('sid-a', 'unavailable')
    a.set('s1', { note: '1' })
    assert.equal(room.getCard('s1')!.syncError, '', '直した直後はまだ待ちの文を出さない')
    await h.clock.advance(2000)
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    assert.equal(room.getCard('s1')!.syncError, MSG_WAITING)
    a.set('s1', { x: 50 }) // 待っている間にカードを動かしても、待ちの文は消えない
    assert.equal(room.getCard('s1')!.syncError, MSG_WAITING)
    h.credentialFaults.delete('sid-a')
    // 資格は取れたが、gembase の更新が届かない
    h.gembase.updateScript = (n) => (n === 0 ? new GembaseError('unavailable', 503, 'HTTP_503', 'down') : 'ok')
    await h.clock.advance(30_000)
    assert.equal(h.gembase.updates.length, 1)
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    assert.equal(room.getCard('s1')!.syncError, MSG_WAITING)
    // 届いた
    await h.clock.advance(30_000)
    assert.equal(h.gembase.updates.length, 2)
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(room.getCard('s1')!.syncError, '')
    assert.equal(h.gembase.byId('1').record['note']!.value, '1')
  })
})

test('資格が取れない間は、直すたびに取りに行かない(定期の巡回まで待つ)', async () => {
  await withHarness(async (h) => {
    const { a } = await setup(h)
    h.credentialFaults.set('sid-a', 'unavailable')
    const base = h.credentialCalls
    a.set('s1', { note: '1' })
    await h.clock.advance(2000)
    assert.equal(h.credentialCalls, base + 1)
    a.set('s1', { note: '12' })
    await h.clock.advance(2000)
    a.set('s1', { note: '123' })
    await h.clock.advance(2000)
    assert.equal(h.credentialCalls, base + 1, '待ちの間も、直すたびに資格を取りに行っている')
    await h.clock.advance(30_000)
    assert.equal(h.credentialCalls, base + 2)
  })
})

test('資格が取れずに待っている間にセッションが無くなったら(null)、そのとき「送れなかった変更を元に戻しました」で戻す', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.credentialFaults.set('sid-a', 'unavailable')
    a.set('s1', { note: '待っている間に切れる' })
    await h.clock.advance(2000)
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    h.credentialFaults.delete('sid-a')
    h.sessions.delete('sid-a') // 取り直しが断られて、セッションが消えた
    await h.clock.advance(30_000)
    assert.equal(h.gembase.updates.length, 0)
    assert.equal(room.getCard('s1')!.note, '')
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(room.getCard('s1')!.syncError, MSG_UNSENT)
  })
})

test('送った bearer が 401(セッション切れ)でも、トークンに切り替えず、送れなかった変更を元に戻す', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.gembase.updateScript = () => new GembaseError('rejected', 401, 'UNAUTHORIZED', 'expired')
    a.set('s1', { note: '期限切れで送れない' })
    await h.clock.advance(2000)
    assert.deepEqual(h.gembase.updates.map((u) => u.cred), [{ bearer: 'bearer-of-a' }])
    assert.equal(room.getCard('s1')!.note, '')
    assert.equal(room.getCard('s1')!.syncError, MSG_UNSENT)
    await h.clock.advance(120_000)
    assert.equal(h.gembase.updates.length, 1)
  })
})

test('読み戻せないときの「元に戻す」は、比べる元の値に戻す(gembase が落ちていても直しは捨てる)', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.sessions.delete('sid-a')
    h.gembase.queryScript = () => new GembaseError('unavailable', 0, 'NETWORK_ERROR', 'down')
    a.set('s1', { note: '直し', priority: '至急' })
    await h.clock.advance(2000)
    const card = room.getCard('s1')!
    assert.equal(card.note, '')
    assert.equal(card.priority, '通常')
    assert.equal(card.syncState, '')
    assert.equal(card.syncError, MSG_UNSENT)
    assert.equal(h.gembase.updates.length, 0)
  })
})

test('400 invalid: エラー(errors をつないだ文)。直しは残り、読み戻しに上書きされず、中身が変わるまで送り直さない', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.gembase.updateScript = (n) => (n === 0 ? new GembaseError('invalid', 400, 'INVALID_RECORD', 'bad', [{ field: 'note', message: '長すぎます' }]) : 'ok')
    a.set('s1', { note: '長い' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    let card = room.getCard('s1')!
    assert.equal(card.syncState, 'エラー')
    assert.equal(card.syncError, 'note: 長すぎます')
    assert.equal(card.note, '長い')

    await h.pull(room) // 読み戻しは、断られた直しを消さない
    assert.equal(room.getCard('s1')!.note, '長い')
    assert.equal(room.getCard('s1')!.syncState, 'エラー')
    a.set('s1', { x: 123, title: '動かした' }) // 送る中身を変えない更新
    await h.clock.advance(120_000)
    assert.equal(h.gembase.updates.length, 1)

    a.set('s1', { note: '短く直した' })
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 2)
    card = room.getCard('s1')!
    assert.equal(card.syncState, '')
    assert.equal(card.syncError, '')
    assert.equal(h.gembase.byId('1').record['note']!.value, '短く直した')

    // 断られたあと元の値に戻したら、エラーは消える
    h.gembase.updateScript = () => new GembaseError('invalid', 400, 'INVALID_RECORD', 'bad')
    a.set('s1', { lot: 'L-3' })
    await h.clock.advance(2000)
    assert.equal(room.getCard('s1')!.syncState, 'エラー')
    a.set('s1', { lot: '' })
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(room.getCard('s1')!.syncError, '')
  })
})

test('5xx・通信失敗は 更新待ち のまま。直すたびに叩かず、30 秒の定期で送り直し、送れたら同期済み', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.gembase.updateScript = (n) => (n === 0 ? new GembaseError('unavailable', 503, 'HTTP_503', 'down') : 'ok')
    a.set('s1', { note: '1' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    assert.equal(room.getCard('s1')!.syncError, MSG_WAITING)

    a.set('s1', { note: '12' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1, '落ちている間は、直すたびに叩かない')
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')

    await h.clock.advance(26_000) // 起動から 30 秒の定期の巡回
    assert.equal(h.gembase.updates.length, 2)
    assert.equal(h.gembase.updates[1]!.record['note']!.value, '12')
    assert.deepEqual(h.gembase.updates[1]!.cred, { bearer: 'bearer-of-a' })
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.deepEqual(h.errors, [])
  })
})

test('送っている間にまた直されたら、同期済みにせず 更新待ち のまま次の送りに回す', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    a.set('s1', { note: '最初' })
    const release = h.gembase.hold('update')
    const first = h.clock.advance(2000)
    await tick()
    assert.equal(h.gembase.updates.length, 1)
    a.set('s1', { note: '途中で直した' })
    release()
    await first
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    assert.equal(room.getCard('s1')!.note, '途中で直した')
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 2)
    assert.equal(h.gembase.updates[1]!.record['note']!.value, '途中で直した')
    assert.equal(h.gembase.updates[1]!.revision, '2')
    assert.equal(room.getCard('s1')!.syncState, '')
  })
})

test('作成が飛んでいる間に直したら、作成が返ったあとに(直した人の bearer で)差分だけ update が出る', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    h.sessions.set('sid-b', { bearer: 'bearer-of-b' })
    const release = h.gembase.hold('create')
    const room = await h.newRoom()
    const a = new Client(room, user('試験者A', 'sid-a'))
    const b = new Client(room, user('試験者B', 'sid-b'))
    a.addCard('s1', VALID)
    a.send('s1')
    await tick()
    assert.equal(h.gembase.calls.length, 1) // create が飛んでいる
    b.set('s1', { note: '作成中に直した' })
    a.set('s1', { x: 300 })
    release()
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1)
    assert.equal(h.gembase.updates.length, 0)
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    assert.equal(room.getCard('s1')!.no, 'R-0001')

    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    const u = h.gembase.updates[0]!
    assert.equal(u.id, '1')
    assert.equal(u.revision, '1')
    assert.deepEqual(u.cred, { bearer: 'bearer-of-b' })
    assert.deepEqual(Object.keys(u.record), ['note'])
    assert.equal(u.record['note']!.value, '作成中に直した')
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(h.gembase.byId('1').record['note']!.value, '作成中に直した')
  })
})

test('作成が飛んでいる間に直さなければ、作成のあと update は出ない', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    const release = h.gembase.hold('create')
    const room = await h.newRoom()
    const a = new Client(room, user('試験者A', 'sid-a'))
    a.addCard('s1', VALID)
    a.send('s1')
    await tick()
    a.set('s1', { x: 300, title: '動かしただけ' })
    release()
    await h.settle(room)
    assert.equal(room.getCard('s1')!.syncState, '')
    await h.clock.advance(10_000)
    assert.equal(h.gembase.updates.length, 0)
  })
})

test('読み戻し: 受付番号・優先度の変更と依頼の 保留 がカードに来る。トークンは受付=ボード用、依頼=依頼用。書込は 1 回も出ない', async () => {
  await withHarness(async (h) => {
    const { room } = await setup(h)
    h.gembase.change('1', { priority: '至急', note: 'gembase で直した' })
    h.gembase.byId('1').receiptNo = 'R-0100'
    h.gembase.requests = [
      { intakeId: '1', status: '保留' },
      { intakeId: '1', status: '実施中' }
    ]
    await h.pull(room)
    const card = room.getCard('s1')!
    assert.equal(card.no, 'R-0100')
    assert.equal(card.priority, '至急')
    assert.equal(card.note, 'gembase で直した')
    assert.equal(card.status, '保留')
    assert.equal(card.intakeState, '確定')
    assert.equal(card.gembaseRevision, '2')
    assert.equal(card.syncState, '')
    assert.equal(cardJson(room, 's1')['note'], 'gembase で直した')

    assert.deepEqual(intakeQueries(h), ['$id in ("1")'])
    assert.deepEqual(requestQueries(h), ['intake_id in ("1")'])
    assert.deepEqual(h.gembase.queries.find((q) => q.app === 'intake')!.cred, { token: TOKEN })
    assert.deepEqual(h.gembase.queries.find((q) => q.app === 'request')!.cred, { token: REQUEST_TOKEN })

    // 読み戻しの書込は送信の契機にならない(1 回も update が出ない)。何度読んでも同じ
    await h.pull(room)
    await h.clock.advance(300_000)
    assert.equal(h.gembase.updates.length, 0)
    assert.deepEqual(h.errors, [])

    // 読み戻した値が「比べる元」にもなっている: そのあと動かしただけで、読み戻した値を gembase に送り返さない
    const mover = new Client(room, user('試験者A', 'sid-a'))
    mover.set('s1', { x: 77, y: 88 })
    assert.equal(room.getCard('s1')!.syncState, '')
    await h.clock.advance(5000)
    assert.equal(h.gembase.updates.length, 0)

    // 依頼が全部 完了 になれば 完了
    h.gembase.requests = [{ intakeId: '1', status: '完了' }]
    await h.pull(room)
    assert.equal(room.getCard('s1')!.status, '完了')
    // 受付が 差戻し なら、依頼にかかわらず 差戻し
    h.gembase.byId('1').intakeState = '差戻し'
    await h.pull(room)
    assert.equal(room.getCard('s1')!.status, '差戻し')
    assert.equal(room.getCard('s1')!.intakeState, '差戻し')
  })
})


test('読み戻しは 60 秒ごと(QC_GEMBASE_PULL_SEC の既定)。直して送ったあとの読み戻しでも、update は 1 回のまま', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    assert.equal(h.gembase.queries.length, 0) // 紐付いたカードが無かった起動時は、読む物が無い
    await h.clock.advance(59_999)
    assert.equal(h.gembase.queries.length, 0)
    await h.clock.advance(1)
    assert.equal(intakeQueries(h).length, 1)
    assert.equal(requestQueries(h).length, 1)

    a.set('s1', { note: 'メモ' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    await h.clock.advance(60_000 * 5)
    assert.equal(h.gembase.updates.length, 1, '読み戻しの書込が、また送信を呼んでいる')
    assert.ok(intakeQueries(h).length >= 6)
    assert.equal(room.getCard('s1')!.note, 'メモ')
    assert.equal(room.getCard('s1')!.syncState, '')
  })
})

test('更新待ち のカードは読み戻しで上書きされない(その後、送るときに版が違えば読み直して gembase の値になる)', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    a.set('s1', { note: '自分の直し' })
    h.gembase.change('1', { note: '他人の直し', priority: '至急' })
    await h.pull(room)
    assert.ok(intakeQueries(h).length >= 1)
    let card = room.getCard('s1')!
    assert.equal(card.note, '自分の直し')
    assert.equal(card.priority, '通常') // 更新待ち の間はカードごと飛ばす
    assert.equal(card.syncState, '更新待ち')
    assert.equal(card.gembaseRevision, '1')

    await h.clock.advance(2000)
    card = room.getCard('s1')!
    assert.equal(card.note, '他人の直し')
    assert.equal(card.priority, '至急')
    assert.equal(card.syncError, MSG_CONFLICT)
  })
})

test('101 件のカードは 100 件と 1 件の 2 回に分けて読む(受付 2 回・依頼 2 回)', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    const c = new Client(room, user('試験者A', 'sid-a'))
    for (let i = 0; i < 101; i++) {
      c.addCard(`c${i}`, { archived: true }) // 作成の対象にならないカード(archived)を、サーバーが紐付けた状態にする
      h.gembase.add(`key${i}`)
      room.setServerFields(`c${i}`, { gembaseId: String(i + 1), gembaseRevision: '1', intakeState: '確定', syncState: '' })
    }
    h.gembase.change('1', { priority: '至急' })
    h.gembase.change('101', { priority: '至急' })
    await h.pull(room)

    assert.equal(intakeQueries(h).length, 2)
    assert.equal(requestQueries(h).length, 2)
    const count = (q: string): number => q.split('","').length
    assert.deepEqual(intakeQueries(h).map(count), [100, 1])
    assert.deepEqual(requestQueries(h).map(count), [100, 1])
    assert.equal(room.getCard('c0')!.priority, '至急')
    assert.equal(room.getCard('c100')!.priority, '至急')
    assert.equal(room.getCard('c50')!.priority, '通常')
    assert.equal(room.getCard('c50')!.no, 'R-0051')
    assert.equal(h.gembase.updates.length, 0)
  })
})

test('受付の id に " や \\ があっても、検索の文字列を壊さない(escape する)', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者A', 'sid-a'))
    c.addCard('q1', { archived: true })
    room.setServerFields('q1', { gembaseId: 'a"b\\c', gembaseRevision: '1', syncState: '' })
    await h.pull(room)
    assert.equal(h.gembase.queries[0]!.query, '$id in ("a\\"b\\\\c")')
    assert.equal(h.gembase.queries[1]!.query, 'intake_id in ("a\\"b\\\\c")')
    // その受付は見つからない(試験の gembase には無い)
    assert.equal(room.getCard('q1')!.syncState, 'エラー')
    assert.equal(room.getCard('q1')!.syncError, 'gembase に受付が見つかりません')
  })
})

test('gembase から消えた受付は エラー(gembase に受付が見つかりません)。見つかれば直る。更新待ち のカードは送るときに分かる', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    const gone = h.gembase.byId('1')
    h.gembase.stored.clear()
    await h.pull(room)
    assert.equal(room.getCard('s1')!.syncState, 'エラー')
    assert.equal(room.getCard('s1')!.syncError, 'gembase に受付が見つかりません')
    assert.equal(room.getCard('s1')!.gembaseId, '1') // 紐付けは残す

    h.gembase.stored.set('k', gone)
    await h.pull(room)
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(room.getCard('s1')!.syncError, '')

    // 直したあとに受付が消えていた(送ると 404 になり、読み直して分かる)
    a.set('s1', { note: '直した' })
    h.gembase.stored.clear()
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.equal(room.getCard('s1')!.syncState, 'エラー')
    assert.equal(room.getCard('s1')!.syncError, 'gembase に受付が見つかりません')
  })
})

test('読んでいる間に自分の変更が送られたら、古い読み戻しでカードを上書きしない', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    await h.pull(room) // 明細の行・比べる元を先に用意する(送るときに検索が要らない)
    const release = h.gembase.hold('query')
    const pulling = h.pull(room) // 版 1 の受付を読んだところで返りが止まる
    await tick()
    a.set('s1', { note: '送った直し' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.equal(room.getCard('s1')!.gembaseRevision, '2')
    release()
    await pulling
    const card = room.getCard('s1')!
    assert.equal(card.note, '送った直し')
    assert.equal(card.gembaseRevision, '2')
    assert.equal(card.syncState, '')
  })
})

test('版の復元で古い priority に戻ったカードは、読み戻しで gembase の値に直る。古い値は送らない', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    const v = await room.saveVersion('通常のとき', 'tester')
    a.set('s1', { priority: '至急' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.equal(room.getCard('s1')!.priority, '至急')

    assert.equal(await room.restoreVersion(v.id, 'tester'), true)
    assert.equal(room.getCard('s1')!.priority, '通常') // 復元の直後は古い値
    assert.equal(room.getCard('s1')!.gembaseRevision, '1')
    await h.settle(room) // 復元が呼んだ巡回(作成・読み戻し)に合流する

    const card = room.getCard('s1')!
    assert.equal(card.priority, '至急')
    assert.equal(card.gembaseRevision, '2')
    assert.equal(card.syncState, '')
    await h.clock.advance(10_000)
    assert.equal(h.gembase.updates.length, 1, '復元した古い値を gembase に送ってはいけない')
  })
})

test('版の復元で戻った未送信のカードは、30 秒の定期を待たずに作られる', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const snap = new Y.Doc()
    snap.transact(() => {
      const m = new Y.Map<unknown>()
      for (const [k, v] of Object.entries({ ...defaultsFor('request-card'), ...VALID, id: 'r1', x: 0, y: 0, z: 1, by: '', updatedAt: 1 })) m.set(k, v)
      ;(snap.getMap('shapes') as Y.Map<Y.Map<unknown>>).set('r1', m)
    })
    const dir = join(h.dir, `${room.id}.versions`)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'v_abc.yjs'), Y.encodeStateAsUpdate(snap))
    assert.equal(await room.restoreVersion('v_abc', 'tester'), true)
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1)
    assert.equal(h.gembase.calls[0]!.clientKey, clientKeyFor(SECRET, room.id, 'r1'))
    assert.equal(room.getCard('r1')!.no, 'R-0001')
  })
})

test('ボードから外す(archived)と board_url を空に(ボード用トークン)、戻すと書き直す。欄の変更ではないので 更新待ち にならない', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    a.set('s1', { archived: true })
    assert.equal(room.getCard('s1')!.syncState, '')
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 1)
    let u = h.gembase.updates[0]!
    assert.deepEqual(u.record, { board_url: { value: '' } })
    assert.deepEqual(u.cred, { token: TOKEN })
    assert.equal(u.id, '1')
    assert.equal(u.revision, '1')
    assert.equal(room.getCard('s1')!.gembaseRevision, '2')
    assert.equal(h.gembase.byId('1').record['board_url']!.value, '')

    a.set('s1', { archived: false })
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 2)
    u = h.gembase.updates[1]!
    assert.deepEqual(u.record, { board_url: { value: boardUrl(PUBLIC_URL, room.id, 's1') } })
    assert.deepEqual(u.cred, { token: TOKEN })
    assert.equal(u.revision, '2')

    // archived を変えない更新では書かない
    a.set('s1', { x: 5 })
    await h.settle(room)
    await h.clock.advance(120_000)
    assert.equal(h.gembase.updates.length, 2)
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.deepEqual(h.errors, [])
  })
})

test('自動アーカイブ(サーバー起点)で外れたカードを、そのあと関係ない欄で直しても board_url は書かない', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    room.setServerFields('s1', { status: '完了', closedAt: h.clock.now() })
    assert.equal(room.autoArchive(1, h.clock.now() + 2 * 86400_000), 1) // 2 日前に 完了 になったカード
    assert.equal(room.getCard('s1')!.archived, true)
    a.set('s1', { note: '関係ない直し' })
    await h.settle(room)
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.deepEqual(Object.keys(h.gembase.updates[0]!.record), ['note'])
    await h.clock.advance(120_000)
    assert.equal(h.gembase.updates.length, 1, 'サーバー起点の archived の変化を、クライアントの変化と取り違えている')

    // クライアントがボードに戻す(true → false)のは、これまで通り board_url を書き直す
    a.set('s1', { archived: false })
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 2)
    assert.deepEqual(h.gembase.updates[1]!.record, { board_url: { value: boardUrl(PUBLIC_URL, room.id, 's1') } })
  })
})

test('版の復元で archived が変わったカードも、そのあとの関係ない直しで board_url を書かない', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    a.set('s1', { archived: true })
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 1) // board_url を空にした
    const v = await room.saveVersion('外したあと', 'tester')
    a.set('s1', { archived: false })
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 2) // 書き直した
    assert.equal(await room.restoreVersion(v.id, 'tester'), true) // archived: true に戻る(サーバー起点)
    await h.settle(room)
    assert.equal(room.getCard('s1')!.archived, true)
    const before = h.gembase.updates.length
    const b = new Client(room, user('試験者B', 'sid-b'))
    b.set('s1', { note: '関係ない直し' })
    await h.clock.advance(2000)
    assert.ok(h.gembase.updates.length > before, '直しが送られていない')
    assert.ok(h.gembase.updates.slice(before).every((u) => !('board_url' in u.record)), '復元の archived の変化で board_url を書いた')
  })
})

test('board_url の書込が 404・409 で失敗し続けても、ログはカードごとに 1 行だけ(秘密なし)。定期の送り直しは続く', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    await linkedCard(h, a, 's2')
    h.gembase.updateScript = (_n, call) => (call.id === '1' ? new GembaseError('rejected', 404, 'NOT_FOUND', 'x') : new GembaseError('conflict', 409, 'CONFLICT', 'y'))
    a.set('s1', { archived: true })
    a.set('s2', { archived: true })
    await h.settle(room)
    await h.clock.advance(30_000)
    await h.clock.advance(30_000)
    assert.ok(h.gembase.updates.length >= 6, '定期の送り直しが続いていない')
    assert.equal(h.errors.length, 2, `カードごとに 1 行: ${h.errors.join(' / ')}`)
    assert.ok(h.errors.every((l) => !l.includes(TOKEN) && !l.includes('bearer-of')))
    assert.ok(h.errors[0]!.includes('404') && h.errors[1]!.includes('409'))
  })
})

test('ボードから消えたカードの覚え(2 秒の待ち)は、読み戻しの巡回で捨てる', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    const idle = h.clock.pending
    a.set('s1', { note: '直した' })
    assert.equal(h.clock.pending, idle + 1) // 2 秒の待ち
    // カードがボードから無くなった(クライアントの削除はサーバーが archived で戻す(③-A135)ので、サーバー起点で消す)
    room.doc.transact(() => room.shapes.delete('s1'), { server: true, user: 'tester' })
    await h.pull(room)
    assert.equal(h.clock.pending, idle, '消えたカードの待ちが残っている')
    await h.clock.advance(5000)
    assert.equal(h.gembase.updates.length, 0)
  })
})

test('archived を変えると同時に守る欄を偽って書いても(サーバーが戻す)、archived の変化は取りこぼさず board_url を空にする', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    a.set('s1', { archived: true, no: 'R-9999', status: '完了' })
    assert.equal(room.getCard('s1')!.no, 'R-0001') // 守る欄は戻る
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 1)
    assert.deepEqual(h.gembase.updates[0]!.record, { board_url: { value: '' } })
    assert.deepEqual(h.gembase.updates[0]!.cred, { token: TOKEN })
  })
})

test('board_url の書込が失敗しても残り、クライアントの更新では急がず、定期で書き直す', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.gembase.updateScript = (n) => (n === 0 ? new GembaseError('unavailable', 503, 'HTTP_503', 'down') : 'ok')
    a.set('s1', { archived: true })
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 1)
    a.set('s1', { x: 1 })
    a.set('s1', { x: 2 })
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 1)
    await h.clock.advance(30_000)
    assert.equal(h.gembase.updates.length, 2)
    assert.deepEqual(h.gembase.updates[1]!.record, { board_url: { value: '' } })
    assert.equal(h.gembase.byId('1').record['board_url']!.value, '')
    await h.clock.advance(120_000)
    assert.equal(h.gembase.updates.length, 2)
  })
})

test('ボード用トークンが board_url を断ったら、1 行だけログ(秘密なし)を出し、定期で書き直す', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    h.gembase.updateScript = (n) => (n < 2 ? new GembaseError('rejected', 403, 'FORBIDDEN', 'no') : 'ok')
    a.set('s1', { archived: true })
    await h.settle(room)
    await h.clock.advance(30_000)
    assert.equal(h.gembase.updates.length, 2)
    assert.equal(h.errors.length, 1)
    assert.ok(!h.errors[0]!.includes(TOKEN))
    await h.clock.advance(30_000)
    assert.equal(h.gembase.updates.length, 3)
    assert.equal(h.gembase.byId('1').record['board_url']!.value, '')
  })
})

test('明細が 1 行の受付: 行の id と、ボードの知らない列を残したまま、変えた欄を重ねて送る(変えていない欄は items 以外に出さない)', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h, { lot: 'L-1', qty: '3' })
    const items = h.gembase.byId('1').record['items']!.value as Array<{ id: string; value: Record<string, { value: unknown; type?: string }> }>
    assert.equal(items.length, 1)
    items[0]!.value['memo_col'] = { value: 'ボードの知らない列', type: 'SINGLE_LINE_TEXT' }
    a.set('s1', { partNo: 'Z9-M0002' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    const u = h.gembase.updates[0]!
    assert.deepEqual(Object.keys(u.record), ['items'])
    assert.deepEqual(u.record['items']!.value, [
      {
        id: items[0]!.id,
        value: {
          target_id: { value: 'Z9-M0002' },
          insp_method: { value: '外観' },
          weld_no: { value: '' },
          lot: { value: 'L-1' },
          qty: { value: '3' },
          memo_col: { value: 'ボードの知らない列' }
        }
      }
    ])
    assert.equal(room.getCard('s1')!.syncState, '')
  })
})

test('明細が 2 行以上の受付: items は送らず、明細の欄は gembase の値に戻し「複数行の受付は朝の画面で直してください」。ほかの欄は送る', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    const rec = h.gembase.byId('1').record
    const rows = rec['items']!.value as Array<{ id: string; value: Record<string, { value: unknown }> }>
    rec['items'] = { value: [rows[0]!, { id: 'row-2', value: { ...rows[0]!.value, target_id: { value: 'Z9-M0009' } } }] }
    h.gembase.change('1', {}) // 版を進める
    await h.pull(room) // カードの版・明細の行を読み直す

    a.set('s1', { partNo: 'Z9-M0002', note: 'メモ' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.deepEqual(Object.keys(h.gembase.updates[0]!.record), ['note'])
    const card = room.getCard('s1')!
    assert.equal(card.partNo, 'Z9-M0001')
    assert.equal(card.note, 'メモ')
    assert.equal(card.syncState, '')
    assert.equal(card.syncError, MSG_MULTI_ROW)

    // 明細の欄だけを直したときは、1 回も送らない
    a.set('s1', { inspMethod: 'UT', weldNo: 'W-1' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.equal(room.getCard('s1')!.inspMethod, '外観')
    assert.equal(room.getCard('s1')!.weldNo, '')
    assert.equal(room.getCard('s1')!.syncError, MSG_MULTI_ROW)
    assert.equal(room.getCard('s1')!.syncState, '')
  })
})

test('送る中身に新しく生じた不備(数量が数でない)があれば、送らず 更新待ち のまま文を出す。直せば送る', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h, { qty: '3' })
    a.set('s1', { qty: 'abc' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 0)
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    assert.equal(room.getCard('s1')!.syncError, '数量は数で入れてください(例: 3)')
    assert.equal(room.getCard('s1')!.qty, 'abc') // 直しは残る
    await h.clock.advance(60_000)
    assert.equal(h.gembase.updates.length, 0)

    a.set('s1', { qty: '5' })
    assert.equal(room.getCard('s1')!.syncError, '')
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.equal((h.gembase.updates[0]!.record['items']!.value as Array<{ value: Record<string, { value: unknown }> }>)[0]!.value['qty']!.value, '5')
    assert.equal(room.getCard('s1')!.syncState, '')
  })
})

test('受付が元から持つ不備(UT で溶接線が空)があっても、ほかの欄の直しは送れる', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    // gembase 側の受付が、ボードの基準では不備(UT なのに溶接線が空)の状態で読み戻されたとする
    const rows = h.gembase.byId('1').record['items']!.value as Array<{ value: Record<string, { value: unknown }> }>
    rows[0]!.value['insp_method'] = { value: 'UT' }
    h.gembase.change('1', {})
    await h.pull(room)
    assert.equal(room.getCard('s1')!.inspMethod, 'UT')
    a.set('s1', { note: '別の欄を直した' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.deepEqual(Object.keys(h.gembase.updates[0]!.record), ['note'])
  })
})

test('依頼の状態を読めなくても、受付の欄は読み戻す(状態は書き換えない)。ログは 1 行で、読めれば戻る', async () => {
  await withHarness(async (h) => {
    const { room } = await setup(h)
    h.gembase.requests = [{ intakeId: '1', status: '保留' }]
    await h.pull(room)
    assert.equal(room.getCard('s1')!.status, '保留')

    h.gembase.change('1', { priority: '至急' })
    h.gembase.queryScript = (_n, call) => (call.app === 'request' ? new GembaseError('rejected', 403, 'FORBIDDEN', 'no') : 'ok')
    await h.pull(room)
    await h.pull(room)
    assert.equal(room.getCard('s1')!.priority, '至急')
    assert.equal(room.getCard('s1')!.status, '保留') // 依頼を読めないので、依頼から決まる状態は今のまま(「依頼なし = 受付」に戻さない)
    assert.equal(h.errors.length, 1)
    assert.ok(!h.errors[0]!.includes(REQUEST_TOKEN))
    assert.ok(!h.errors[0]!.includes(TOKEN))

    h.gembase.queryScript = () => 'ok'
    h.gembase.requests = [{ intakeId: '1', status: '実施中' }]
    await h.pull(room)
    assert.equal(room.getCard('s1')!.status, '実施中')

    // 受付だけで決まる 取消 は、依頼を読めなくても反映する
    h.gembase.queryScript = (_n, call) => (call.app === 'request' ? new GembaseError('unavailable', 503, 'HTTP_503', 'down') : 'ok')
    h.gembase.byId('1').intakeState = '取消'
    await h.pull(room)
    assert.equal(room.getCard('s1')!.status, '取消')
  })
})

test('受付を読めなければ(落ちている・トークン不可)カードを触らず、ログは 1 行だけ。復旧すれば読み戻す', async () => {
  await withHarness(async (h) => {
    const { room } = await setup(h)
    h.gembase.change('1', { priority: '至急' })
    h.gembase.queryScript = () => new GembaseError('rejected', 401, 'UNAUTHORIZED', 'bad token')
    await h.pull(room)
    await h.pull(room)
    await h.pull(room)
    assert.equal(room.getCard('s1')!.priority, '通常')
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(h.errors.length, 1)
    assert.ok(!h.errors[0]!.includes(TOKEN))
    h.gembase.queryScript = () => 'ok'
    await h.pull(room)
    assert.equal(room.getCard('s1')!.priority, '至急')
  })
})

test('起動時にも読み戻す(止めている間に gembase で変わった値が、起動後すぐカードに来る)', async () => {
  await withHarness(async (h) => {
    const { room } = await setup(h)
    const roomId = room.id
    await h.shutdown()
    h.gembase.change('1', { priority: '至急' })
    h.gembase.requests = [{ intakeId: '1', status: '実施中' }]
    await h.open()
    const again = (await h.rm.get(roomId))!
    assert.equal(again.getCard('s1')!.priority, '至急')
    assert.equal(again.getCard('s1')!.status, '実施中')
    assert.equal(h.gembase.updates.length, 0)
  })
})

test('作成が飛んでいる間にボードから外されたカードは、作ったあと board_url を空にする', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    const release = h.gembase.hold('create')
    const room = await h.newRoom()
    const a = new Client(room, user('試験者A', 'sid-a'))
    a.addCard('s1', VALID)
    a.send('s1')
    await tick()
    a.set('s1', { archived: true })
    release()
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 1)
    assert.deepEqual(h.gembase.updates[0]!.record, { board_url: { value: '' } })
    assert.deepEqual(h.gembase.updates[0]!.cred, { token: TOKEN })
  })
})

test('既存の受付(existing: true)に紐付いたカードも、読み戻しで gembase の値になる', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    h.gembase.add(clientKeyFor(SECRET, room.id, 's1'), { id: '77', revision: '5', receiptNo: 'R-0042' }, { project: { value: '既存の工事' } })
    const a = new Client(room, user('試験者A', 'sid-a'))
    a.addCard('s1', VALID)
    a.send('s1')
    await h.settle(room)
    assert.equal(room.getCard('s1')!.gembaseId, '77')
    assert.equal(room.getCard('s1')!.project, '試験工事') // 作った直後は、カードに入れた値のまま
    assert.equal(room.getCard('s1')!.syncState, '')
    await h.pull(room)
    assert.equal(room.getCard('s1')!.project, '既存の工事')
    assert.equal(room.getCard('s1')!.gembaseRevision, '5')
    assert.equal(h.gembase.updates.length, 0)
  })
})

test('再起動をまたいだ 更新待ち は、セッションが無いので送らず gembase の値に戻す。止めたあとは送らない', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    const roomId = room.id
    a.set('s1', { note: '再起動前の直し' })
    await h.shutdown() // 2 秒の待ちの途中で止める(部屋は 更新待ち のまま保存される)
    assert.equal(h.clock.pending, 0, '止めたあとにタイマー(待ち・定期)が残っている')
    await h.clock.advance(10_000)
    assert.equal(h.gembase.updates.length, 0)

    await h.open() // 起動時の一巡
    const again = (await h.rm.get(roomId))!
    assert.equal(h.gembase.updates.length, 0, '誰の直しか分からない変更を、ボード用トークンで送ってはいけない')
    assert.equal(again.getCard('s1')!.note, '')
    assert.equal(again.getCard('s1')!.syncState, '')
    assert.equal(again.getCard('s1')!.syncError, MSG_UNSENT)
  })
})

test('2 つの人の別々のカードの変更は、それぞれ自分の bearer で 1 回ずつ送る', async () => {
  await withHarness(async (h) => {
    const { room, a, b } = await setup(h)
    await linkedCard(h, b, 's2')
    a.set('s1', { note: 'A のカード' })
    b.set('s2', { note: 'B のカード' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 2)
    const bySid = new Map(h.gembase.updates.map((u) => [u.id, u]))
    assert.deepEqual(bySid.get('1')!.cred, { bearer: 'bearer-of-a' })
    assert.equal(bySid.get('1')!.record['note']!.value, 'A のカード')
    assert.deepEqual(bySid.get('2')!.cred, { bearer: 'bearer-of-b' }) // s2 は B が作った(= 最後に書いた)
    assert.equal(bySid.get('2')!.record['note']!.value, 'B のカード')
    assert.equal(room.getCard('s2')!.syncState, '')
  })
})

// ---- 仕分け済みの受付(F4)・完了・取消の時刻(F5) ---------------------------------------
const MSG_SORTED = '仕分け後は朝の画面で直してください'

test('仕分け済みの受付: 読み戻しが sorted_at をカードの sortedAt に写す。両方向の欄の直しは送らず gembase の値に戻し「仕分け後は朝の画面で直してください」', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h, { lot: 'L1' })
    h.gembase.change('1', { sorted_at: '2026-11-16T09:00:00+09:00' })
    await h.pull(room)
    assert.equal(room.getCard('s1')!.sortedAt, '2026-11-16T09:00:00+09:00')
    // 読み戻しの書込(sortedAt)は送信の契機にならない
    await h.clock.advance(10_000)
    assert.equal(h.gembase.updates.length, 0)

    // クライアントは守る欄の sortedAt を消せない(サーバーが戻す)
    a.set('s1', { sortedAt: '' })
    assert.equal(room.getCard('s1')!.sortedAt, '2026-11-16T09:00:00+09:00')

    a.set('s1', { lot: 'L-EDITED', note: '仕分け後に直した' })
    assert.equal(room.getCard('s1')!.syncState, '更新待ち')
    await h.clock.advance(2000)
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 0, '仕分け済みの受付に直しを送った')
    const card = room.getCard('s1')!
    assert.equal(card.lot, 'L1')
    assert.equal(card.note, '')
    assert.equal(card.syncState, '')
    assert.equal(card.syncError, MSG_SORTED)

    // ボードだけの欄(件名・担当・机の URL)は、仕分け後も直せる(送らない)
    a.set('s1', { title: '件名を直した', assignee: '担当A' })
    await h.clock.advance(5000)
    assert.equal(room.getCard('s1')!.title, '件名を直した')
    assert.equal(room.getCard('s1')!.assignee, '担当A')
    assert.equal(h.gembase.updates.length, 0)

    // 朝の画面の差戻しで sorted_at が空に戻れば、また直せる
    h.gembase.change('1', { sorted_at: '' })
    await h.pull(room)
    assert.equal(room.getCard('s1')!.sortedAt, '')
    a.set('s1', { lot: 'L2' })
    await h.clock.advance(2000)
    assert.equal(h.gembase.updates.length, 1)
    assert.equal(h.gembase.byId('1').record['items']!.value instanceof Array, true)
    assert.equal(room.getCard('s1')!.syncState, '')
  })
})

test('仕分け済みの受付: 読めないときは比べる元の値に戻す(直しは送らない)', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h, { lot: 'L1' })
    h.gembase.change('1', { sorted_at: '2026-11-16T09:00:00+09:00' })
    await h.pull(room)
    h.gembase.queryScript = () => new GembaseError('unavailable', 503, 'HTTP_503', 'down')
    a.set('s1', { lot: 'L-EDITED' })
    await h.clock.advance(2000)
    await h.settle(room)
    assert.equal(h.gembase.updates.length, 0)
    assert.equal(room.getCard('s1')!.lot, 'L1')
    assert.equal(room.getCard('s1')!.syncError, MSG_SORTED)
  })
})

test('closedAt: 読み戻しで 完了・取消 になった時刻を書き、読み直しても変えない。完了・取消 でなくなれば 0 に戻す', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    assert.equal(room.getCard('s1')!.closedAt, 0)
    h.gembase.requests = [{ intakeId: '1', status: '実施中' }]
    await h.pull(room)
    assert.equal(room.getCard('s1')!.closedAt, 0)

    h.gembase.requests = [{ intakeId: '1', status: '完了' }]
    await h.clock.advance(1000)
    const doneAt = h.clock.now()
    await h.pull(room)
    assert.equal(room.getCard('s1')!.status, '完了')
    assert.equal(room.getCard('s1')!.closedAt, doneAt)

    h.clock.t += 5 * 86400_000 // 時計だけ進める(定期の巡回を何万回も回さない)
    await h.pull(room)
    assert.equal(room.getCard('s1')!.closedAt, doneAt, '読み直しで数え始めが動いた')
    // クライアントは closedAt を書けない
    a.set('s1', { closedAt: 1 })
    assert.equal(room.getCard('s1')!.closedAt, doneAt)

    // 依頼が戻って 実施中 になったら 0
    h.gembase.requests = [{ intakeId: '1', status: '実施中' }]
    await h.pull(room)
    assert.equal(room.getCard('s1')!.closedAt, 0)
    // 受付の取消も 完了・取消 として数える
    h.gembase.byId('1').intakeState = '取消'
    await h.pull(room)
    assert.equal(room.getCard('s1')!.status, '取消')
    assert.equal(room.getCard('s1')!.closedAt, h.clock.now())
    // 読み戻しの書込は送信の契機にならない
    await h.clock.advance(10_000)
    assert.equal(h.gembase.updates.length, 0)
  })
})

test('自動アーカイブは closedAt から数える: 作ってから日が経っていても、完了したばかりのカードは外さない。closedAt が 0 のカードも外さない', async () => {
  await withHarness(async (h) => {
    const { room, a } = await setup(h)
    await linkedCard(h, a, 's2')
    // どちらのカードも、作った(updatedAt)のはずっと前
    const day = 86400_000
    h.gembase.requests = [
      { intakeId: '1', status: '完了' },
      { intakeId: '2', status: '完了' }
    ]
    h.clock.t += 30 * day // 時計だけ進める
    await h.pull(room)
    const closedAt = h.clock.now()
    assert.equal(room.getCard('s1')!.closedAt, closedAt)
    // 完了 の 1 時間後: 14 日の自動アーカイブでは外さない(updatedAt から数えると外れていた)
    assert.equal(room.autoArchive(14, closedAt + 3600_000), 0)
    assert.equal(room.getCard('s1')!.archived, false)
    // 完了 から 14 日を過ぎたら外す
    room.setServerFields('s2', { closedAt: 0 }) // 数え始めの分からないカード(古い保存データ)
    assert.equal(room.autoArchive(14, closedAt + 15 * day), 1)
    assert.equal(room.getCard('s1')!.archived, true)
    assert.equal(room.getCard('s2')!.archived, false)
  })
})
