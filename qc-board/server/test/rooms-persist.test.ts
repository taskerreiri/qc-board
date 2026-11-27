/**
 * ボードの保存(rooms.ts)の試験(③-A08)。
 * 書込の途中で切れても元のファイルが残ること、壊れた .yjs を空の部屋として開かず・上書きもしないこと、
 * 良い控え(.yjs.bak)があればそこから開くこと、/api/health に出すための印を返すこと。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import fs, { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { atomicCopy, atomicWrite, sweepTemp, transient } from '../src/atomic-write'
import { RoomManager, type Room } from '../src/rooms'
import * as Y from 'yjs'
import { defaultsFor } from '../../shared/shapes'

const card = (id: string, title: string) => ({ ...(defaultsFor('request-card') as object), id, type: 'request-card', title }) as never

/** この試験で作った RoomManager。試験が途中で失敗しても withDir が閉じる(③-A183) */
const managers = new Set<RoomManager>()
function manager(dir: string): RoomManager {
  const m = new RoomManager(dir)
  managers.add(m)
  return m
}

/**
 * 一時フォルダで fn を走らせ、最後に片付ける。片付けの前に、作った RoomManager を全部 closeAll する(③-A183):
 * 試験が closeAll の前で失敗すると、部屋の保存が後から一時フォルダ(消している最中)や次の試験の差し替えた fs に書き、
 * 部屋の awareness の setInterval が残ってプロセスが終わらなくなるため。closeAll は走っている保存を待つ。2 回目の closeAll は何もしない
 */
async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-persist-'))
  const restores = (['log', 'error'] as const).map((k) => mock.method(console, k, () => undefined))
  try {
    return await fn(dir)
  } finally {
    await Promise.all([...managers].map((m) => m.closeAll()))
    managers.clear()
    restores.forEach((r) => r.mock.restore())
    await rm(dir, { recursive: true, force: true })
  }
}

/** 部屋を 1 つ作り、カードを 3 枚入れて保存し、閉じる。返り値は部屋の id と .yjs の場所 */
async function seed(dir: string): Promise<{ id: string; file: string }> {
  const rm1 = manager(dir)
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

    const rooms = manager(dir)
    assert.equal(await rooms.get(id), null, '壊れた部屋は開かない')
    await new Promise((r) => setTimeout(r, 1300)) // 保存の待ち(1 秒)を過ぎても
    await rooms.closeAll()

    assert.deepEqual(await readFile(file), broken, '壊れたファイルは書き換えない')
    assert.ok((await readdir(dir)).some((f) => f.startsWith(`${id}.yjs.corrupt-`)), '壊れた物の写しが .corrupt-<時刻> で残る')
    const h = rooms.health()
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
    const first = manager(dir)
    assert.equal((await first.get(id))!.shapes.size, 3)
    await first.closeAll()
    assert.ok(existsSync(`${file}.bak`), '読めたあとに .yjs.bak ができる')
    await writeFile(file, new Uint8Array([1, 2, 3, 4, 5]))

    const rooms = manager(dir)
    const room = (await rooms.get(id)) as Room
    assert.ok(room)
    assert.equal(room.shapes.size, 3, '控えの中身で開く')
    assert.ok((await readdir(dir)).some((f) => f.startsWith(`${id}.yjs.corrupt-`)))
    const h = rooms.health()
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
    const first = manager(dir)
    const c1 = (await first.createRequest(id, who, input, [], 'sub_restart_0123456789'))!
    await first.closeAll()

    const second = manager(dir)
    const c2 = (await second.createRequest(id, who, input, [], 'sub_restart_0123456789'))!
    assert.equal(c2.id, c1.id)
    const room = (await second.get(id))!
    assert.equal(room.listShapes().filter((s) => s.type === 'request-card').length, 4, 'seed の 3 枚 + 1 枚')
    await second.closeAll()
  })
})

test('health: 何も壊れていなければ、失敗・復旧・保存の失敗は空', async () => {
  await withDir(async (dir) => {
    const { id } = await seed(dir)
    const rooms = manager(dir)
    assert.ok(await rooms.get(id))
    assert.deepEqual(rooms.health(), { failed: [], recovered: [], persistFailures: 0, persistFailing: false })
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
    const rooms = manager(dir)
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

// ---- 追加の守り(③-A08 follow-up) ---------------------------------------------------------
const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code })

/** fsp の関数を差し替える(builtin の名前付き import にも届くよう、差し替えのたびに syncBuiltinESMExports する) */
function patchFs<K extends 'readFile' | 'rename' | 'writeFile'>(name: K, impl: (...a: never[]) => unknown): () => void {
  const m = mock.method(fsp, name, impl as never)
  syncBuiltinESMExports()
  return () => {
    m.mock.restore()
    syncBuiltinESMExports()
  }
}

test('一時の読込失敗(EBUSY): 短い待ちで再試行して開く。壊れた物の写しは作らず、health にも出ない', async () => {
  await withDir(async (dir) => {
    const { id, file } = await seed(dir)
    const realRead = fsp.readFile
    let fails = 2
    transient.delaysMs = [1, 1, 1, 1]
    const undo = patchFs('readFile', (async (p: unknown, ...rest: unknown[]) => {
      if (String(p) === file && fails-- > 0) throw errno('EBUSY')
      return (realRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
    }) as never)
    const rooms = manager(dir)
    try {
      const room = await rooms.get(id)
      assert.equal(room?.shapes.size, 3)
    } finally {
      undo()
      transient.delaysMs = [20, 50, 100, 200, 400]
    }
    assert.deepEqual((await readdir(dir)).filter((f) => f.includes('.corrupt-')), [])
    assert.deepEqual(rooms.health().failed, [])
    await rooms.closeAll()
  })
})

test('読み続けられない(EBUSY が続く)のは壊れではない: 開かない・写しも控えからの復旧もしない・良い .yjs は無傷。あとで読めれば開く', async () => {
  await withDir(async (dir) => {
    const { id, file } = await seed(dir)
    // 控え(.bak)を古い版にしておく: 3 枚の .yjs を控えにしてから、.yjs には 4 枚目を足す
    const m1 = manager(dir)
    const r1 = (await m1.get(id))!
    r1.putShape(card('s_d', '試験d'), 'x')
    await m1.closeAll()
    const good = await readFile(file)

    const realRead = fsp.readFile
    transient.delaysMs = [1, 1]
    let broken = true
    const undo = patchFs('readFile', (async (p: unknown, ...rest: unknown[]) => {
      if (broken && String(p) === file) throw errno('EBUSY')
      return (realRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
    }) as never)
    const rooms = manager(dir)
    rooms.retryAfterMs = 0
    try {
      assert.equal(await rooms.get(id), null, '開かない')
      assert.equal(rooms.health().failed.length, 1)
      assert.match(rooms.health().failed[0]!.reason, /EBUSY/)
      assert.deepEqual((await readdir(dir)).filter((f) => f.includes('.corrupt-')), [], '壊れた物の写しは作らない')
      await new Promise((r) => setTimeout(r, 1300))
      assert.deepEqual(await (realRead as (p: string) => Promise<Buffer>)(file), good, '良い .yjs は書き換えない(古い控えで置き換えない)')
      broken = false
      const room = await rooms.get(id)
      assert.equal(room?.shapes.size, 4, '読めるようになったら、控えではなく .yjs の中身(4 枚)で開く')
      assert.deepEqual(rooms.health().failed, [])
    } finally {
      undo()
      transient.delaysMs = [20, 50, 100, 200, 400]
    }
    await rooms.closeAll()
  })
})

test('atomicWrite: rename の一時の失敗(EPERM)は再試行して置き換える。使い切れば失敗し、元のファイルは無傷で一時ファイルも残らない', async () => {
  await withDir(async (dir) => {
    const file = join(dir, 'x.yjs')
    await writeFile(file, 'OLD')
    const realRename = fsp.rename
    let fails = 2
    transient.delaysMs = [1, 1, 1]
    let undo = patchFs('rename', (async (a: string, b: string) => {
      if (fails-- > 0) throw errno('EPERM')
      return realRename(a, b)
    }) as never)
    try {
      await atomicWrite(file, 'NEW')
      assert.equal(await readFile(file, 'utf8'), 'NEW')
      undo()
      undo = patchFs('rename', (async () => {
        throw errno('EPERM')
      }) as never)
      await assert.rejects(atomicWrite(file, 'NEWER'), /EPERM/)
    } finally {
      undo()
      transient.delaysMs = [20, 50, 100, 200, 400]
    }
    assert.equal(await readFile(file, 'utf8'), 'NEW')
    assert.deepEqual(await readdir(dir), ['x.yjs'])
  })
})

test('保存の失敗を数える: 失敗するたびに persistFailures が増え、次の保存が成功すると persistFailing は戻る(回数は残る)', async () => {
  await withDir(async (dir) => {
    const rooms = manager(dir)
    await rooms.init()
    const [meta] = await rooms.list()
    const room = (await rooms.get(meta!.id))!
    room.putShape(card('s_a', 'a'), 'x')
    const realRename = fsp.rename
    transient.delaysMs = [1]
    let failing = true
    const undo = patchFs('rename', (async (a: string, b: string) => {
      if (failing) throw errno('EPERM')
      return realRename(a, b)
    }) as never)
    try {
      await room.persist()
      await room.persist()
      assert.equal(rooms.health().persistFailures, 2)
      assert.equal(rooms.health().persistFailing, true)
      failing = false
      await room.persist()
      assert.equal(rooms.health().persistFailures, 2)
      assert.equal(rooms.health().persistFailing, false)
    } finally {
      undo()
      transient.delaysMs = [20, 50, 100, 200, 400]
    }
    await rooms.closeAll()
  })
})

test('sweepTemp・RoomManager.init: 取り残された .tmp-* を消す(部屋のフォルダと *.versions の直下だけ)。正規のファイルは残す', async () => {
  await withDir(async (dir) => {
    const { id } = await seed(dir)
    const { mkdir } = await import('node:fs/promises')
    const vdir = join(dir, `${id}.versions`)
    await mkdir(vdir, { recursive: true })
    await writeFile(join(vdir, 'v_x.json'), '{}')
    const leftovers = [join(dir, `${id}.yjs.tmp-123-1`), join(dir, `${id}.meta.json.tmp-9-22`), join(vdir, 'v_x.yjs.tmp-5-3')]
    for (const f of leftovers) await writeFile(f, 'half')
    await writeFile(join(dir, 'keep.tmp-notes'), 'x') // 形が違う物は消さない
    assert.equal(await sweepTemp(join(dir, 'nothing-here')), 0)
    const rooms = manager(dir)
    await rooms.init()
    for (const f of leftovers) assert.equal(existsSync(f), false, f)
    assert.ok(existsSync(join(dir, `${id}.yjs`)))
    assert.ok(existsSync(join(dir, `${id}.meta.json`)))
    assert.ok(existsSync(join(vdir, 'v_x.json')))
    assert.ok(existsSync(join(dir, 'keep.tmp-notes')))
    await rooms.closeAll()
  })
})

test('同じ壊れたファイルの写しは 1 つだけ(再起動のたびに増やさない)。内容が変われば別の写し', async () => {
  await withDir(async (dir) => {
    const { id, file } = await seed(dir)
    await rm(`${file}.bak`, { force: true })
    await truncate(file, 20)
    for (let i = 0; i < 3; i++) {
      const rooms = manager(dir)
      assert.equal(await rooms.get(id), null)
      await rooms.closeAll()
    }
    assert.equal((await readdir(dir)).filter((f) => f.includes('.corrupt-')).length, 1)
    await writeFile(file, new Uint8Array([9, 9, 9, 9]))
    const rooms = manager(dir)
    assert.equal(await rooms.get(id), null)
    await rooms.closeAll()
    assert.equal((await readdir(dir)).filter((f) => f.includes('.corrupt-')).length, 2)
  })
})

// ---- 再レビューの指摘(③-A08 follow-up 2) ----------------------------------------------------
test('existsSync が false を返す(stat が EPERM など)でも、空の部屋として開かない: 存在確認に頼らず読む', async () => {
  await withDir(async (dir) => {
    const { id } = await seed(dir)
    const m = mock.method(fs, 'existsSync', () => false)
    syncBuiltinESMExports()
    const rooms = manager(dir)
    try {
      const room = await rooms.get(id)
      assert.equal(room?.shapes.size, 3, '良い .yjs の中身で開く(空ではない)')
    } finally {
      m.mock.restore()
      syncBuiltinESMExports()
    }
    await rooms.closeAll()
  })
})

test('ファイルが本当に無い(ENOENT)ときだけ「まだ無い」: 空の部屋として開く。EPERM が続くときは開かない', async () => {
  await withDir(async (dir) => {
    const rooms = manager(dir)
    await rooms.init()
    const [meta] = await rooms.list()
    assert.equal((await rooms.get(meta!.id))?.shapes.size, 0, '保存前の新しい部屋')
    await rooms.closeAll()

    const { id, file } = await seed(dir)
    const realRead = fsp.readFile
    transient.delaysMs = [1]
    const undo = patchFs('readFile', (async (p: unknown, ...rest: unknown[]) => {
      if (String(p) === file) throw errno('EPERM')
      return (realRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
    }) as never)
    const again = manager(dir)
    try {
      assert.equal(await again.get(id), null)
      assert.match(again.health().failed[0]!.reason, /EPERM/)
    } finally {
      undo()
      transient.delaysMs = [20, 50, 100, 200, 400]
    }
    await again.closeAll()
  })
})

test('控え(.bak)の読込も一時の失敗は再試行する。続けて読めないときは壊れ扱いにせず、あとでやり直す', async () => {
  await withDir(async (dir) => {
    const { id, file } = await seed(dir)
    const first = manager(dir)
    await first.get(id) // 読めた .yjs を控えにする
    await first.closeAll()
    await writeFile(file, new Uint8Array([1, 2, 3, 4, 5])) // .yjs は壊れ

    const realRead = fsp.readFile
    let busy = 2
    transient.delaysMs = [1, 1, 1]
    let undo = patchFs('readFile', (async (p: unknown, ...rest: unknown[]) => {
      if (String(p) === `${file}.bak` && busy-- > 0) throw errno('EBUSY')
      return (realRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
    }) as never)
    const rooms = manager(dir)
    try {
      assert.equal((await rooms.get(id))?.shapes.size, 3, '再試行して控えから開く')
    } finally {
      undo()
    }
    await rooms.closeAll()

    // 控えが読めないまま(EBUSY が続く): 開かない。壊れ扱いで固定せず、待ちのあとでやり直せる
    await writeFile(file, new Uint8Array([1, 2, 3, 4, 5]))
    undo = patchFs('readFile', (async (p: unknown, ...rest: unknown[]) => {
      if (String(p) === `${file}.bak`) throw errno('EBUSY')
      return (realRead as (...a: unknown[]) => Promise<unknown>)(p, ...rest)
    }) as never)
    const stuck = manager(dir)
    stuck.retryAfterMs = 0
    try {
      assert.equal(await stuck.get(id), null)
      undo()
      undo = () => undefined
      assert.equal((await stuck.get(id))?.shapes.size, 3, '控えが読めるようになったら開く(再起動不要)')
    } finally {
      undo()
      transient.delaysMs = [20, 50, 100, 200, 400]
    }
    await stuck.closeAll()
  })
})

test('壊れた物の写し: 途中までしか無い .corrupt-<印> は受け入れず、完全に書き直す', async () => {
  await withDir(async (dir) => {
    const { id, file } = await seed(dir)
    await rm(`${file}.bak`, { force: true })
    await truncate(file, 30)
    const bytes = await readFile(file)
    const copy = join(dir, `${id}.yjs.corrupt-${createHash('sha1').update(bytes).digest('hex').slice(0, 12)}`)
    await writeFile(copy, bytes.subarray(0, 10)) // 前回、写しの途中で止まった
    const rooms = manager(dir)
    assert.equal(await rooms.get(id), null)
    assert.deepEqual(await readFile(copy), bytes, '写しは完全')
    assert.deepEqual((await readdir(dir)).filter((f) => f.includes('.tmp-')), [])
    await rooms.closeAll()
  })
})

test('closeAll: 保存の一時の失敗が続いても、部屋の数に比例して長くならない(並行して保存する)', async () => {
  await withDir(async (dir) => {
    const rooms = manager(dir)
    await rooms.init()
    for (let i = 0; i < 5; i++) await rooms.create(`部屋${i}`)
    const metas = await rooms.list()
    for (const meta of metas) {
      const room = (await rooms.get(meta.id))!
      room.putShape(card('s_a', 'a'), 'x')
      await room.persist() // 保存の待ち(1 秒)のタイマーを消しておく。closeAll の途中でタイマーの保存が走ると、順に保存していても揃ってしまう
    }
    // 時間の閾値ではなく「全部屋の保存が同時に走っている」ことを確かめる(③-A183。壁時計の閾値は、端末が混んでいると外れた)。
    // どの部屋の rename も、全部屋の 1 回目の rename が揃うまで待ってから一時の失敗(EPERM)を返す。順に保存すると、1 部屋目が揃いを待ったまま進まない
    transient.delaysMs = [1, 1, 1]
    const arrived = new Set<string>()
    const calls = new Map<string, number>()
    let allArrived!: () => void
    const together = new Promise<void>((r) => (allArrived = r))
    const undo = patchFs('rename', (async (_from: string, to: string) => {
      calls.set(to, (calls.get(to) ?? 0) + 1)
      arrived.add(to)
      if (arrived.size === metas.length) allArrived()
      await together
      throw errno('EPERM')
    }) as never)
    let guard: NodeJS.Timeout | undefined
    let closing: Promise<void> | undefined
    try {
      closing = rooms.closeAll()
      const met = await Promise.race([together.then(() => true), new Promise<boolean>((r) => (guard = setTimeout(() => r(false), 20_000)))])
      assert.ok(met, `全部屋の保存が同時に走らなかった(順に保存している): 揃ったのは ${arrived.size}/${metas.length} 部屋`)
      await closing
    } finally {
      clearTimeout(guard)
      allArrived() // 失敗しても止めたままにしない
      await closing
      undo()
      transient.delaysMs = [20, 50, 100, 200, 400]
    }
    assert.equal(arrived.size, metas.length)
    for (const [to, n] of calls) assert.equal(n, 4, `${to}: 一時の失敗は再試行を使い切るまで続く(1 回 + 再試行 3 回)`)
  })
})

test('persist は部屋ごとに 1 つずつ: 保存が走っている間に来た要求は 1 回にまとめ、終わった後に最新の状態を書く。古い状態が後から上書きしない(③-A165)', async () => {
  await withDir(async (dir) => {
    const rooms = manager(dir)
    await rooms.init()
    const [meta] = await rooms.list()
    const room = (await rooms.get(meta!.id))!
    const file = join(dir, `${meta!.id}.yjs`)
    room.putShape(card('s_1', '1'), 'x')
    const realRename = fsp.rename
    const realWrite = fsp.writeFile
    let running = 0
    let overlapped = false
    let started = 0
    const writes: Uint8Array[] = []
    let release!: () => void
    const stall = new Promise<void>((r) => (release = r))
    let stalled!: () => void
    const atRename = new Promise<void>((r) => (stalled = r))
    let first = true
    // 一時ファイルへの書込の始まりを数える(2 本目が 1 本目と重なって始まれば、ここで 2 になる)
    const undoWrite = patchFs('writeFile', (async (p: unknown, ...rest: unknown[]) => {
      if (String(p).startsWith(`${file}.tmp-`)) started++
      return (realWrite as (...a: unknown[]) => Promise<void>)(p, ...rest)
    }) as never)
    const undoRename = patchFs('rename', (async (from: string, to: string) => {
      if (to !== file) return realRename(from, to)
      running++
      if (running > 1) overlapped = true
      writes.push(new Uint8Array(await readFile(from)))
      if (first) {
        first = false
        stalled()
        await stall // 1 本目の rename が遅れている間
      }
      running--
      return realRename(from, to)
    }) as never)
    const pending: Promise<void>[] = []
    try {
      pending.push(room.persist())
      // 1 本目が rename で止まるまで待つ(③-A183: 30ms の待ちでは、fsync(③-A166)の入った書込が rename に届く前に見てしまうことがあった)
      await atRename
      room.putShape(card('s_2', '2'), 'x')
      pending.push(room.persist())
      room.putShape(card('s_3', '3'), 'x')
      pending.push(room.persist())
      // 重なって始まる 2 本目なら、persist() の呼び出しから数回のマイクロタスクで一時ファイルへ書き始める。その分を流し切ってから見る
      for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r))
      assert.equal(started, 1, '1 本目が終わる前に 2 本目の書込が始まった')
      assert.equal(writes.length, 1, '走っている間に 2 本目が rename に届いた')
    } finally {
      release() // 途中で失敗しても、止めた rename を必ず放す(放さないと保存が終わらず、後片付けの closeAll が待ち続ける)
      await Promise.all(pending)
      undoRename()
      undoWrite()
    }
    assert.equal(started, 2, `一時ファイルへの書込は 2 回: ${started}`)
    assert.equal(overlapped, false, '同じファイルへ rename が重なった')
    assert.equal(writes.length, 2, `走っている間の 2 件の要求は 1 回の書込にまとまる: ${writes.length}`)
    const latest = Y.encodeStateAsUpdate(room.doc)
    assert.deepEqual(new Uint8Array(await readFile(file)), latest, '最後に残るのは最新の状態')
    await rooms.closeAll()
  })
})

test('atomicWrite・atomicCopy: 一時ファイルを fsync してから rename する(電源断で 0 バイトの rename が残らない)(③-A166)', async () => {
  await withDir(async (dir) => {
    const probe = await fsp.open(join(dir, 'probe'), 'w')
    const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
    await probe.close()
    const events: string[] = []
    const realSync = proto.sync
    const realRename = fsp.rename
    const ms = mock.method(proto, 'sync', async function (this: unknown) {
      events.push('sync')
      return realSync.call(this)
    })
    const undo = patchFs('rename', (async (a: string, b: string) => {
      events.push('rename')
      return realRename(a, b)
    }) as never)
    try {
      await atomicWrite(join(dir, 'x.json'), 'DATA')
      await writeFile(join(dir, 'src.bin'), 'COPY')
      await atomicCopy(join(dir, 'src.bin'), join(dir, 'y.bin'))
    } finally {
      undo()
      ms.mock.restore()
    }
    assert.deepEqual(events, ['sync', 'rename', 'sync', 'rename'])
    assert.equal(await readFile(join(dir, 'x.json'), 'utf8'), 'DATA')
    assert.equal(await readFile(join(dir, 'y.bin'), 'utf8'), 'COPY')
  })
})
