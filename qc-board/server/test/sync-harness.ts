/**
 * gembase との同期(sync.ts)の試験の足場。作り物の gembase・時計とタイマー・一時フォルダの RoomManager・利用者のブラウザ役。
 * sync-create.test.ts と sync-update.test.ts が使う(この名前は *.test.ts でないので、それだけでは走らない)。
 */
import { mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as Y from 'yjs'
import type { WebSocket } from 'ws'
import type { SessionUser } from '../src/auth'
import { GembaseError, type Credential, type GembaseClient } from '../src/gembase/client'
import type { GembaseRecord } from '../src/gembase/mapping'
import { createBoardSync, type BoardSync, type SetTimer } from '../src/gembase/sync'
import { MSG_SEND_HELD, RoomManager, type Conn, type Room } from '../src/rooms'
import { PROTECTED_CARD_FIELDS, defaultsFor } from '../../shared/shapes'

export const TOKEN = 'tok_BOARD_SECRET_0123456789'
export const REQUEST_TOKEN = 'tok_REQUEST_SECRET_9876543210'
export const PUBLIC_URL = 'http://127.0.0.1:4999'
export const SECRET = Buffer.from('test-secret-0123456789abcdef')
export const ROOM_NAME = '試験ボード'

/** 送ってよいカード(validateCard が空)の欄。値は作り物 */
export const VALID = { project: '試験工事', requester: '試験者', dueDate: '2026-12-01', partNo: 'Z9-M0001', inspMethod: '外観' }

export const user = (name: string, sid: string): SessionUser => ({ name, role: 'member', sid })

export type Behavior = 'ok' | 'lost' | GembaseError
export interface CreateCall {
  app: string
  record: GembaseRecord
  clientKey: string
  cred: Credential
}
export interface UpdateCall {
  app: string
  id: string
  record: GembaseRecord
  revision: string | null
  cred: Credential
}
export interface QueryCall {
  app: string
  query: string
  cred: Credential
}
export interface Stored {
  id: string
  revision: string
  receiptNo: string
  intakeState: string
  /** 受付の欄(作成で受けた物 + 更新で書かれた物)。$id などは返すときに足す */
  record: GembaseRecord
}

/** kintone のクエリの in (...) の中の文字列リテラルを取り出す(escape を戻す) */
function listedIds(query: string): string[] {
  const inner = /\bin \((.*)\)/.exec(query)?.[1] ?? ''
  return [...inner.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, '$1'))
}

/** 作り物の gembase。clientKey で受付を引き当てる(同じ clientKey の再送は existing: true で同じ番号) */
export class FakeGembase implements GembaseClient {
  readonly stored = new Map<string, Stored>()
  readonly calls: CreateCall[] = []
  readonly updates: UpdateCall[] = []
  readonly queries: QueryCall[] = []
  /** 依頼(request)アプリの中身。intakeId の受付の仕分け先 */
  requests: Array<{ intakeId: string; status: string }> = []
  /** n 回目(0 始まり)の create の振る舞い。'lost' = 受付は作るが応答は届かない */
  script: (n: number, call: CreateCall) => Behavior = () => 'ok'
  /** n 回目(0 始まり)の update の振る舞い('ok' 以外は GembaseError)。lost は無い */
  updateScript: (n: number, call: UpdateCall) => 'ok' | GembaseError = () => 'ok'
  /** n 回目(0 始まり、受付・依頼の通し)の query。GembaseError を返すとそれを投げる */
  queryScript: (n: number, call: QueryCall) => 'ok' | GembaseError = () => 'ok'
  /** 立てておくと、create / update / query はこれが解決するまで返らない(hold() で立てる) */
  gate: Promise<void> | null = null
  updateGate: Promise<void> | null = null
  queryGate: Promise<void> | null = null
  private seq = 0
  private readonly holds: Array<() => void> = []

  /** create / update / query の返りを止める。返す関数で放す(試験が途中で落ちても、dispose が放して固まらない) */
  hold(kind: 'create' | 'update' | 'query'): () => void {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    if (kind === 'create') this.gate = gate
    else if (kind === 'update') this.updateGate = gate
    else this.queryGate = gate
    this.holds.push(release)
    return release
  }

  releaseAll(): void {
    for (const release of this.holds) release()
  }

  async create(app: string, record: GembaseRecord, clientKey: string, cred: Credential) {
    const call = { app, record, clientKey, cred }
    const n = this.calls.push(call) - 1
    // 送信が止まらなくなる不具合があっても、試験が固まらず「送りすぎ」で落ちるようにする
    if (n >= 25) throw new GembaseError('invalid', 400, 'INVALID_RECORD', 'create が止まらない(試験の安全弁)')
    if (this.gate) await this.gate
    const behavior = this.script(n, call)
    if (behavior instanceof GembaseError) throw behavior
    const known = this.stored.get(clientKey)
    const rec = known ?? this.add(clientKey, {}, record)
    if (behavior === 'lost') throw new GembaseError('unavailable', 0, 'TIMEOUT', 'gembase の応答が返りませんでした')
    return { id: rec.id, revision: rec.revision, existing: known !== undefined, receiptNo: rec.receiptNo }
  }

  /** 受付を 1 件足す(試験の前提づくりにも使う)。明細の行には gembase が id を付ける */
  add(clientKey: string, over: Partial<Stored> = {}, record: GembaseRecord = {}): Stored {
    this.seq += 1
    const stored = structuredClone(record) as GembaseRecord
    const items = stored['items']?.value
    if (Array.isArray(items)) {
      stored['items'] = { value: items.map((row: { value?: unknown }, i) => ({ id: `${this.seq}0${i}`, value: row.value })) }
    }
    const rec: Stored = { id: String(this.seq), revision: '1', receiptNo: `R-${String(this.seq).padStart(4, '0')}`, intakeState: '確定', record: stored, ...over }
    this.stored.set(clientKey, rec)
    return rec
  }

  byId(id: string): Stored {
    const rec = [...this.stored.values()].find((r) => r.id === id)
    if (!rec) throw new Error(`試験の前提: 受付 ${id} が無い`)
    return rec
  }

  /** ほかの人が gembase の画面で直した(版が進む) */
  change(id: string, fields: Record<string, unknown>): void {
    const rec = this.byId(id)
    for (const [code, value] of Object.entries(fields)) rec.record[code] = { value }
    rec.revision = String(Number(rec.revision) + 1)
  }

  async update(app: string, id: string, record: GembaseRecord, revision: string | null, cred: Credential): Promise<{ revision: string }> {
    const call = { app, id, record, revision, cred }
    const n = this.updates.push(call) - 1
    if (n >= 40) throw new GembaseError('invalid', 400, 'INVALID_RECORD', 'update が止まらない(試験の安全弁)')
    if (this.updateGate) await this.updateGate
    const behavior = this.updateScript(n, call)
    if (behavior instanceof GembaseError) throw behavior
    const rec = [...this.stored.values()].find((r) => r.id === id)
    if (!rec) throw new GembaseError('rejected', 404, 'RECORD_NOT_FOUND', '受付がありません')
    if (revision !== null && revision !== rec.revision) throw new GembaseError('conflict', 409, 'CONFLICT', '版が違います')
    for (const [code, v] of Object.entries(record)) rec.record[code] = structuredClone(v)
    // 受付の状態は読み戻しの応答で record の値に重ねて返すので、書かれたら Stored 側も合わせる
    if (record['intake_state']) rec.intakeState = String(record['intake_state'].value)
    rec.revision = String(Number(rec.revision) + 1)
    return { revision: rec.revision }
  }

  async query(app: string, query: string, cred: Credential): Promise<GembaseRecord[]> {
    const call = { app, query, cred }
    const n = this.queries.push(call) - 1
    const behavior = this.queryScript(n, call)
    if (behavior instanceof GembaseError) throw behavior
    const ids = listedIds(query)
    let found: GembaseRecord[]
    if (app === 'intake') {
      assert.match(query, /^\$id in \(/, `intake の検索の形: ${query}`)
      found = [...this.stored.values()]
        .filter((r) => ids.includes(r.id))
        .map((r) => ({ ...structuredClone(r.record), $id: { value: r.id }, $revision: { value: r.revision }, receipt_no: { value: r.receiptNo }, intake_state: { value: r.intakeState } }))
    } else {
      assert.equal(app, 'request')
      assert.match(query, /^intake_id in \(/, `request の検索の形: ${query}`)
      found = this.requests.filter((r) => ids.includes(r.intakeId)).map((r, i) => ({ $id: { value: String(i + 1) }, intake_id: { value: r.intakeId }, ステータス: { value: r.status } }))
    }
    // 読んだ時点の中身のまま、返りだけを遅らせられる(読んでいる間に別の書込があった状況を作る)
    if (this.queryGate) await this.queryGate
    return found
  }
}

/** 作り物の時計とタイマー。advance だけが時間を進め、期限の来たタイマーを順に走らせて終わりを待つ */
export class FakeClock {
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
  /** 待っているタイマーの数 */
  get pending(): number {
    return this.timers.size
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
export class Harness {
  readonly clock = new FakeClock()
  readonly gembase = new FakeGembase()
  readonly sessions = new Map<string, { bearer: string }>()
  /** credentialFor の一時の失敗: 'unavailable' = セッションはあるが今は取れない / 'throw' = 例外。置かなければ sessions の通り(無ければ null) */
  readonly credentialFaults = new Map<string, 'unavailable' | 'throw'>()
  /** credentialFor が呼ばれた回数 */
  credentialCalls = 0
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
      auth: {
        credentialFor: async (sid) => {
          this.credentialCalls += 1
          const fault = this.credentialFaults.get(sid)
          if (fault === 'throw') throw new Error('credentialFor が落ちた')
          if (fault === 'unavailable') return { unavailable: true }
          return this.sessions.get(sid) ?? null
        }
      },
      config: { intakeToken: TOKEN, requestToken: REQUEST_TOKEN, publicUrl: PUBLIC_URL, retrySec: 30 },
      clientKey: SECRET,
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
    this.gembase.releaseAll()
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

  /** gembase から読み戻して、終わるまで待つ */
  async pull(room: Room): Promise<void> {
    await this.sync.pull(room.id)
  }
}

export async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = new Harness(await mkdtemp(join(tmpdir(), 'qc-sync-')))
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
export class Client {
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
  /** 「gembase へ送る」を押す(道 POST /api/rooms/:id/cards/:shapeId/send と同じく Room.releaseHold を呼ぶ)。止めていたカードなら true */
  send(id: string): boolean {
    return this.room.releaseHold(id, this.who)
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

export const protectedOf = (json: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(PROTECTED_CARD_FIELDS.map((k) => [k, json[k]]))
export const cardJson = (room: Room, id: string): Record<string, unknown> => room.shapes.get(id)!.toJSON() as Record<string, unknown>
export const DEFAULT_PROTECTED = protectedOf(defaultsFor('request-card') as unknown as Record<string, unknown>)
/** クライアントから現れたカードの守る欄(既定値に、送らずに止める印・下書き・案内を重ねた物)。作った人は接続の利用者(試験は「試験者」) */
export const HELD_PROTECTED = { ...DEFAULT_PROTECTED, sendHeld: true, syncState: '下書き', syncError: MSG_SEND_HELD, createdBy: '試験者' }

/** 受付を gembase に作らせて(カードを置いて「gembase へ送る」を押す)、カードが番号付きになるまで進める */
export async function linkedCard(h: Harness, c: Client, id: string, over: Record<string, unknown> = {}): Promise<void> {
  c.addCard(id, { ...VALID, ...over })
  assert.equal(c.send(id), true, `${id} が止まっていない`)
  await h.settle(c.room)
  assert.equal(c.room.getCard(id)!.syncState, '', `${id} が送れていない`)
}
