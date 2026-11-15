import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Y from 'yjs'
import type { WebSocket } from 'ws'
import type { SessionUser } from '../src/auth'
import { GembaseError, type Credential, type GembaseClient } from '../src/gembase/client'
import { boardUrl, clientKeyFor, type GembaseRecord } from '../src/gembase/mapping'
import { createBoardSync, type BoardSync, type SetTimer } from '../src/gembase/sync'
import { RoomManager, type Conn, type Room } from '../src/rooms'
import { PROTECTED_CARD_FIELDS, defaultsFor } from '../../shared/shapes'

const TOKEN = 'tok_BOARD_SECRET_0123456789'
const PUBLIC_URL = 'http://127.0.0.1:4999'
const SECRET = Buffer.from('test-secret-0123456789abcdef')
const ROOM_NAME = '試験ボード'

/** 送ってよいカード(validateCard が空)の欄。値は作り物 */
const VALID = { project: '試験工事', requester: '試験者', dueDate: '2026-12-01', partNo: 'Z9-M0001', inspMethod: '外観' }

const user = (name: string, sid: string): SessionUser => ({ name, role: 'member', sid })

type Behavior = 'ok' | 'lost' | GembaseError
interface CreateCall {
  app: string
  record: GembaseRecord
  clientKey: string
  cred: Credential
}
interface Stored {
  id: string
  revision: string
  receiptNo: string
}

/** 作り物の gembase。clientKey で受付を引き当てる(同じ clientKey の再送は existing: true で同じ番号) */
class FakeGembase implements GembaseClient {
  readonly stored = new Map<string, Stored>()
  readonly calls: CreateCall[] = []
  /** n 回目(0 始まり)の呼び出しの振る舞い。'lost' = 受付は作るが応答は届かない */
  script: (n: number, call: CreateCall) => Behavior = () => 'ok'
  /** 立てておくと、create はこれが解決するまで返らない */
  gate: Promise<void> | null = null
  private seq = 0

  async create(app: string, record: GembaseRecord, clientKey: string, cred: Credential) {
    const call = { app, record, clientKey, cred }
    const n = this.calls.push(call) - 1
    // 送信が止まらなくなる不具合があっても、試験が固まらず「送りすぎ」で落ちるようにする
    if (n >= 25) throw new GembaseError('invalid', 400, 'INVALID_RECORD', 'create が止まらない(試験の安全弁)')
    if (this.gate) await this.gate
    const behavior = this.script(n, call)
    if (behavior instanceof GembaseError) throw behavior
    const known = this.stored.get(clientKey)
    const rec = known ?? this.add(clientKey)
    if (behavior === 'lost') throw new GembaseError('unavailable', 0, 'TIMEOUT', 'gembase の応答が返りませんでした')
    return { id: rec.id, revision: rec.revision, existing: known !== undefined, receiptNo: rec.receiptNo }
  }

  /** 受付を 1 件足す(試験の前提づくりにも使う) */
  add(clientKey: string, over: Partial<Stored> = {}): Stored {
    this.seq += 1
    const rec = { id: String(this.seq), revision: '1', receiptNo: `R-${String(this.seq).padStart(4, '0')}`, ...over }
    this.stored.set(clientKey, rec)
    return rec
  }

  async update(): Promise<{ revision: string }> {
    throw new Error('update は呼ばれないはず')
  }
  async query(): Promise<GembaseRecord[]> {
    throw new Error('query は呼ばれないはず')
  }
}

/** 作り物の時計とタイマー。advance だけが時間を進め、期限の来たタイマーを順に走らせて終わりを待つ */
class FakeClock {
  t = 1_000_000
  private readonly timers = new Map<number, { at: number; fn: () => void | Promise<void> }>()
  private nextId = 1
  readonly now = (): number => this.t
  readonly setTimer: SetTimer = (fn, ms) => {
    const id = this.nextId++
    this.timers.set(id, { at: this.t + ms, fn })
    return () => {
      this.timers.delete(id)
    }
  }
  async advance(ms: number): Promise<void> {
    const end = this.t + ms
    for (;;) {
      const due = [...this.timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.timers.delete(due[0])
      this.t = Math.max(this.t, due[1].at)
      await due[1].fn()
    }
    this.t = end
  }
}

/** 一時フォルダの RoomManager と、作り物の gembase・時計・認証をつないだ試験の足場 */
class Harness {
  readonly clock = new FakeClock()
  readonly gembase = new FakeGembase()
  readonly sessions = new Map<string, { bearer: string }>()
  readonly errors: string[] = []
  rm!: RoomManager
  sync!: BoardSync
  private readonly restores: Array<() => void> = []

  constructor(readonly dir: string) {
    // RoomManager の「open」の行は試験の出力に要らない。console.error は集めて、秘密が出ていないことも見る
    const log = mock.method(console, 'log', () => undefined)
    const err = mock.method(console, 'error', (...args: unknown[]) => {
      this.errors.push(args.map(String).join(' '))
    })
    this.restores.push(() => log.mock.restore(), () => err.mock.restore())
  }

  async open(): Promise<void> {
    this.rm = new RoomManager(this.dir)
    this.sync = createBoardSync({
      rooms: this.rm,
      gembase: this.gembase,
      auth: { credentialFor: async (sid) => this.sessions.get(sid) ?? null },
      config: { intakeToken: TOKEN, publicUrl: PUBLIC_URL, retrySec: 30 },
      secret: SECRET,
      now: this.clock.now,
      setTimer: this.clock.setTimer
    })
    await this.sync.start()
  }

  /** サーバーを落とす(送信待ちの印は persist で残る)。open() で同じフォルダから立て直せる */
  async shutdown(): Promise<void> {
    await this.sync.stop()
    await this.rm.closeAll()
  }

  async dispose(): Promise<void> {
    await this.shutdown()
    for (const r of this.restores) r()
    await rm(this.dir, { recursive: true, force: true })
  }

  async newRoom(): Promise<Room> {
    const meta = await this.rm.create(ROOM_NAME)
    return (await this.rm.get(meta.id))!
  }

  /** 巡回が落ち着くまで待つ(クライアントの更新で始まった巡回も、同じ部屋の 1 本に合流する) */
  async settle(room: Room): Promise<void> {
    await this.sync.kick(room.id)
  }
}

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = new Harness(await mkdtemp(join(tmpdir(), 'qc-sync-create-')))
  try {
    await h.open()
    await fn(h)
  } finally {
    await h.dispose()
  }
}

/**
 * 利用者のブラウザ役。自分の Y.Doc で編集し、更新を「接続を origin にして」部屋へ適用する(Room.onMessage と同じ道)。
 * 部屋からの更新(サーバーの戻しを含む)は自分の Y.Doc へ流れる
 */
class Client {
  readonly doc = new Y.Doc()
  readonly conn: Conn
  constructor(
    readonly room: Room,
    readonly who: SessionUser
  ) {
    this.conn = { ws: null as unknown as WebSocket, readonly: false, user: who, controlled: new Set() }
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(room.doc), 'init')
    this.doc.on('update', (u: Uint8Array, origin: unknown) => {
      if (origin !== 'from-room') Y.applyUpdate(room.doc, u, this.conn)
    })
    room.doc.on('update', (u: Uint8Array, origin: unknown) => {
      if (origin !== this.conn) Y.applyUpdate(this.doc, u, 'from-room')
    })
  }
  get shapes(): Y.Map<Y.Map<unknown>> {
    return this.doc.getMap('shapes') as Y.Map<Y.Map<unknown>>
  }
  /** 依頼カードを足す(クライアントは守る欄にも好きな値を書ける。サーバーが直す) */
  addCard(id: string, over: Record<string, unknown> = {}): void {
    const fields = { ...defaultsFor('request-card'), id, x: 10, y: 20, z: 1, by: this.who.name, updatedAt: 1, ...over }
    this.doc.transact(() => {
      const m = new Y.Map<unknown>()
      for (const [k, v] of Object.entries(fields)) m.set(k, v)
      this.shapes.set(id, m)
    })
  }
  addShape(id: string, type: string): void {
    this.doc.transact(() => {
      const m = new Y.Map<unknown>()
      for (const [k, v] of Object.entries({ id, type, x: 0, y: 0, z: 1, w: 10, h: 10 })) m.set(k, v)
      this.shapes.set(id, m)
    })
  }
  set(id: string, patch: Record<string, unknown>): void {
    this.doc.transact(() => {
      for (const [k, v] of Object.entries(patch)) this.shapes.get(id)!.set(k, v)
    })
  }
  json(id: string): Record<string, unknown> {
    return this.shapes.get(id)!.toJSON() as Record<string, unknown>
  }
}

const protectedOf = (json: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(PROTECTED_CARD_FIELDS.map((k) => [k, json[k]]))
const cardJson = (room: Room, id: string): Record<string, unknown> => room.shapes.get(id)!.toJSON() as Record<string, unknown>
const DEFAULT_PROTECTED = protectedOf(defaultsFor('request-card') as unknown as Record<string, unknown>)
/** 受付を gembase に作らせて、カードが番号付きになるまで進める */
async function linkedCard(h: Harness, c: Client, id: string, over: Record<string, unknown> = {}): Promise<void> {
  c.addCard(id, { ...VALID, ...over })
  await h.settle(c.room)
  assert.equal(c.room.getCard(id)!.syncState, '', `${id} が送れていない`)
}

test('必須の欠けたカードは 下書き で送らない。直すと 1 回だけ送る', async () => {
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
    assert.equal(h.gembase.calls.length, 1)
    const card = room.getCard('s1')!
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
    c.addCard('s1', { ...VALID, qty: '3', note: 'メモ' })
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
    c.addCard('s1', VALID)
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
    new Client(room, user('試験者', 'sid-1')).addCard('s1', VALID)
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
    new Client(room, user('試験者', 'sid-1')).addCard('s1', VALID)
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
    new Client(room, user('試験者', 'sid-1')).addCard('s1', VALID)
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
    c.addCard('s1', VALID)
    await h.settle(room)

    assert.equal(room.getCard('old1')!.syncState, '旧番号')
    assert.equal(room.getCard('old1')!.no, 'QC-2026-0001')
    assert.equal(room.getCard('old1')!.status, '実施中')
    assert.equal(room.getCard('arch')!.syncState, '')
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
    c.set('s1', { no: 'R-9999', status: '完了', gembaseId: '999', result: '合格', syncState: 'エラー', note: '直した' })
    assert.deepEqual(protectedOf(cardJson(room, 's1')), good)
    assert.equal(cardJson(room, 's1')['note'], '直した') // 守る欄でない欄の編集は残る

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

    const mine = (await room.history('s1')).filter((e) => e.user === '試験者' && e.action === 'update')
    assert.equal(mine.length, 1)
    assert.deepEqual(Object.keys(mine[0]!.fields), ['note'])
    assert.equal(mine[0]!.no, 'R-0001')
    // サーバーの戻しは、サーバーの書込として別に残る(偽の値は載らない)
    const values = (await room.history('s1')).flatMap((e) => Object.values(e.fields))
    assert.ok(!values.includes('完了') && !values.includes('R-9999'))
  })
})

test('番号付きのカードを複製・貼り付けして増やすと、新しいカードの守る欄は空(status は 受付)で、自分の受付が作られる', async () => {
  await withHarness(async (h) => {
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    await linkedCard(h, c, 's1')
    const original = cardJson(room, 's1')

    // 複製: 全部の欄(守る欄の値も)を写して別 id で現れる。偽の判定・状態も付けてみる
    c.addCard('s2', { ...original, id: 's2', status: '完了', result: '合格', resultNote: '所見', judgedBy: '誰か', judgedAt: '2026-01-01', syncState: 'エラー', syncError: 'x', intakeState: '取消' })
    assert.deepEqual(protectedOf(cardJson(room, 's2')), DEFAULT_PROTECTED)
    assert.equal(cardJson(room, 's2')['status'], '受付')
    assert.equal(cardJson(room, 's1')['gembaseId'], '1') // 元のカードはそのまま
    assert.deepEqual(protectedOf(c.json('s2')), DEFAULT_PROTECTED)

    // gembaseId が空のまま、番号・状態・判定だけ偽って現れても同じ(同じ gembaseId の整理に頼らず、現れたカードを初期化する)
    c.addCard('s3', { ...original, id: 's3', gembaseId: '', no: 'R-7777', status: '完了', result: '不合格', judgedBy: '誰か', intakeState: '確定', syncState: '' })
    assert.deepEqual(protectedOf(cardJson(room, 's3')), DEFAULT_PROTECTED)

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
    assert.deepEqual(protectedOf(cardJson(room, 'n1')), DEFAULT_PROTECTED)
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
    assert.deepEqual(protectedOf(cardJson(room, 's2')), DEFAULT_PROTECTED)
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
    a.addCard('sa', VALID)
    x.addCard('sx', VALID)
    await h.settle(room)
    const credOf = (shapeId: string): Credential => h.gembase.calls.find((c) => c.clientKey === clientKeyFor(SECRET, room.id, shapeId))!.cred
    assert.deepEqual(credOf('sa'), { bearer: 'bearer-of-a' })
    assert.deepEqual(credOf('sx'), { token: TOKEN })
  })
})

test('作った人 = カードを最後に書いたクライアント(別の人が直して満たしたら、その人の bearer)', async () => {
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
    assert.deepEqual(h.gembase.calls.map((c) => c.cred), [{ bearer: 'bearer-of-b' }])
  })
})

test('利用者の bearer が 401 なら(セッション切れ)、この作成だけボード用トークンで送る', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    h.gembase.script = (_n, call) => ('bearer' in call.cred ? new GembaseError('rejected', 401, 'UNAUTHORIZED', 'expired') : 'ok')
    const room = await h.newRoom()
    new Client(room, user('試験者A', 'sid-a')).addCard('s1', VALID)
    await h.settle(room)
    assert.deepEqual(h.gembase.calls.map((c) => c.cred), [{ bearer: 'bearer-of-a' }, { token: TOKEN }])
    assert.equal(room.getCard('s1')!.no, 'R-0001')
    assert.equal(room.getCard('s1')!.syncState, '')
  })
})

test('ボード用トークンが 401/403 なら エラー(ボード用トークンが使えません)。1 行だけログに出し(秘密なし)、30 秒の定期以外では送り直さない', async () => {
  await withHarness(async (h) => {
    h.gembase.script = (n) => (n < 2 ? new GembaseError('rejected', n === 0 ? 401 : 403, 'FORBIDDEN', 'forbidden') : 'ok')
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-none'))
    c.addCard('s1', VALID)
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
  })
})

test('invalid は エラー(errors を つないだ文)で止め、中身が直されたときだけ送り直す', async () => {
  await withHarness(async (h) => {
    h.gembase.script = (n) => (n === 0 ? new GembaseError('invalid', 400, 'INVALID_RECORD', 'bad', ['qty: not a number', { field: 'weld_no', message: 'required' }]) : 'ok')
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    c.addCard('s1', VALID)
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

test('利用者の権限で断られた(403)作成は エラー(gembase が変更を断りました)。トークンに切り替えず、直すまで送らない', async () => {
  await withHarness(async (h) => {
    h.sessions.set('sid-a', { bearer: 'bearer-of-a' })
    h.gembase.script = () => new GembaseError('rejected', 403, 'FORBIDDEN', 'forbidden')
    const room = await h.newRoom()
    const c = new Client(room, user('試験者A', 'sid-a'))
    c.addCard('s1', VALID)
    await h.settle(room)
    assert.equal(room.getCard('s1')!.syncState, 'エラー')
    assert.equal(room.getCard('s1')!.syncError, 'gembase が変更を断りました: forbidden')
    assert.deepEqual(h.gembase.calls.map((x) => x.cred), [{ bearer: 'bearer-of-a' }])
    await h.clock.advance(30_000 * 2)
    assert.equal(h.gembase.calls.length, 1)
    assert.deepEqual(h.errors, [])
  })
})

test('作成が飛んでいる間に何度 kick されても、同じカードの create は 1 回', async () => {
  await withHarness(async (h) => {
    let release!: () => void
    h.gembase.gate = new Promise<void>((resolve) => (release = resolve))
    const room = await h.newRoom()
    const c = new Client(room, user('試験者', 'sid-1'))
    c.addCard('s1', VALID)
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
    c.doc.transact(() => c.shapes.delete('s1')) // 保存のあとでカードを消した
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
