/**
 * 版(スナップショット)と雛形の保存(③-A136)。
 * 版: 壊れた版の 1 件で一覧が 500 にならない・世代の上限(50)を超えたら古い物を消す。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fsp, { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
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

const tick = (): Promise<unknown> => new Promise((r) => setTimeout(r, 2)) // ts が同じミリ秒にならないよう、古い順を確かにする

test(`版: ${MAX_VERSIONS} 世代を超えたら、古い「自動保存」から消す。名前を付けた版は上限では消さない。いま保存した版は残る`, async () => {
  await withRoom(async (room, dir) => {
    const named: string[] = []
    for (let i = 0; i < 30; i++) {
      named.push((await room.saveVersion(`節目${i}`, 'x')).id)
      await tick()
    }
    const autos: string[] = []
    for (let i = 0; i < 30; i++) {
      autos.push((await room.saveVersion('復元前の自動保存', 'x', { auto: true })).id)
      await tick()
    }
    const list = await room.listVersions()
    assert.equal(list.length, MAX_VERSIONS)
    const ids = new Set(list.map((v) => v.id))
    for (const id of named) assert.ok(ids.has(id), '名前を付けた版が消えた')
    assert.deepEqual(new Set(autos.filter((id) => ids.has(id))), new Set(autos.slice(10)), '古い自動保存から消える')
    for (const gone of autos.slice(0, 10)) {
      assert.equal(existsSync(join(snapDirOf(dir, room), `${gone}.json`)), false)
      assert.equal(existsSync(join(snapDirOf(dir, room), `${gone}.yjs`)), false)
    }
    assert.equal((await readdir(snapDirOf(dir, room))).length, MAX_VERSIONS * 2)
  })
})

test('版: 名前を付けた版だけで上限を超えても消さない(自動保存が無ければ増えるだけ)。旧形式(auto の印が無く、名前が「復元前の自動保存」)も自動保存として扱う', async () => {
  await withRoom(async (room, dir) => {
    const named: string[] = []
    for (let i = 0; i < MAX_VERSIONS + 3; i++) {
      named.push((await room.saveVersion(`節目${i}`, 'x')).id)
      await tick()
    }
    assert.equal((await room.listVersions()).length, MAX_VERSIONS + 3)
    // 旧形式の自動保存(印が無い)を 1 つ置く → 次の保存で、それが先に消える
    const legacy = await room.saveVersion('復元前の自動保存', 'x')
    await tick()
    await room.saveVersion('もう 1 つ', 'x')
    const ids = new Set((await room.listVersions()).map((v) => v.id))
    assert.equal(ids.has(legacy.id), false, '旧形式の自動保存が消えない')
    for (const id of named) assert.ok(ids.has(id))
    void dir
  })
})

test('版: 上限いっぱいのときの「復元前の自動保存」は、いま復元しようとしている自動保存を消さない(一番古い版も復元できる)', async () => {
  await withRoom(async (room) => {
    const ids: string[] = []
    for (let i = 0; i < MAX_VERSIONS; i++) {
      ids.push((await room.saveVersion(`版${i}`, 'x', { auto: true })).id)
      await new Promise((r) => setTimeout(r, 2))
    }
    const oldest = ids[0]!
    await room.saveVersion('復元前の自動保存', 'x', { keepId: oldest, auto: true })
    assert.equal(await room.restoreVersion(oldest, 'x'), true, '復元しようとした版が消えた')
    const list = await room.listVersions()
    assert.equal(list.length, MAX_VERSIONS)
    assert.ok(list.some((v) => v.id === oldest))
    assert.equal(list.some((v) => v.id === ids[1]), false, '代わりに 2 番目に古い版が消える')
  })
})

test('版: 30 日を過ぎた壊れた版の JSON は、次の保存で(保存データごと)消える。最近の物は残る', async () => {
  await withRoom(async (room, dir) => {
    const snap = snapDirOf(dir, room)
    await room.saveVersion('良い版', 'x')
    for (const id of ['v_old1', 'v_new1']) {
      await writeFile(join(snap, `${id}.json`), '{ broken')
      await writeFile(join(snap, `${id}.yjs`), 'x')
    }
    const old = new Date(Date.now() - 31 * 24 * 3600_000)
    await utimes(join(snap, 'v_old1.json'), old, old)
    await room.saveVersion('次', 'x')
    assert.equal(existsSync(join(snap, 'v_old1.json')), false)
    assert.equal(existsSync(join(snap, 'v_old1.yjs')), false)
    assert.equal(existsSync(join(snap, 'v_new1.json')), true, '最近の壊れた版は残す')
    assert.equal((await room.listVersions()).length, 2)
  })
})

test('版: 壊れた版の掃除で、調べている間に消えたファイル(stat が ENOENT)は飛ばして、あとのファイルの掃除を続ける', async () => {
  await withRoom(async (room, dir) => {
    const snap = snapDirOf(dir, room)
    await room.saveVersion('良い版', 'x')
    for (const id of ['v_aaa_vanish', 'v_bbb_old']) {
      await writeFile(join(snap, `${id}.json`), '{ broken')
      await writeFile(join(snap, `${id}.yjs`), 'x')
    }
    const old = new Date(Date.now() - 31 * 24 * 3600_000)
    await utimes(join(snap, 'v_bbb_old.json'), old, old)
    // v_aaa_vanish.json だけ、stat の時点で無くなっていた(別の掃除が先に消した)ことにする
    const realStat = fsp.stat
    const m = mock.method(fsp, 'stat', async (p: string, ...rest: never[]) => {
      if (String(p).endsWith('v_aaa_vanish.json')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return (realStat as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
    })
    syncBuiltinESMExports()
    try {
      await room.saveVersion('次', 'x')
    } finally {
      m.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(existsSync(join(snap, 'v_bbb_old.json')), false, '消えたファイルで掃除が止まった')
    assert.equal(existsSync(join(snap, 'v_bbb_old.yjs')), false)
  })
})

test('版: readFile が EBUSY を投げる版は消さない(30 日を過ぎた名前つきの良い版でも)。読めて壊れていた物・形の違う物だけ消す(R6-110)', async () => {
  const { transient } = await import('../src/atomic-write')
  await withRoom(async (room, dir) => {
    const snap = snapDirOf(dir, room)
    const named = await room.saveVersion('週次レビュー前', 'x')
    const old = new Date(Date.now() - 31 * 24 * 3600_000)
    await utimes(join(snap, `${named.id}.json`), old, old)
    await writeFile(join(snap, 'v_shape.json'), '{"name":"形が違う"}') // JSON だが id・ts が無い
    await writeFile(join(snap, 'v_shape.yjs'), 'x')
    await utimes(join(snap, 'v_shape.json'), old, old)
    const realRead = fsp.readFile
    const m = mock.method(fsp, 'readFile', async (p: string, ...rest: never[]) => {
      if (String(p).endsWith(`${named.id}.json`)) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      return (realRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
    })
    syncBuiltinESMExports()
    const saved = { ...transient }
    transient.delaysMs = [1, 1]
    try {
      await room.saveVersion('次', 'x')
    } finally {
      m.mock.restore()
      syncBuiltinESMExports()
      transient.delaysMs = saved.delaysMs
    }
    assert.equal(existsSync(join(snap, `${named.id}.json`)), true, '読めなかっただけの良い版を消した')
    assert.equal(existsSync(join(snap, `${named.id}.yjs`)), true, '良い版の保存データを消した')
    assert.equal(existsSync(join(snap, 'v_shape.json')), false, '形の違う古い版は消える')
    assert.equal(existsSync(join(snap, 'v_shape.yjs')), false)
  })
})
