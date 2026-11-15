import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import type { RequestCardShape } from '../../shared/shapes'

// BoardEditor はブラウザの window.location を 1 回だけ読む。サーバーに繋がない形で動かすため、先に差し込む
;(globalThis as unknown as { window: unknown }).window = { location: { protocol: 'http:', host: '127.0.0.1:1' } }
const { BoardEditor } = await import('../../client/src/canvas/editor')

const editors: Array<InstanceType<typeof BoardEditor>> = []
function makeEditor(readonly = false) {
  // 接続先は誰も待っていないポート。すぐ切って、再接続の予約を残さない
  const e = new BoardEditor({ roomId: 'b_test', userName: 'tester', readonly, wsBase: 'ws://127.0.0.1:1/api/connect' })
  e.provider.disconnect()
  editors.push(e)
  return e
}
after(() => {
  for (const e of editors) e.destroy()
})

const getCard = (e: InstanceType<typeof BoardEditor>, id: string) => e.getShape<RequestCardShape>(id)!

test('deleteShapes: 依頼カードは status を書かず archived = true にして残す', () => {
  const e = makeEditor()
  const c = e.createShape<RequestCardShape>({ type: 'request-card', x: 10, y: 10, partNo: 'Z9-M0001' })
  e.deleteShapes([c.id])
  const after = getCard(e, c.id)
  assert.ok(after, 'カードは物理削除されない')
  assert.equal(after.archived, true)
  assert.equal(after.status, '受付', 'status(守る欄)は書かない')
  assert.equal(after.partNo, 'Z9-M0001')
})

test('deleteShapes: 守る欄は 1 つも書かない(archived のほかに変わるのは by と updatedAt だけ)', () => {
  const e = makeEditor()
  const c = e.createShape<RequestCardShape>({ type: 'request-card', x: 0, y: 0, partNo: 'Z9-M0002' })
  const before = { ...getCard(e, c.id) }
  e.deleteShapes([c.id])
  const after = getCard(e, c.id)
  const changed = (Object.keys(after) as Array<keyof RequestCardShape>).filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]))
  assert.ok(changed.every((k) => ['archived', 'by', 'updatedAt'].includes(k)), `変わった欄: ${changed.join(',')}`)
  assert.ok(changed.includes('archived'))
})

test('deleteShapes: 依頼カード以外は物理削除する', () => {
  const e = makeEditor()
  const n = e.createShape({ type: 'note', x: 0, y: 0, text: 'メモ' })
  const c = e.createShape<RequestCardShape>({ type: 'request-card', x: 0, y: 0 })
  e.deleteShapes([n.id, c.id])
  assert.equal(e.getShape(n.id), undefined)
  assert.equal(getCard(e, c.id).archived, true)
})

test('deleteShapes: ロック中のカードは動かさない', () => {
  const e = makeEditor()
  const c = e.createShape<RequestCardShape>({ type: 'request-card', x: 0, y: 0, locked: true })
  e.deleteShapes([c.id])
  assert.equal(getCard(e, c.id).archived, false)
})

test('deleteShapes: 閲覧のみの編集者は何も変えない', () => {
  const e = makeEditor(true)
  const c = e.createShape<RequestCardShape>({ type: 'request-card', x: 0, y: 0 })
  e.deleteShapes([c.id])
  assert.equal(getCard(e, c.id).archived, false)
})

test('deleteShapes: 消したカードは選択から外れる', () => {
  const e = makeEditor()
  const c = e.createShape<RequestCardShape>({ type: 'request-card', x: 0, y: 0 })
  e.select(c.id)
  assert.deepEqual(e.getSnapshot().selection, [c.id])
  e.deleteShapes([c.id])
  assert.deepEqual(e.getSnapshot().selection, [])
})
