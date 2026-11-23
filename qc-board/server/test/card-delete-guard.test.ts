/**
 * 受付に紐付いた依頼カード(gembaseId あり)の物理削除(③-A135)。
 * 画面の Delete はアーカイブにするだけだが、改造した・古い画面・Yjs の直接操作なら図形ごと消せる。
 * サーバーは消えたカードを archived: true で戻し、履歴の削除の行にはカードの中身を残す。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Client, VALID, cardJson, linkedCard, user, withHarness } from './sync-harness'

test('紐付いた依頼カードをクライアントが図形ごと消すと、サーバーが archived で戻す。番号・gembaseId・中身は変わらず、受付は増えない', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    const other = new Client(room, user('別の人', 'sid-2'))
    await linkedCard(h, c, 's1', { note: '残す備考' })
    const before = cardJson(room, 's1')
    assert.equal(before['archived'], false)

    c.doc.transact(() => c.shapes.delete('s1'))
    await h.settle(room)

    const after = cardJson(room, 's1')
    assert.equal(after['archived'], true, '戻したカードは archived')
    for (const k of Object.keys(before)) if (k !== 'archived' && k !== 'updatedAt') assert.deepEqual(after[k], before[k], `${k} が変わった`)
    assert.equal(room.getCard('s1')!.no, 'R-0001')
    assert.equal(room.getCard('s1')!.gembaseId, '1')
    assert.equal(h.gembase.calls.length, 1, '受付を作り直していない')
    assert.equal(h.gembase.stored.size, 1)
    // ほかの画面(と消した本人の画面)にも、戻ったカードが届く
    assert.equal(other.json('s1')['archived'], true)
    assert.equal(c.json('s1')['archived'], true)
  })
})

test('消えて戻ったカードの守る欄は、サーバーの値のまま(クライアントが書いた値で戻さない)', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1')
    const before = cardJson(room, 's1')
    // 守る欄を書き換えてから消す(1 つの更新にまとめる)
    c.doc.transact(() => {
      c.shapes.get('s1')!.set('no', 'XX-0001')
      c.shapes.get('s1')!.set('gembaseId', '999')
      c.shapes.delete('s1')
    })
    await h.settle(room)
    assert.equal(room.getCard('s1')!.no, before['no'])
    assert.equal(room.getCard('s1')!.gembaseId, before['gembaseId'])
    assert.equal(room.getCard('s1')!.archived, true)
  })
})

test('履歴の削除の行にカードの中身が残る。戻したのはサーバー(system)の作成として残る', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1', { note: '履歴に残す備考' })
    c.doc.transact(() => c.shapes.delete('s1'))
    await h.settle(room)
    const rows = await room.history('s1')
    const del = rows.find((e) => e.action === 'delete')
    assert.ok(del, '削除の行が無い')
    assert.equal(del.user, '試験者')
    assert.equal(del.fields['note'], '履歴に残す備考')
    assert.equal(del.fields['partNo'], VALID.partNo)
    assert.equal(del.fields['gembaseId'], '1')
    assert.equal(del.no, 'R-0001')
    const restored = rows.find((e) => e.action === 'create' && e.user === 'system')
    assert.ok(restored, 'サーバーの戻しの行が無い')
  })
})

test('紐付いていないカード・依頼カード以外の図形は、今までどおり消せる(戻さない)', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    c.addCard('s2', VALID) // 止めていて、まだ受付に紐付いていない
    c.addShape('n1', 'note')
    c.doc.transact(() => {
      c.shapes.delete('s2')
      c.shapes.delete('n1')
    })
    await h.settle(room)
    assert.equal(room.getCard('s2'), null)
    assert.equal(room.shapes.has('n1'), false)
  })
})

test('戻したカードを、あとで管理者の画面がボードに戻す(archived を false にする)ことはできる', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1')
    c.doc.transact(() => c.shapes.delete('s1'))
    await h.settle(room)
    assert.equal(room.getCard('s1')!.archived, true)
    c.set('s1', { archived: false })
    await h.settle(room)
    assert.equal(room.getCard('s1')!.archived, false)
    assert.equal(room.getCard('s1')!.gembaseId, '1')
    assert.equal(h.gembase.calls.length, 1)
  })
})
