/**
 * ボードの保存(rooms.ts)の試験(③-A08)。
 * 書込の途中で切れても元のファイルが残ること、壊れた .yjs を空の部屋として開かず・上書きもしないこと、
 * 良い控え(.yjs.bak)があればそこから開くこと、/api/health に出すための印を返すこと。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { atomicWrite } from '../src/atomic-write'
import { RoomManager, type Room } from '../src/rooms'
import { defaultsFor } from '../../shared/shapes'

const card = (id: string, title: string) => ({ ...(defaultsFor('request-card') as object), id, type: 'request-card', title }) as never

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-persist-'))
  const restores = (['log', 'error'] as const).map((k) => mock.method(console, k, () => undefined))
  try {
    return await fn(dir)
  } finally {
    restores.forEach((r) => r.mock.restore())
    await rm(dir, { recursive: true, force: true })
  }
}

/** 部屋を 1 つ作り、カードを 3 枚入れて保存し、閉じる。返り値は部屋の id と .yjs の場所 */
async function seed(dir: string): Promise<{ id: string; file: string }> {
  const rm1 = new RoomManager(dir)
  await rm1.init()
  const [meta] = await rm1.list()
  const room = (await rm1.get(meta!.id))!
  for (const n of ['a', 'b', 'c']) room.putShape(card(`s_${n}`, `試験${n}`), 'x')
  await rm1.closeAll()
  return { id: meta!.id, file: join(dir, `${meta!.id}.yjs`) }
}

test('壊れた(途中で切れた).yjs: 空の部屋として開かない・ファイルを上書きしない・壊れた物の写しを残す・health に出る', async () => {
  await withDir(async (dir) => {
    const { id, file } = await seed(dir)
    await rm(`${file}.bak`, { force: true }) // 良い控えが無い状況
    const full = (await readFile(file)).length
    await truncate(file, Math.floor(full * 0.7))
    const broken = await readFile(file)

    const rooms = new RoomManager(dir)
    assert.equal(await rooms.get(id), null, '壊れた部屋は開かない')
    await new Promise((r) => setTimeout(r, 1300)) // 保存の待ち(1 秒)を過ぎても
    await rooms.closeAll()

    assert.deepEqual(await readFile(file), broken, '壊れたファイルは書き換えない')
    assert.ok((await readdir(dir)).some((f) => f.startsWith(`${id}.yjs.corrupt-`)), '壊れた物の写しが .corrupt-<時刻> で残る')
    const h = rooms.health()
    assert.equal(h.ok, false)
    assert.equal(h.failed.length, 1)
    assert.equal(h.failed[0]!.id, id)
    assert.equal(await rooms.get(id), null, '2 回目も開かない(写しを増やさない)')
    assert.equal((await readdir(dir)).filter((f) => f.includes('.corrupt-')).length, 1)
  })
})

test('壊れた .yjs でも良い控え(.yjs.bak)があれば、控えから開く。壊れた物は写しに残り、health には「控えから戻した」と出る(ok は true)', async () => {
  await withDir(async (dir) => {
    const { id, file } = await seed(dir)
    // 起動のたびに、読めた .yjs を控えにする
    const first = new RoomManager(dir)
    assert.equal((await first.get(id))!.shapes.size, 3)
    await first.closeAll()
    assert.ok(existsSync(`${file}.bak`), '読めたあとに .yjs.bak ができる')
    await writeFile(file, new Uint8Array([1, 2, 3, 4, 5]))

    const rooms = new RoomManager(dir)
    const room = (await rooms.get(id)) as Room
    assert.ok(room)
    assert.equal(room.shapes.size, 3, '控えの中身で開く')
    assert.ok((await readdir(dir)).some((f) => f.startsWith(`${id}.yjs.corrupt-`)))
    const h = rooms.health()
    assert.equal(h.ok, true)
    assert.equal(h.failed.length, 0)
    assert.equal(h.recovered.length, 1)
    assert.equal(h.recovered[0]!.id, id)
    await rooms.closeAll()
  })
})

test('createRequest: 同じ submissionId の再送は、サーバーを再起動したあとでも同じカードを返す(③-A12)', async () => {
  await withDir(async (dir) => {
    const { id } = await seed(dir)
    const who = { name: '試験者', role: 'member' as const, sid: 'sid-1' }
    const input = { project: '試験工事', requester: '試験者' }
    const first = new RoomManager(dir)
    const c1 = (await first.createRequest(id, who, input, [], 'sub_restart_0123456789'))!
    await first.closeAll()

    const second = new RoomManager(dir)
    const c2 = (await second.createRequest(id, who, input, [], 'sub_restart_0123456789'))!
    assert.equal(c2.id, c1.id)
    const room = (await second.get(id))!
    assert.equal(room.listShapes().filter((s) => s.type === 'request-card').length, 4, 'seed の 3 枚 + 1 枚')
    await second.closeAll()
  })
})

test('health: 何も壊れていなければ ok で、失敗・復旧は空', async () => {
  await withDir(async (dir) => {
    const { id } = await seed(dir)
    const rooms = new RoomManager(dir)
    assert.ok(await rooms.get(id))
    assert.deepEqual(rooms.health(), { ok: true, failed: [], recovered: [] })
    await rooms.closeAll()
  })
})

test('atomicWrite: 書込の途中で失敗しても元のファイルは無傷で、一時ファイルも残らない', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'x.yjs')
    await writeFile(file, 'OLD-CONTENT')
    const realWrite = fsp.writeFile
    // 書込が途中で切れた状況: 一時ファイルに半分だけ書いて例外にする
    const m = mock.method(fsp, 'writeFile', async (p: string, data: string | Uint8Array) => {
      await realWrite(p, String(data).slice(0, 3))
      throw new Error('disk full')
    })
    syncBuiltinESMExports()
    try {
      await assert.rejects(atomicWrite(file, 'NEW-CONTENT-NEW'), /disk full/)
    } finally {
      m.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(await readFile(file, 'utf8'), 'OLD-CONTENT')
    assert.deepEqual(await readdir(dir), ['x.yjs'])
    await atomicWrite(file, 'NEW')
    assert.equal(await readFile(file, 'utf8'), 'NEW')
    assert.deepEqual(await readdir(dir), ['x.yjs'])
  })
})

test('部屋の保存・メタ・版は一時ファイル経由(途中の姿が正規の名前で見えない)', async () => {
  await withDir(async (dir) => {
    const rooms = new RoomManager(dir)
    await rooms.init()
    const [meta] = await rooms.list()
    const room = (await rooms.get(meta!.id))!
    room.putShape(card('s_a', 'a'), 'x')
    const names: string[] = []
    const realWrite = fsp.writeFile
    const m = mock.method(fsp, 'writeFile', async (p: string, data: string | Uint8Array) => {
      names.push(String(p))
      return realWrite(p, data)
    })
    syncBuiltinESMExports()
    try {
      await room.persist()
      await room.saveVersion('v', 'x')
      await rooms.create('もう 1 つ')
    } finally {
      m.mock.restore()
      syncBuiltinESMExports()
    }
    assert.ok(names.length >= 4, `書込が 4 回以上: ${names.length}`)
    assert.ok(names.every((n) => /\.tmp-/.test(n)), `正規の名前へ直接書いていない: ${names.join(', ')}`)
    await rooms.closeAll()
  })
})
