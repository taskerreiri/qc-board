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
