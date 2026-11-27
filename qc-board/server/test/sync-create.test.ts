import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Y from 'yjs'
import { GembaseError, type Credential } from '../src/gembase/client'
import { boardUrl, clientKeyFor } from '../src/gembase/mapping'
import { RoomManager, type Room } from '../src/rooms'
import { PROTECTED_CARD_FIELDS, defaultsFor } from '../../shared/shapes'
import { MSG_SEND_HELD } from '../src/rooms'
import { MSG_WAITING, msgCreatorRefused } from '../src/gembase/sync-context'
import { MSG_REQUESTER_SYNC_ERROR, cardView } from '../src/routes/card-view'
import { Client, HELD_PROTECTED, PUBLIC_URL, ROOM_NAME, SECRET, TOKEN, VALID, cardJson, linkedCard, protectedOf, user, withHarness } from './sync-harness'

/** カードを置いて「gembase へ送る」を押す */
function sent(c: Client, id: string, over: Record<string, unknown>): void {
  c.addCard(id, over)
  assert.equal(c.send(id), true)
}

test('必須の欠けたカードは 下書き で送らない。満たしても「gembase へ送る」を押すまで送らず、押すと 1 回だけ送る', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    c.addCard('s1', { project: '試験工事' })
    await h.settle(room)
    const draft = room.getCard('s1')!
    assert.equal(draft.syncState, '下書き')
    assert.match(draft.syncError, /依頼者/)
    assert.match(draft.syncError, /品番/)
    assert.equal(h.gembase.calls.length, 0)
    assert.equal(draft.no, '')

    c.set('s1', { requester: VALID.requester, dueDate: VALID.dueDate, partNo: VALID.partNo, inspMethod: VALID.inspMethod })
    await h.settle(room)
    // ボードで作ったカードは、満たしても押すまで送らない(案内の文に変わる)。定期の巡回でも送らない
    assert.equal(h.gembase.calls.length, 0)
    assert.equal(room.getCard('s1')!.syncState, '下書き')
    assert.equal(room.getCard('s1')!.syncError, MSG_SEND_HELD)
    assert.equal(room.getCard('s1')!.sendHeld, true)
    await h.clock.advance(30_000 * 2)
    assert.equal(h.gembase.calls.length, 0)

    assert.equal(c.send('s1'), true)
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1)
    const card = room.getCard('s1')!
    assert.equal(card.sendHeld, false)
    assert.equal(card.syncState, '')
    assert.equal(card.syncError, '')
    assert.equal(card.no, 'R-0001')
    assert.deepEqual(h.errors, [])
  })
})

test('満たすカードは 1 回だけ create され、番号・id・版・状態が付く。サーバーの書込で再送されない', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    sent(c, 's1', { ...VALID, qty: '3', note: 'メモ' })
    await h.settle(room)

    assert.equal(h.gembase.calls.length, 1)
    const call = h.gembase.calls[0]!
    assert.equal(call.app, 'intake')
    assert.equal(call.clientKey, clientKeyFor(SECRET, room.id, 's1'))
    assert.equal(call.record['source']!.value, 'board')
    assert.equal(call.record['intake_state']!.value, '確定')
    assert.equal(call.record['board_url']!.value, boardUrl(PUBLIC_URL, room.id, 's1'))
    assert.equal(call.record['project']!.value, '試験工事')
    const card = cardJson(room, 's1')
    assert.equal(card['no'], 'R-0001')
    assert.equal(card['gembaseId'], '1')
    assert.equal(card['gembaseRevision'], '1')
    assert.equal(card['intakeState'], '確定')
    assert.equal(card['status'], '受付')
    assert.equal(card['syncState'], '')
    // 利用者の画面にも届く(サーバーの書込は全接続者へ同期される)
    assert.equal(c.json('s1')['no'], 'R-0001')

    // 番号などを書いたサーバーの書込そのものが次の送信の契機にならない(同じカードを二度作らない)
    await h.sync.kick(room.id)
    await h.sync.kick(room.id)
    await h.clock.advance(30_000 * 3)
    assert.equal(h.gembase.calls.length, 1)
    assert.equal(h.gembase.stored.size, 1)
  })
})

test('create が unavailable なら 送信待ち のまま。クライアントの更新では急がず、30 秒後の定期で同じ clientKey で送り直す', async () => {
  await withHarness(async (h) => {
    h.gembase.script = (n) => (n === 0 ? new GembaseError('unavailable', 503, 'HTTP_503', 'down') : 'ok')
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    sent(c, 's1', VALID)
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1)
    assert.equal(room.getCard('s1')!.syncState, '送信待ち')
    assert.equal(room.getCard('s1')!.no, '')

    // 図形を動かすたびに gembase を叩かない
    c.set('s1', { x: 99 })
    c.set('s1', { x: 120 })
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1)

    await h.clock.advance(29_000)
    assert.equal(h.gembase.calls.length, 1)
    await h.clock.advance(1_000)
    assert.equal(h.gembase.calls.length, 2)
    assert.equal(h.gembase.calls[1]!.clientKey, h.gembase.calls[0]!.clientKey)
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(room.getCard('s1')!.no, 'R-0001')
    assert.equal(h.gembase.stored.size, 1)
  })
})

test('送り直しは QC_GEMBASE_RETRY_SEC の間隔(30 秒ごと)で続き、gembase が戻れば送れる', async () => {
  await withHarness(async (h) => {
    h.gembase.script = (n) => (n < 3 ? new GembaseError('unavailable', 0, 'NETWORK_ERROR', 'down') : 'ok')
    const room = await h.newRoom()
    sent(new Client(room, user('試験者', 'sid-1')), 's1', VALID)
    await h.settle(room)
    await h.clock.advance(30_000)
    await h.clock.advance(30_000)
    assert.equal(h.gembase.calls.length, 3)
    assert.equal(room.getCard('s1')!.syncState, '送信待ち')
    await h.clock.advance(30_000)
    assert.equal(h.gembase.calls.length, 4)
    assert.equal(room.getCard('s1')!.no, 'R-0001')
    assert.equal(new Set(h.gembase.calls.map((x) => x.clientKey)).size, 1)
  })
})

test('existing: true が返っても、同じ受付の番号・id・版がカードに付く', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    h.gembase.add(clientKeyFor(SECRET, room.id, 's1'), { id: '77', revision: '5', receiptNo: 'R-0042' })
    sent(new Client(room, user('試験者', 'sid-1')), 's1', VALID)
    await h.settle(room)
    const card = cardJson(room, 's1')
    assert.equal(card['no'], 'R-0042')
    assert.equal(card['gembaseId'], '77')
    assert.equal(card['gembaseRevision'], '5')
    assert.equal(h.gembase.stored.size, 1)
  })
})

test('サーバーを作り直しても(応答が届かなかった受付の)送信待ちは起動時に同じ clientKey で送られ、二重にならない', async () => {
  await withHarness(async (h) => {
    h.gembase.script = () => 'lost' // 受付は gembase にできたが、応答はボードに届かない
    const room = await h.newRoom()
    const roomId = room.id
    sent(new Client(room, user('試験者', 'sid-1')), 's1', VALID)
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1)
    assert.equal(h.gembase.stored.size, 1)
    assert.equal(room.getCard('s1')!.syncState, '送信待ち')

    await h.shutdown() // 部屋を保存して落とす
    h.gembase.script = () => 'ok'
    await h.open() // 同じフォルダを開き直す。起動時の一巡で送り直す

    assert.equal(h.gembase.calls.length, 2)
    assert.equal(h.gembase.calls[1]!.clientKey, h.gembase.calls[0]!.clientKey)
    assert.equal(h.gembase.calls[0]!.clientKey, clientKeyFor(SECRET, roomId, 's1'))
    assert.equal(h.gembase.stored.size, 1)
    const again = (await h.rm.get(roomId))!
    assert.equal(again.getCard('s1')!.no, 'R-0001')
    assert.equal(again.getCard('s1')!.syncState, '')
  })
})

test('保存済みの QC- の番号のカードと archived のカードは送らない(落ちずに開ける)', async () => {
  await withHarness(async (h) => {
    // 古いボードを、保存済みの形でディスクに置いてから開く
    const meta = await h.rm.create(ROOM_NAME)
    const old = new Y.Doc()
    old.transact(() => {
      const shapes = old.getMap('shapes') as Y.Map<Y.Map<unknown>>
      const m = new Y.Map<unknown>()
      const { syncState: _s, gembaseId: _g, project: _p, ...legacy } = defaultsFor('request-card') as unknown as Record<string, unknown>
      for (const [k, v] of Object.entries({ ...legacy, ...{ requester: '試験者', dueDate: '2026-12-01', partNo: 'Z9-M0001' }, id: 'old1', x: 0, y: 0, z: 1, by: '', updatedAt: 1, no: 'QC-2026-0001', status: '検査中', kintoneRecordId: '12' })) m.set(k, v)
      shapes.set('old1', m)
    })
    await writeFile(join(h.dir, `${meta.id}.yjs`), Y.encodeStateAsUpdate(old))
    const room = (await h.rm.get(meta.id))!
    const c = new Client(room, user('試験者', 'sid-1'))

    c.addCard('arch', { ...VALID, archived: true })
    c.set('old1', { x: 50, project: '試験工事', inspMethod: '外観' }) // 新しい必須欄を埋めて送れる中身になっても、旧番号のカードは送らない
    sent(c, 's1', VALID)
    await h.settle(room)

    assert.equal(room.getCard('old1')!.syncState, '旧番号')
    assert.equal(room.getCard('old1')!.no, 'QC-2026-0001')
    assert.equal(room.getCard('old1')!.status, '実施中')
    assert.equal(room.getCard('arch')!.syncState, '下書き') // ボードで作ったカードとして止まる(archived なので押しても送れない)
    assert.equal(h.gembase.calls.length, 1)
    assert.equal(h.gembase.calls[0]!.clientKey, clientKeyFor(SECRET, room.id, 's1'))
    await h.clock.advance(30_000 * 2)
    assert.equal(h.gembase.calls.length, 1)
  })
})

test('クライアントが守る欄を書いても、最後のサーバーの値に戻る(1 欄ずつ・まとめて・欄の削除)', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1')
    const good = protectedOf(cardJson(room, 's1'))
    assert.equal(good['no'], 'R-0001')

    for (const field of PROTECTED_CARD_FIELDS) {
      c.set('s1', { [field]: 'X' })
      assert.deepEqual(protectedOf(cardJson(room, 's1')), good, `${field} が戻っていない(部屋)`)
      assert.deepEqual(protectedOf(c.json('s1')), good, `${field} が戻っていない(利用者の画面)`)
    }
    c.set('s1', { no: 'R-9999', status: '完了', gembaseId: '999', result: '合格', syncState: 'エラー', title: '直した' })
    assert.deepEqual(protectedOf(cardJson(room, 's1')), good)
    assert.equal(cardJson(room, 's1')['title'], '直した') // 守る欄でない欄の編集は残る(件名はボードだけの欄なので、送る変更にならず同期済みのまま)

    c.doc.transact(() => c.shapes.get('s1')!.delete('no'))
    assert.deepEqual(protectedOf(cardJson(room, 's1')), good)

    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1) // 戻しは再送の契機にならない
    assert.deepEqual(h.errors, [])
  })
})

test('守る欄への書込(サーバーが戻す値)は、その人の変更として履歴に載らない。守る欄でない欄の変更は載る', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1')
    c.set('s1', { status: '完了', no: 'R-9999', note: '載る変更' })
    await h.settle(room)

    // 「gembase へ送る」の書込(sendHeld)は押した人の名前で残るので除く
    const mine = (await room.history('s1')).filter((e) => e.user === '試験者' && e.action === 'update' && !('sendHeld' in e.fields))
    assert.equal(mine.length, 1)
    assert.deepEqual(Object.keys(mine[0]!.fields), ['note'])
    assert.equal(mine[0]!.no, 'R-0001')
    // サーバーの戻しは、サーバーの書込として別に残る(偽の値は載らない)
    const values = (await room.history('s1')).flatMap((e) => Object.values(e.fields))
    assert.ok(!values.includes('完了') && !values.includes('R-9999'))
  })
})

test('番号付きのカードを複製・貼り付けして増やすと、新しいカードの守る欄は空(status は 受付)で止まる。「gembase へ送る」を押すと自分の受付が作られる', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1')
    const original = cardJson(room, 's1')

    // 複製: 全部の欄(守る欄の値も)を写して別 id で現れる。偽の判定・状態も付けてみる
    c.addCard('s2', { ...original, id: 's2', status: '完了', result: '合格', resultNote: '所見', judgedBy: '誰か', judgedAt: '2026-01-01', syncState: 'エラー', syncError: 'x', intakeState: '取消' })
    assert.deepEqual(protectedOf(cardJson(room, 's2')), HELD_PROTECTED)
    assert.equal(cardJson(room, 's2')['status'], '受付')
    assert.equal(cardJson(room, 's1')['gembaseId'], '1') // 元のカードはそのまま
    assert.deepEqual(protectedOf(c.json('s2')), HELD_PROTECTED)

    // gembaseId が空のまま、番号・状態・判定だけ偽って現れても同じ(同じ gembaseId の整理に頼らず、現れたカードを初期化する)
    c.addCard('s3', { ...original, id: 's3', gembaseId: '', no: 'R-7777', status: '完了', result: '不合格', judgedBy: '誰か', intakeState: '確定', syncState: '' })
    assert.deepEqual(protectedOf(cardJson(room, 's3')), HELD_PROTECTED)

    // 複製は、押すまで gembase に受付を作らない(定期の巡回でも)
    await h.settle(room)
    await h.clock.advance(30_000 * 2)
    assert.equal(h.gembase.calls.length, 1)
    assert.equal(room.getCard('s2')!.syncState, '下書き')
    assert.equal(room.getCard('s2')!.syncError, MSG_SEND_HELD)

    c.send('s2')
    c.send('s3')
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 3)
    assert.equal(new Set(h.gembase.calls.map((x) => x.clientKey)).size, 3)
    assert.equal(room.getCard('s1')!.no, 'R-0001')
    assert.equal(room.getCard('s2')!.no, 'R-0002')
    assert.equal(room.getCard('s2')!.gembaseId, '2')
    assert.equal(room.getCard('s3')!.no, 'R-0003')
  })
})

test('ほかの図形から依頼カードに変えて守る欄を持ち込んでも、新しいカードとして空にする', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    c.addShape('n1', 'note')
    c.set('n1', { ...defaultsFor('request-card'), no: 'R-0001', gembaseId: '1', status: '完了', result: '合格', type: 'request-card' })
    assert.deepEqual(protectedOf(cardJson(room, 'n1')), HELD_PROTECTED)
  })
})

test('同じ gembaseId を 2 枚のカードが持ったら、後から現れた方を空にする', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1')
    c.addCard('s2', { project: '試験工事' }) // 下書きのまま
    await h.settle(room)
    // サーバー側のどこかの不具合で、同じ受付を 2 枚が指した状態になったとする
    room.setServerFields('s2', { gembaseId: '1', no: 'R-0001', syncState: '', syncError: '' })
    assert.equal(cardJson(room, 's2')['gembaseId'], '1')

    c.set('s2', { note: 'クライアントが触った' })
    assert.equal(cardJson(room, 's2')['gembaseId'], '')
    assert.deepEqual(protectedOf(cardJson(room, 's2')), HELD_PROTECTED) // 空にしたカードも、押すまで送らない
    assert.equal(cardJson(room, 's1')['gembaseId'], '1') // 先のカードは残る
    assert.equal(cardJson(room, 's1')['no'], 'R-0001')
  })
})

test('作った人のセッションが生きていればその人の bearer、無ければボード用トークンで作る', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    const room = await h.newRoom()
    const a = new Client(room, user('試験者A', 'sid-a'))
    const x = new Client(room, user('試験者X', 'sid-gone')) // セッションの無い人(サーバーを再起動した後など)
    sent(a, 'sa', VALID)
    sent(x, 'sx', VALID)
    await h.settle(room)
    const credOf = (shapeId: string): Credential => h.gembase.calls.find((c) => c.clientKey === clientKeyFor(SECRET, room.id, shapeId))!.cred
    assert.deepEqual(credOf('sa'), { bearer: 'bearer-of-a' })
    assert.deepEqual(credOf('sx'), { token: TOKEN })
  })
})

test('作った人 = 「gembase へ送る」を押した人(置いた人・満たした人と違っても、押した人の bearer)', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    h.sessions.set('sid-b', { bearer: 'bearer-of-b' })
    const room = await h.newRoom()
    const a = new Client(room, user('試験者A', 'sid-a'))
    const b = new Client(room, user('試験者B', 'sid-b'))
    a.addCard('s1', { project: '試験工事' })
    await h.settle(room)
    assert.equal(room.getCard('s1')!.syncState, '下書き')
    b.set('s1', { requester: VALID.requester, dueDate: VALID.dueDate, partNo: VALID.partNo, inspMethod: VALID.inspMethod })
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 0)
    a.send('s1') // 最後に書いたのは B だが、押したのは A
    await h.settle(room)
    assert.deepEqual(h.gembase.calls.map((c) => c.cred), [{ bearer: 'bearer-of-a' }])
  })
})

test('③-A54 の続き: 資格の生きている作った人を gembase が 401・403 で断ったら、ボード用トークンに切り替えず「確認が必要」で止める。巡回・直し・起動し直しでも送り直さない', async () => {
  for (const status of [401, 403]) {
    await withHarness(async (h) => {
      h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
      h.gembase.script = () => new GembaseError('rejected', status, 'DENIED', 'gembase-internal FIELD_X', ['gembase-internal items[0]'])
      const room = await h.newRoom()
      const roomId = room.id
      const c = new Client(room, user('試験者A', 'sid-a'))
      sent(c, 's1', VALID)
      await h.settle(room)
      assert.deepEqual(h.gembase.calls.map((x) => x.cred), [{ bearer: 'bearer-of-a' }], `${status}: ほかの資格で送った`)
      const card = room.getCard('s1')!
      assert.deepEqual([card.syncState, card.sendHeld, card.gembaseId, card.no], ['エラー', true, '', ''], String(status))
      assert.equal(card.syncError, msgCreatorRefused(status))
      assert.ok(card.syncError.startsWith('確認が必要') && card.syncError.includes(`HTTP ${status}`), card.syncError)
      for (const leak of ['gembase-internal', 'FIELD_X', 'bearer-of-a', TOKEN]) assert.equal(card.syncError.includes(leak), false, leak)
      assert.equal(cardView(card, 'requester').syncError, MSG_REQUESTER_SYNC_ERROR)
      assert.equal(cardView(card, 'admin').syncError, card.syncError)

      // 定期の巡回
      const history = (await room.history('s1')).length
      await h.clock.advance(30_000 * 3)
      assert.equal(h.gembase.calls.length, 1, '定期の巡回で送り直した')
      assert.equal((await room.history('s1')).length, history)
      // 画面の直し(送る欄を変える・必須の欄を消す)でも、送り直さず「確認が必要」のまま
      for (const patch of [{ x: 50 }, { partNo: 'Z9-M0002' }, { partNo: '' }, { partNo: 'Z9-M0003' }]) {
        c.set('s1', patch)
        await h.settle(room)
      }
      await h.clock.advance(30_000 * 2)
      assert.equal(h.gembase.calls.length, 1, '直しで送り直した')
      assert.deepEqual([room.getCard('s1')!.syncState, room.getCard('s1')!.syncError], ['エラー', msgCreatorRefused(status)])
      // 起動し直し(セッションは消える)。止まったままで、ボード用トークンでも送らない
      await h.shutdown()
      h.sessions.clear()
      await h.open()
      await h.clock.advance(30_000 * 2)
      assert.equal(h.gembase.calls.length, 1, '起動し直したら送った')
      const again = (await h.rm.get(roomId))!.getCard('s1')!
      assert.deepEqual([again.syncState, again.syncError, again.sendHeld], ['エラー', msgCreatorRefused(status), true])
      assert.deepEqual(h.errors, [])
    })
  }
})

test('③-A54 の続き: 「確認が必要」のカードは「gembase へ送る」を押すと、押した人の資格で 1 回だけ送り直す(同じ clientKey)。また断られたらまた止まる', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-r', { bearer: 'bearer-of-requester' })
    h.sessions.set('sid-b', { bearer: 'bearer-of-b' })
    let allow = false
    h.gembase.script = (_n, call) => (allow && 'bearer' in call.cred && call.cred.bearer === 'bearer-of-b' ? 'ok' : new GembaseError('rejected', 403, 'FORBIDDEN', 'forbidden'))
    const room = await h.newRoom()
    // 依頼フォームのカード(依頼者の資格で送る)
    const form = (await h.rm.createRequest(room.id, user('依頼者', 'sid-r'), VALID, []))!
    await h.settle(room)
    assert.deepEqual(h.gembase.calls.map((x) => x.cred), [{ bearer: 'bearer-of-requester' }])
    assert.deepEqual([room.getCard(form.id)!.syncState, room.getCard(form.id)!.sendHeld], ['エラー', true])

    const admin = new Client(room, user('試験者B', 'sid-b'))
    assert.equal(admin.send(form.id), true)
    await h.settle(room)
    await h.clock.advance(30_000 * 3)
    assert.deepEqual(h.gembase.calls.map((x) => x.cred), [{ bearer: 'bearer-of-requester' }, { bearer: 'bearer-of-b' }])
    assert.deepEqual([room.getCard(form.id)!.syncState, room.getCard(form.id)!.sendHeld], ['エラー', true])

    allow = true
    assert.equal(admin.send(form.id), true)
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 3)
    assert.deepEqual(h.gembase.calls[2]!.cred, { bearer: 'bearer-of-b' })
    assert.equal(new Set(h.gembase.calls.map((x) => x.clientKey)).size, 1)
    const card = room.getCard(form.id)!
    assert.deepEqual([card.no, card.syncState, card.syncError, card.sendHeld], ['R-0001', '', '', false])
  })
})

test('ボード用トークンが 401/403 なら エラー(ボード用トークンが使えません)。1 行だけログに出し(秘密なし)、30 秒の定期以外では送り直さない', async () => {
  await withHarness(async (h) => {
    h.gembase.script = (n) => (n < 2 ? new GembaseError('rejected', n === 0 ? 401 : 403, 'FORBIDDEN', 'forbidden') : 'ok')
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-none'))
    sent(c, 's1', VALID)
    await h.settle(room)
    assert.equal(room.getCard('s1')!.syncState, 'エラー')
    assert.equal(room.getCard('s1')!.syncError, 'ボード用トークンが使えません')
    assert.equal(h.gembase.calls.length, 1)

    // 画面の操作が続いても叩き続けない
    for (let i = 0; i < 5; i++) c.set('s1', { x: i })
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1)

    await h.clock.advance(30_000)
    assert.equal(h.gembase.calls.length, 2)
    assert.equal(room.getCard('s1')!.syncState, 'エラー')
    assert.equal(h.errors.length, 1, 'ログは 1 行だけ')
    assert.ok(!h.errors[0]!.includes(TOKEN), 'ログに秘密が出ている')

    await h.clock.advance(30_000)
    assert.equal(h.gembase.calls.length, 3)
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(room.getCard('s1')!.syncError, '')
    assert.equal(room.getCard('s1')!.no, 'R-0001')

    // エラー のままの再送は 送信待ち を書かない(状態が行き来して履歴が増えない)。送信待ち は「gembase へ送る」を押したときの 1 回だけ(押した人の名前で残る)
    const writes = (await room.history('s1')).filter((e) => e.user === 'system' && e.action === 'update').map((e) => e.fields['syncState']).filter((v) => v !== undefined)
    assert.deepEqual(writes.reverse(), ['下書き', 'エラー', ''])
    const pressed = (await room.history('s1')).filter((e) => e.user === '試験者' && e.fields['sendHeld'] === false).map((e) => e.fields['syncState'])
    assert.deepEqual(pressed, ['送信待ち'])
  })
})

test('invalid は エラー(errors を つないだ文)で止め、中身が直されたときだけ送り直す', async () => {
  await withHarness(async (h) => {
    h.gembase.script = (n) => (n === 0 ? new GembaseError('invalid', 400, 'INVALID_RECORD', 'bad', ['qty: not a number', { field: 'weld_no', message: 'required' }]) : 'ok')
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    sent(c, 's1', VALID)
    await h.settle(room)
    const card = room.getCard('s1')!
    assert.equal(card.syncState, 'エラー')
    assert.equal(card.syncError, 'qty: not a number、weld_no: required')
    assert.equal(h.gembase.calls.length, 1)

    await h.clock.advance(30_000 * 3)
    c.set('s1', { x: 400 }) // 送る中身を変えない更新
    c.set('s1', { title: '件名だけ変えた' }) // 件名はボードだけの欄(送らない)
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1)
    assert.equal(room.getCard('s1')!.syncState, 'エラー')

    c.set('s1', { partNo: 'Z9-M0002' }) // 送る中身が変わった
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 2)
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(room.getCard('s1')!.no, 'R-0001')
  })
})

test('③-A54: 作った人の資格が今は取れない(unavailable・例外)間は、ボード用トークンに切り替えず 送信待ち のまま理由を出して待ち、取れるようになった定期の巡回で本人の bearer で 1 回だけ作る', async () => {
  for (const fault of ['unavailable', 'throw'] as const) {
    await withHarness(async (h) => {
      h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
      h.credentialFaults.set('sid-a', fault)
      const room = await h.newRoom()
      const c = new Client(room, user('試験者A', 'sid-a'))
      sent(c, 's1', VALID)
      await h.settle(room)
      assert.equal(h.gembase.calls.length, 0, `${fault}: 資格が取れないのに作った`)
      assert.equal(room.getCard('s1')!.syncState, '送信待ち', fault)
      assert.equal(room.getCard('s1')!.syncError, MSG_WAITING, fault)
      assert.equal(room.getCard('s1')!.no, '')

      // 図形を動かしても急がない
      const asked = h.credentialCalls
      c.set('s1', { x: 99 })
      await h.settle(room)
      assert.equal(h.credentialCalls, asked)
      // 定期の巡回で待ちが続いても、カードは書き直さない(履歴を増やさない)
      const before = (await room.history('s1')).length
      await h.clock.advance(30_000)
      await h.clock.advance(30_000)
      assert.ok(h.credentialCalls > asked, '定期の巡回で聞き直していない')
      assert.equal((await room.history('s1')).length, before)
      assert.equal(h.gembase.calls.length, 0)
      assert.equal(room.getCard('s1')!.syncError, MSG_WAITING)

      h.credentialFaults.delete('sid-a')
      await h.clock.advance(30_000)
      await h.clock.advance(30_000 * 2)
      assert.deepEqual(h.gembase.calls.map((x) => x.cred), [{ bearer: 'bearer-of-a' }], fault)
      assert.equal(h.gembase.stored.size, 1)
      assert.equal(room.getCard('s1')!.no, 'R-0001')
      assert.equal(room.getCard('s1')!.syncState, '')
      assert.equal(room.getCard('s1')!.syncError, '')
      assert.deepEqual(h.errors, [])
    })
  }
})

test('③-A54: 待っている間にセッションが無くなったら(ログアウト・期限切れ)、次の定期の巡回でボード用トークンで作る', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    h.credentialFaults.set('sid-a', 'unavailable')
    const room = await h.newRoom()
    sent(new Client(room, user('試験者A', 'sid-a')), 's1', VALID)
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 0)

    h.credentialFaults.delete('sid-a')
    h.sessions.delete('sid-a')
    await h.clock.advance(30_000)
    assert.deepEqual(h.gembase.calls.map((x) => x.cred), [{ token: TOKEN }])
    assert.equal(room.getCard('s1')!.no, 'R-0001')
    assert.equal(room.getCard('s1')!.syncState, '')
    assert.equal(room.getCard('s1')!.syncError, '')
  })
})

test('③-A54: 応答が届かなかった作成のあとで資格を待っても、同じ clientKey で送り直して受付は 1 件(待ちの途中で起動し直せば、ボード用トークンで同じ clientKey)', async () => {
  for (const restart of [false, true]) {
    await withHarness(async (h) => {
      h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
      h.gembase.script = (n) => (n === 0 ? 'lost' : 'ok')
      const room = await h.newRoom()
      const roomId = room.id
      sent(new Client(room, user('試験者A', 'sid-a')), 's1', VALID)
      await h.settle(room)
      assert.equal(h.gembase.stored.size, 1)

      h.credentialFaults.set('sid-a', 'unavailable')
      await h.clock.advance(30_000)
      assert.equal(h.gembase.calls.length, 1)
      assert.equal(room.getCard('s1')!.syncState, '送信待ち')

      if (restart) {
        await h.shutdown()
        await h.open() // セッションの覚え(カードを書いた人)はメモリだけなので、ボード用トークンになる
      } else {
        h.credentialFaults.delete('sid-a')
        await h.clock.advance(30_000)
      }
      assert.equal(h.gembase.calls.length, 2, `restart=${restart}`)
      assert.deepEqual(h.gembase.calls[1]!.cred, restart ? { token: TOKEN } : { bearer: 'bearer-of-a' })
      assert.equal(h.gembase.calls[1]!.clientKey, h.gembase.calls[0]!.clientKey)
      assert.equal(h.gembase.stored.size, 1)
      const again = (await h.rm.get(roomId))!
      assert.equal(again.getCard('s1')!.no, 'R-0001')
      assert.equal(again.getCard('s1')!.syncState, '')
      assert.equal(again.getCard('s1')!.syncError, '')
    })
  }
})

test('作った人の bearer の 404 などは切り替えず エラー(gembase が変更を断りました)で、直すまで送らない', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    h.gembase.script = () => new GembaseError('rejected', 404, 'NOT_FOUND', 'no app')
    const room = await h.newRoom()
    const c = new Client(room, user('試験者A', 'sid-a'))
    sent(c, 's1', VALID)
    await h.settle(room)
    assert.equal(room.getCard('s1')!.syncState, 'エラー')
    assert.equal(room.getCard('s1')!.syncError, 'gembase が変更を断りました: no app')
    assert.deepEqual(h.gembase.calls.map((x) => x.cred), [{ bearer: 'bearer-of-a' }])
    await h.clock.advance(30_000 * 2)
    assert.equal(h.gembase.calls.length, 1)
  })
})

test('作成が飛んでいる間に何度 kick されても、同じカードの create は 1 回', async () => {
  await withHarness(async (h) => {
    let release!: () => void
    h.gembase.gate = new Promise<void>((resolve) => (release = resolve))
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    sent(c, 's1', VALID)
    await new Promise((r) => setImmediate(r))
    assert.equal(h.gembase.calls.length, 1) // create が飛んでいる
    void h.sync.kick(room.id)
    void h.sync.kick(room.id)
    c.set('s1', { note: '途中で直した' })
    const tick = h.clock.advance(30_000) // 定期の巡回も来る(飛んでいる巡回に合流するので、gembase の返りを待つ)
    await new Promise((r) => setImmediate(r))
    assert.equal(h.gembase.calls.length, 1)

    release()
    await tick
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1)
    assert.equal(room.getCard('s1')!.no, 'R-0001')
  })
})

test('Room.onClientUpdate: クライアント起点の依頼カードの更新だけ。守る欄の戻し・サーバーの書込・load では呼ばない。呼ばれるときは戻し済み', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qc-sync-create-'))
  const log = mock.method(console, 'log', () => undefined)
  const rooms = new RoomManager(dir)
  try {
    const seen: Array<{ roomId: string; ids: string[]; sid: string; no: string }> = []
    let room!: Room
    rooms.onClientUpdate = (roomId, ids, who) => seen.push({ roomId, ids, sid: who.sid, no: room.getCard(ids[0]!)?.no ?? '(無い)' })
    const meta = await rooms.create(ROOM_NAME)
    room = (await rooms.get(meta.id))!
    const c = new Client(room, user('試験者', 'sid-1'))

    c.addShape('n1', 'note') // 依頼カードでない図形
    assert.equal(seen.length, 0)
    c.addCard('s1', { no: 'R-9999' }) // 偽の番号つきで現れる
    assert.deepEqual(seen, [{ roomId: meta.id, ids: ['s1'], sid: 'sid-1', no: '' }])

    room.setServerFields('s1', { no: 'R-0001', gembaseId: '1' }) // サーバー起点
    room.putShape({ ...(defaultsFor('request-card') as object), id: 's9', type: 'request-card' } as never, 'x')
    const other = new Y.Doc()
    other.getMap('shapes').set('zz', new Y.Map())
    Y.applyUpdate(room.doc, Y.encodeStateAsUpdate(other), 'load')
    assert.equal(seen.length, 1)

    c.set('s1', { no: 'X' }) // 守る欄だけの書込も「クライアントの更新」。戻したあとの値で呼ばれる
    assert.equal(seen.length, 2)
    assert.equal(seen[1]!.no, 'R-0001')
    assert.equal(cardJson(room, 's1')['no'], 'R-0001')
  } finally {
    await rooms.closeAll()
    log.mock.restore()
    await rm(dir, { recursive: true, force: true })
  }
})

test('版の復元(サーバー起点)で戻った依頼カードは、消えていても番号・gembaseId を持ったまま戻る。復元後もクライアントの書込は戻る', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1')
    const v = await room.saveVersion('保存', 'tester')
    // 保存のあとでカードが消えた(クライアントの削除はサーバーが archived で戻す(③-A135)ので、サーバー起点で消す)
    room.doc.transact(() => room.shapes.delete('s1'), { server: true, user: 'tester' })
    assert.equal(room.getCard('s1'), null)

    assert.equal(await room.restoreVersion(v.id, 'tester'), true)
    const card = cardJson(room, 's1')
    assert.equal(card['no'], 'R-0001')
    assert.equal(card['gembaseId'], '1')
    assert.equal(card['gembaseRevision'], '1')
    assert.equal(card['intakeState'], '確定')

    const after = new Client(room, user('試験者', 'sid-1')) // 復元後に繋ぎ直した画面
    after.set('s1', { no: 'X', gembaseId: '' })
    assert.equal(cardJson(room, 's1')['no'], 'R-0001')
    assert.equal(cardJson(room, 's1')['gembaseId'], '1')
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1)
  })
})

test('起動時にディスクから読んだ番号付きのカードは信じ、影の索引に入る(クライアントの書込は戻る)', async () => {
  await withHarness(async (h) => {
    const meta = await h.rm.create(ROOM_NAME)
    const saved = new Y.Doc()
    saved.transact(() => {
      const m = new Y.Map<unknown>()
      for (const [k, v] of Object.entries({ ...defaultsFor('request-card'), ...VALID, id: 'k1', x: 0, y: 0, z: 1, by: '', updatedAt: 1, no: 'R-0009', gembaseId: '9', gembaseRevision: '3', intakeState: '確定', status: '準備中' })) m.set(k, v)
      ;(saved.getMap('shapes') as Y.Map<Y.Map<unknown>>).set('k1', m)
    })
    await writeFile(join(h.dir, `${meta.id}.yjs`), Y.encodeStateAsUpdate(saved))
    const room = (await h.rm.get(meta.id))!
    assert.equal(room.getCard('k1')!.no, 'R-0009') // 読み込みで空にされない
    const c = new Client(room, user('試験者', 'sid-1'))
    c.set('k1', { no: 'X', status: '完了', gembaseId: '', syncState: 'エラー' })
    assert.equal(cardJson(room, 'k1')['no'], 'R-0009')
    assert.equal(cardJson(room, 'k1')['status'], '準備中')
    assert.equal(cardJson(room, 'k1')['gembaseId'], '9')
    assert.equal(cardJson(room, 'k1')['syncState'], '')
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 0)
  })
})

test('依頼フォーム(サーバーが作るカード)も作った人のセッションで送られ、番号はあとから付く', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    const room = await h.newRoom()
    const card = await h.rm.createRequest(room.id, user('試験者A', 'sid-a'), { ...VALID, status: '完了', no: 'R-9999' }, [])
    assert.equal(card!.no, '') // 送信が終わるまで番号は無い
    assert.equal(card!.status, '受付')
    await h.settle(room)
    assert.deepEqual(h.gembase.calls.map((x) => x.cred), [{ bearer: 'bearer-of-a' }])
    assert.equal(room.getCard(card!.id)!.no, 'R-0001')
  })
})

test('RoomManager.get: 読み込み中の同じ部屋を同時に開いても Room は 1 つ', async () => {
  await withHarness(async (h) => {
    const meta = await h.rm.create(ROOM_NAME)
    const [a, b, c] = await Promise.all([h.rm.get(meta.id), h.rm.get(meta.id), h.rm.get(meta.id)])
    assert.ok(a)
    assert.equal(a, b)
    assert.equal(a, c)
  })
})

test('受付に紐付いていたカードを消して(サーバーが archived で戻す)取り消しで同じ id のまま戻しても、受付は 1 件のまま紐付いている。紐付いていなかったカードは止まる', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1')
    const before = cardJson(room, 's1')
    c.doc.transact(() => c.shapes.delete('s1')) // 図形ごと消した(作成の取り消しなど): サーバーが archived で戻す(③-A135)
    assert.equal(room.getCard('s1')!.archived, true)
    c.addCard('s1', before) // やり直しで同じ id のまま戻る
    assert.equal(room.getCard('s1')!.sendHeld, false)
    await h.settle(room)
    assert.equal(h.gembase.calls.length, 1, '受付を作り直していない')
    assert.equal(room.getCard('s1')!.gembaseId, '1')
    assert.equal(room.getCard('s1')!.no, 'R-0001')
    assert.equal(h.gembase.stored.size, 1)

    // 紐付く前に消した(止めていた)カードは、戻しても止まったまま
    c.addCard('s2', VALID)
    const held = cardJson(room, 's2')
    c.doc.transact(() => c.shapes.delete('s2'))
    c.addCard('s2', held)
    await h.settle(room)
    assert.equal(room.getCard('s2')!.sendHeld, true)
    assert.equal(h.gembase.calls.length, 1)
  })
})

test('止めていないカード・受付に紐付いたカードは releaseHold できない(「gembase へ送る」で止めの外れたカードは無い)', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1')
    assert.equal(c.send('s1'), false)
    const form = await h.rm.createRequest(room.id, user('試験者', 'sid-1'), VALID, [])
    assert.equal(form!.sendHeld, false) // 依頼フォームのカードは止めない
    assert.equal(c.send(form!.id), false)
  })
})
