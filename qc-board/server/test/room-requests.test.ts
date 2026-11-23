/**
 * 依頼フォームからのカード作成(RoomManager.createRequest)の試験。
 * ③-A53 依頼日は日本時間の日付、③-A57 アーカイブのあとでも置き場所が重ならない。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RoomManager, type Room } from '../src/rooms'
import { CARD_H, CARD_W, type RequestCardShape, type Shape } from '../../shared/shapes'

const who = { name: '試験者', role: 'member' as const, sid: 'sid-1' }
const input = { project: '試験工事', requester: '試験者' }

async function withRoom(fn: (rooms: RoomManager, room: Room, id: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-reqs-'))
  const restores = (['log', 'error'] as const).map((k) => mock.method(console, k, () => undefined))
  const rooms = new RoomManager(dir)
  try {
    await rooms.init()
    const [meta] = await rooms.list()
    await fn(rooms, (await rooms.get(meta!.id))!, meta!.id)
  } finally {
    await rooms.closeAll()
    restores.forEach((r) => r.mock.restore())
    mock.timers.reset()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

test('依頼日: 日本時間の 0:00〜9:00 に出しても、日本時間の日付になる(UTC の前日にならない)(③-A53)', async () => {
  await withRoom(async (rooms, _room, id) => {
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-22T16:00:00Z') })
    const early = (await rooms.createRequest(id, who, input, []))!
    assert.equal(early.requestedAt, '2026-11-23')
    // 日本時間 8:59 / 9:00 / 23:59 と、前日の 23:59
    for (const [utc, jst] of [
      ['2026-11-22T15:59:59Z', '2026-11-23'],
      ['2026-11-22T14:59:59Z', '2026-11-22'],
      ['2026-11-23T14:59:59Z', '2026-11-23'],
      ['2026-12-31T15:00:00Z', '2027-01-01']
    ] as const) {
      mock.timers.setTime(Date.parse(utc))
      assert.equal((await rooms.createRequest(id, who, input, []))!.requestedAt, jst, utc)
    }
  })
})

const rectOf = (s: Shape): { x: number; y: number; w: number; h: number } => ({ x: s.x, y: s.y, w: 'w' in s ? s.w : CARD_W, h: 'h' in s ? s.h : CARD_H })
const overlaps = (a: Shape, b: Shape): boolean => {
  const p = rectOf(a)
  const q = rectOf(b)
  return p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h
}
const visible = (room: Room): Shape[] => room.listShapes().filter((s) => !(s.type === 'request-card' && (s as RequestCardShape).archived))
function assertNoOverlap(room: Room): void {
  const list = visible(room)
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) assert.equal(overlaps(list[i]!, list[j]!), false, `${list[i]!.id}(${list[i]!.type}) と ${list[j]!.id}(${list[j]!.type}) が重なっている`)
}

test('置き場所: 途中のカードをアーカイブしたあとの依頼は、残っているカードに重ならない(空いた升を使う)(③-A57)', async () => {
  await withRoom(async (rooms, room, id) => {
    const cards: RequestCardShape[] = []
    for (let i = 0; i < 3; i++) cards.push((await rooms.createRequest(id, who, input, []))!)
    room.putShape({ ...cards[0]!, archived: true }, 'x')
    const fourth = (await rooms.createRequest(id, who, input, []))!
    for (const c of [cards[1]!, cards[2]!]) assert.equal(overlaps(fourth, c), false, `4 件目が ${c.id} に重なった`)
    assert.deepEqual({ x: fourth.x, y: fourth.y }, { x: cards[0]!.x, y: cards[0]!.y }, '空いた最初の升に置く')
    // 続けて 6 件足しても(2 行目へ送られても)重ならない
    for (let i = 0; i < 6; i++) await rooms.createRequest(id, who, input, [])
    assertNoOverlap(room)
  })
})

test('置き場所: 管理者が動かしたカードの上にも置かない。添付画像も、先の依頼の画像に重ならない(③-A57)', async () => {
  await withRoom(async (rooms, room, id) => {
    const imgs = [
      { src: '/api/uploads/u_a', name: 'a.png', w: 400, h: 300 },
      { src: '/api/uploads/u_b', name: 'b.png', w: 800, h: 200 }
    ]
    const first = (await rooms.createRequest(id, who, input, imgs))!
    // 管理者が 3 枚目の升へカードを置いていた(件数から決める置き場だと、次の依頼がここに重なる)
    room.putShape({ ...first, id: 's_moved', x: 40 + 2 * (CARD_W + 30), y: 40, linkedShapeIds: [] } as RequestCardShape, 'admin')
    const second = (await rooms.createRequest(id, who, input, imgs))!
    assert.equal(overlaps(second, room.getCard('s_moved')!), false)
    await rooms.createRequest(id, who, input, imgs)
    await rooms.createRequest(id, who, input, imgs)
    const all = visible(room)
    assert.equal(all.filter((s) => s.type === 'image').length, 8)
    assertNoOverlap(room)
    // 画像は、自分のカードの linkedShapeIds に入っている
    assert.equal(second.linkedShapeIds.length, 2)
  })
})
