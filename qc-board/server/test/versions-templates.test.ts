/**
 * 版(スナップショット)と雛形の保存(③-A136)。
 * 版: 壊れた版の 1 件で一覧が 500 にならない・世代の上限(50)を超えたら古い物を消す。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_VERSIONS, RoomManager, type Room } from '../src/rooms'

async function withRoom(fn: (room: Room, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-versions-'))
  const warns: string[] = []
  const restores = [
    mock.method(console, 'log', () => undefined),
    mock.method(console, 'error', () => undefined),
    mock.method(console, 'warn', (...a: unknown[]) => void warns.push(a.map(String).join(' ')))
  ]
  const rooms = new RoomManager(dir)
  try {
    await rooms.init()
    const [meta] = await rooms.list()
    const room = (await rooms.get(meta!.id))!
    ;(room as unknown as { warns: string[] }).warns = warns
    await fn(room, dir)
  } finally {
    await rooms.closeAll()
    restores.forEach((r) => r.mock.restore())
    await rm(dir, { recursive: true, force: true })
  }
}

const snapDirOf = (dir: string, room: Room): string => join(dir, `${room.id}.versions`)

test('版: 壊れた版の JSON が 1 つあっても一覧は返り(壊れた物は飛ばして警告)、ほかの版は見える', async () => {
  await withRoom(async (room, dir) => {
    const good = await room.saveVersion('良い版', 'x')
    await writeFile(join(snapDirOf(dir, room), 'v_broken1.json'), '{ not json')
    await writeFile(join(snapDirOf(dir, room), 'v_empty1.json'), '')
    await writeFile(join(snapDirOf(dir, room), 'v_shape1.json'), JSON.stringify({ hello: 1 }))
    const list = await room.listVersions()
    assert.deepEqual(list.map((v) => v.id), [good.id])
    const warns = (room as unknown as { warns: string[] }).warns
    assert.ok(warns.some((w) => w.includes('v_broken1.json')), warns.join('|'))
    assert.equal(warns.some((w) => w.includes('not json')), false, '壊れた中身は出さない')
  })
})

test(`版: ${MAX_VERSIONS} 世代を超えたら、古い物から消す(復元前の自動保存も同じ枠)。新しい物は残る`, async () => {
  await withRoom(async (room, dir) => {
    const ids: string[] = []
    for (let i = 0; i < MAX_VERSIONS + 5; i++) {
      ids.push((await room.saveVersion(`版${i}`, 'x')).id)
      // ts が同じミリ秒にならないよう、古い順を確かにする
      await new Promise((r) => setTimeout(r, 2))
    }
    const list = await room.listVersions()
    assert.equal(list.length, MAX_VERSIONS)
    assert.deepEqual(new Set(list.map((v) => v.id)), new Set(ids.slice(5)))
    for (const gone of ids.slice(0, 5)) {
      assert.equal(existsSync(join(snapDirOf(dir, room), `${gone}.json`)), false)
      assert.equal(existsSync(join(snapDirOf(dir, room), `${gone}.yjs`)), false)
    }
    assert.equal((await readdir(snapDirOf(dir, room))).length, MAX_VERSIONS * 2)
  })
})

test('版: 上限いっぱいのときの「復元前の自動保存」は、いま復元しようとしている版を消さない(一番古い版も復元できる)', async () => {
  await withRoom(async (room) => {
    const ids: string[] = []
    for (let i = 0; i < MAX_VERSIONS; i++) {
      ids.push((await room.saveVersion(`版${i}`, 'x')).id)
      await new Promise((r) => setTimeout(r, 2))
    }
    const oldest = ids[0]!
    await room.saveVersion('復元前の自動保存', 'x', oldest)
    assert.equal(await room.restoreVersion(oldest, 'x'), true, '復元しようとした版が消えた')
    const list = await room.listVersions()
    assert.equal(list.length, MAX_VERSIONS)
    assert.ok(list.some((v) => v.id === oldest))
    assert.equal(list.some((v) => v.id === ids[1]), false, '代わりに 2 番目に古い版が消える')
  })
})
