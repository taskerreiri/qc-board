import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { WebSocket } from 'ws'
import { appendFile } from 'node:fs/promises'
import { atomicCopy, atomicWrite, readFileIfExists, sweepTemp } from './atomic-write'
import type { SessionUser } from './auth'
import { rotateLog, rotatedName } from './maintenance'
import { jstToday } from './jst'
import {
  CARD_H,
  CARD_W,
  CLOSED_STATUSES,
  PROTECTED_CARD_FIELDS,
  defaultsFor,
  type ProtectedCardField,
  type VersionInfo,
  normalizeShape,
  toRequestRecord,
  type HistoryEntry,
  type RequestCardShape,
  type RequestRecord,
  type Shape
} from '../../shared/shapes'

export interface RoomMeta {
  id: string
  name: string
  createdAt: string
}

const DEFAULT_ROOMS = ['ボード1']
/** 1 つのボードに残す版(スナップショット。復元前の自動保存も含む)の世代数。超えたら古い物から消す */
export const MAX_VERSIONS = 50
/** 読めない版のファイルを、消すまで置いておく日数 */
const BROKEN_VERSION_KEEP_MS = 30 * 24 * 3600_000
/** 復元前の自動保存か(印が付く前の旧形式は、名前で見分ける) */
const isAutoVersion = (v: VersionInfo): boolean => v.auto === true || v.name === '復元前の自動保存'
/** バックアップの静止(RoomManager.quiesce)を、解き忘れてもここで解く時間(ミリ秒) */
const MAX_QUIESCE_MS = 60_000
const PERSIST_DELAY_MS = 1000
/** 読めた .yjs の控え(.yjs.bak)を作り直す間隔。.yjs が壊れていたら、ここまでの控えから開く */
const BACKUP_INTERVAL_MS = 5 * 60_000
/** 依頼フォームの提出の覚え(submissionId)を残す期間 */
const SUBMISSION_KEEP_MS = 7 * 86400_000

/** 保存の読込で起きたこと(/api/health に出す)。写し = 壊れていたファイルの退避先(ファイル名だけ) */
export interface RoomIssue {
  id: string
  at: string
  reason: string
  quarantine: string
  /** corrupt = 読めたが壊れていた(再起動まで閉じたまま)/ unreadable = 読めなかっただけ(あとで自動でやり直す) */
  kind: 'corrupt' | 'unreadable'
}

/** 読込に失敗し、控えからも戻せなかった(部屋を開いてはいけない)。unreadable = ファイルを読めなかっただけ(壊れとは言えない。あとでやり直す) */
export class RoomLoadError extends Error {
  constructor(
    message: string,
    readonly quarantine: string,
    readonly unreadable = false
  ) {
    super(message)
  }
}

/** /api/health(認証不要)に出す理由。エラーの種類(と errno)だけで、メッセージ(端末のパスが入りうる)は出さない。詳細はログへ */
const errKind = (e: unknown): string => {
  if (!(e instanceof Error)) return 'Error'
  const code = (e as NodeJS.ErrnoException).code
  return code ? `${e.name} (${code})` : e.name
}

/**
 * 保存データが読めて、欠けが無いことを、本物の Doc に入れる前に確かめる。切れた更新は例外になるか、依存先の無い断片(pending)になる。
 * どちらも壊れとして扱う。本物の Doc は、一部だけ入ってしまうことがない
 */
function checkUpdate(bytes: Uint8Array): void {
  const probe = new Y.Doc()
  try {
    Y.applyUpdate(probe, bytes)
    if (probe.store.pendingStructs || probe.store.pendingDs) throw new Error('更新が途中で切れています')
  } finally {
    probe.destroy()
  }
}
const ROOM_ID = /^[A-Za-z0-9_-]{1,40}$/

// y-websocket 互換のメッセージ種別
const MSG_SYNC = 0
const MSG_AWARENESS = 1

/** 接続 1 本。クライアントの更新を適用するときの origin になる(user が「最後に書いた人」の元) */
export interface Conn {
  ws: WebSocket
  readonly: boolean
  user: SessionUser
  /** この接続が管理する awareness clientID(切断時に消す) */
  controlled: Set<number>
}

/** サーバー起点の変更の origin。誰の操作かを履歴に残すため名前を含める */
export interface ServerOrigin {
  server: true
  user: string
  /** サーバー自身の整理の書込(守る欄の戻し・重複の整理)。onServerChange には知らせない(クライアントの変更の一部として扱う) */
  internal?: true
}
const isConn = (o: unknown): o is Conn => !!o && typeof o === 'object' && 'controlled' in (o as object)
const isServerOrigin = (o: unknown): o is ServerOrigin => !!o && typeof o === 'object' && (o as ServerOrigin).server === true

/** 守る欄の値(カードの型のまま) */
type ProtectedValues = { [K in ProtectedCardField]: RequestCardShape[K] }
/** 守る欄の既定値(新しく現れたカードはこの値に戻す)。status = 受付、result = 未判定、ほかは空 */
const PROTECTED_DEFAULTS: ProtectedValues = (() => {
  const d = defaultsFor('request-card') as RequestCardShape
  return Object.fromEntries(PROTECTED_CARD_FIELDS.map((k) => [k, d[k]])) as ProtectedValues
})()
/** ボードで作った(クライアントから現れた)カードの案内。「gembase へ送る」を押すまで送らない */
export const MSG_SEND_HELD = 'ボードで作ったカードです。内容を確かめて『gembase へ送る』を押してください'
/** クライアントから現れたカードの守る欄: 既定値に、送らずに止める印(sendHeld)と 下書き・案内を重ねた物 */
const HELD_DEFAULTS: ProtectedValues = { ...PROTECTED_DEFAULTS, sendHeld: true, syncState: '下書き', syncError: MSG_SEND_HELD }
/** 影の索引の 1 件: 守る欄の最後のサーバー値と、そのカードを最後に書いたクライアントのセッション */
interface Shadow {
  values: ProtectedValues
  sid: string
}
/** 守る欄の今の値。欠けている欄は既定値として読む(古い保存データ) */
function readProtected(m: Y.Map<unknown>): ProtectedValues {
  const out: Record<string, unknown> = {}
  for (const k of PROTECTED_CARD_FIELDS) out[k] = m.get(k) ?? PROTECTED_DEFAULTS[k]
  return out as ProtectedValues
}
const isRequestCard = (m: Y.Map<unknown> | undefined): m is Y.Map<unknown> => !!m && m.get('type') === 'request-card'

/**
 * 1 ボード = 1 Y.Doc。接続ごとに y-websocket 互換プロトコルで同期する。
 * 閲覧のみ(readonly)の接続からの更新は無視する(サーバー側で権限を強制)。
 * 永続化: 変更の 1 秒後、または最後の接続が切れた時に data/rooms/<id>.yjs へバイナリ更新を保存。
 * 依頼カードの守る欄(PROTECTED_CARD_FIELDS)は、クライアント起点の更新で変わったらサーバーが戻す。
 */
export class Room {
  readonly doc = new Y.Doc()
  readonly awareness = new awarenessProtocol.Awareness(this.doc)
  readonly conns = new Set<Conn>()
  private timer: NodeJS.Timeout | null = null
  /** 影の索引: shapeId → 守る欄の最後のサーバー値と、最後に書いたクライアントのセッション。入る順が「現れた順」 */
  private readonly shadow = new Map<string, Shadow>()
  /** 今の更新のまとまりでクライアントが触ったカード(shapeId → 触った人)。まとまりが終わったときに onClientUpdate へ渡す */
  private touched = new Map<string, SessionUser>()
  /**
   * クライアントが消した(図形ごと消した・依頼カードでなくした)、受付に紐付いていたカードの id → 作った人(createdBy)。
   * 同じ id でまたクライアントから現れたとき(取り消し・やり直し)は止めずに送り(同じ clientKey なので gembase は同じ受付を返す)、作った人も戻す
   */
  private readonly relinkable = new Map<string, string>()
  /** バックアップの間、.yjs と履歴の書込を待たせるための門(RoomManager.quiesce が張る)。無ければ待たない */
  writeGate: (() => Promise<void> | null) | null = null
  /**
   * 受付に紐付いた依頼カード(gembaseId あり)の、最後に見た中身(shapeId → JSON)。図形ごと消されたあとの Y.Map は toJSON が空になるので、
   * 消された物を archived で戻す(③-A135)ときと、履歴の削除の行に中身を残すときの元にする
   */
  private readonly linkedJson = new Map<string, Record<string, unknown>>()
  /**
   * クライアント起点の更新で依頼カードが変わった(現れた)ときに呼ばれる。サーバー起点・load では呼ばない。
   * 守る欄の戻し・新しいカードの初期化が終わったあとの、落ち着いた状態で呼ばれる。shapeIds は依頼カードだけ
   */
  onClientUpdate: ((shapeIds: string[], user: SessionUser) => void) | null = null
  /** 版の復元が終わったときに呼ばれる(gembase との突き合わせを促す) */
  onRestored: (() => void) | null = null
  /**
   * サーバー起点・load の変更で依頼カードが変わった(現れた)ときに呼ばれる(自動アーカイブ・版の復元・サーバーの書込)。
   * クライアント起点の変更と、そのための守る欄の戻しは含まない。shapeIds は依頼カードだけ
   */
  onServerChange: ((shapeIds: string[]) => void) | null = null

  constructor(
    readonly id: string,
    private readonly file: string,
    private readonly logFile: string
  ) {
    this.awareness.setLocalState(null)
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, MSG_SYNC)
      syncProtocol.writeUpdate(enc, update)
      this.broadcast(encoding.toUint8Array(enc), origin)
      this.schedulePersist()
    })
    this.shapes.observeDeep((events, txn) => this.onShapesChanged(events, txn))
    this.doc.on('afterAllTransactions', () => this.flushClientTouches())
    // 変更履歴: 誰が(接続ユーザー)いつ何を変えたかを追記型ログに残す
    this.shapes.observeDeep((events, txn) => {
      if (txn.origin === 'load') return
      const fromClient = isConn(txn.origin)
      const user = isConn(txn.origin) ? txn.origin.user.name : isServerOrigin(txn.origin) ? txn.origin.user : 'server'
      const entries: HistoryEntry[] = []
      const ts = Date.now()
      for (const ev of events) {
        if (ev.target === this.shapes) {
          ev.changes.keys.forEach((change, shapeId) => {
            if (change.action === 'add') {
              const m = this.shapes.get(shapeId)
              const json = (m?.toJSON() ?? {}) as Record<string, unknown>
              entries.push({ ts, user, shapeId, shapeType: json['type'] as Shape['type'], action: 'create', fields: json, no: json['no'] as string | undefined })
            } else if (change.action === 'delete') {
              const old = change.oldValue as Y.Map<unknown> | undefined
              const json = (old && typeof old.toJSON === 'function' ? old.toJSON() : {}) as Record<string, unknown>
              // 消された Y.Map は toJSON が空。受付に紐付いたカードは、最後に見た中身を残す(監査のため)
              const kept = this.linkedJson.get(shapeId)
              entries.push({ ts, user, shapeId, shapeType: (kept?.['type'] ?? json['type']) as Shape['type'], action: 'delete', fields: kept ?? {}, no: (kept?.['no'] ?? json['no']) as string | undefined })
            }
          })
        } else if (ev.target instanceof Y.Map && ev.target.parent === this.shapes) {
          const m = ev.target as Y.Map<unknown>
          const shapeId = [...this.shapes.entries()].find(([, v]) => v === m)?.[0]
          if (!shapeId) continue
          const fields: Record<string, unknown> = {}
          const guarded = fromClient && isRequestCard(m)
          ev.changes.keys.forEach((_c, key) => {
            if (key === 'updatedAt' || key === 'by') return
            // クライアントが守る欄に書いても、サーバーが戻す(効かない書込)。その人の変更として履歴・通知に載せない
            if (guarded && (PROTECTED_CARD_FIELDS as readonly string[]).includes(key)) return
            fields[key] = m.get(key)
          })
          if (Object.keys(fields).length === 0) continue
          entries.push({ ts, user, shapeId, shapeType: m.get('type') as Shape['type'], action: 'update', fields, no: m.get('no') as string | undefined })
        }
      }
      if (entries.length) void this.appendLog(entries)
    })
    this.awareness.on(
      'update',
      ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
        const changed = [...added, ...updated, ...removed]
        if (origin instanceof Object && 'controlled' in origin) {
          const c = origin as Conn
          added.forEach((id) => c.controlled.add(id))
          removed.forEach((id) => c.controlled.delete(id))
        }
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, MSG_AWARENESS)
        encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed))
        this.broadcast(encoding.toUint8Array(enc), null)
      }
    )
  }

  /**
   * 保存データを読む。読めなければ壊れた物を .corrupt-<時刻> に写し(元のファイルは書き換えない)、直前の良い控え(.yjs.bak)から開く。
   * 控えも無い・読めないときは RoomLoadError を投げる(空の部屋として開くと、最初の編集で空の状態が上書き保存されるため)。
   * 返り値は、控えから戻したときだけその印
   */
  async load(): Promise<{ reason: string; quarantine: string } | null> {
    // 読めない(使用中・権限)ことと、読めたが壊れていることを分ける。読めないだけなら、壊れた扱い(写し・控えからの復旧)にはしない:
    // 一時の失敗で、良い .yjs を古い控えで置き換えてしまわないため。使用中の一時の失敗は短く待って再試行する。
    // 「まだ無い」は ENOENT のときだけ(existsSync は EPERM などでも false になり、空の部屋で開いて良い .yjs を上書きしてしまう)
    let bytes: Uint8Array | null
    try {
      bytes = await readFileIfExists(this.file)
    } catch (err) {
      console.error(`[room] unreadable ${this.id}`, err)
      throw new RoomLoadError(errKind(err), '', true)
    }
    if (bytes === null) return null
    let reason: string
    try {
      checkUpdate(bytes)
      Y.applyUpdate(this.doc, bytes, 'load')
      await this.refreshBackup()
      return null
    } catch (err) {
      reason = errKind(err)
      console.error(`[room] load failed ${this.id}`, err)
    }
    let quarantine = ''
    try {
      // 写しの名前は中身の印(同じ壊れたファイルなら再起動しても同じ名前 = 増やさない)
      quarantine = `${this.id}.yjs.corrupt-${createHash('sha1').update(bytes).digest('hex').slice(0, 12)}`
      const copy = join(dirname(this.file), quarantine)
      // すでにある写しは、大きさが合うときだけ受け入れる(前回、写しの途中で止まった物を完全な写しとして扱わない)
      const have = await stat(copy).then((s) => s.size, () => -1)
      if (have !== bytes.length) await atomicWrite(copy, bytes)
    } catch (err) {
      quarantine = ''
      console.error(`[room] quarantine failed ${this.id}`, err)
    }
    let bak: Uint8Array | null
    try {
      bak = await readFileIfExists(`${this.file}.bak`)
    } catch (err) {
      // 控えを読めなかっただけ(一時の失敗が続く)。控えが無いと決めつけず、あとでやり直す
      console.error(`[room] backup unreadable ${this.id}`, err)
      throw new RoomLoadError(`${reason} / 控えを読めません: ${errKind(err)}`, quarantine, true)
    }
    if (bak !== null) {
      try {
        checkUpdate(bak)
        Y.applyUpdate(this.doc, bak, 'load')
        console.error(`[room] recovered ${this.id} from backup`)
        return { reason, quarantine }
      } catch (err) {
        reason += ` / 控えも壊れています: ${errKind(err)}`
        console.error(`[room] backup corrupt ${this.id}`, err)
      }
    }
    throw new RoomLoadError(reason, quarantine)
  }

  private lastBackupAt = 0
  /** 保存の失敗の回数(起動から)と、直近の保存が失敗したままか(/api/health の degraded) */
  persistFailures = 0
  persistFailing = false
  /** いま読めた(または書き終えた)`.yjs` を控えにする。控えの更新に失敗しても保存は続ける */
  private async refreshBackup(): Promise<void> {
    try {
      await atomicCopy(this.file, `${this.file}.bak`)
      this.lastBackupAt = Date.now()
    } catch (err) {
      console.error(`[room] backup failed ${this.id}`, err)
    }
  }

  get shapes(): Y.Map<Y.Map<unknown>> {
    return this.doc.getMap('shapes') as Y.Map<Y.Map<unknown>>
  }

  listShapes(): Shape[] {
    const out: Shape[] = []
    this.shapes.forEach((m) => {
      const s = normalizeShape(m.toJSON() as Record<string, unknown>)
      if (s) out.push(s)
    })
    return out
  }

  /** gembaseId のある依頼カード(id と同期の状態)。生の値だけ見る(図形を JSON にしない) */
  linkedCards(): Array<{ id: string; syncState: string }> {
    const out: Array<{ id: string; syncState: string }> = []
    this.shapes.forEach((m, id) => {
      if (isRequestCard(m) && m.get('gembaseId')) out.push({ id, syncState: String(m.get('syncState') ?? '') })
    })
    return out
  }

  /** gembaseId が空の依頼カードの id(受付を作る候補)。クライアントの更新のたびに呼ばれるので、図形を JSON にせず生の値だけ見る */
  unlinkedCardIds(): string[] {
    const out: string[] = []
    this.shapes.forEach((m, id) => {
      if (isRequestCard(m) && !m.get('gembaseId')) out.push(id)
    })
    return out
  }

  /**
   * サーバーがカードの欄を書く(守る欄も書ける唯一の道)。全接続者に同期される。
   * 値の変わらない欄は書かない。カードが無い(消された)・依頼カードでないときは false
   */
  setServerFields(shapeId: string, patch: Partial<RequestCardShape>, user = 'system'): boolean {
    const m = this.shapes.get(shapeId)
    if (!isRequestCard(m)) return false
    const changed = Object.entries(patch).filter(([k, v]) => m.get(k) !== v)
    if (changed.length === 0) return true
    this.doc.transact(() => {
      for (const [k, v] of changed) m.set(k, v)
    }, { server: true, user } satisfies ServerOrigin)
    return true
  }

  /**
   * 依頼フォームの提出の覚え(submissionId → 作ったカードの id)。Doc の別の Map に置くので、保存され、再起動のあとでも再送を見分けられる。
   * キーは「提出した人:submissionId」(submissionId に : は入らないので、別の人の提出と取り違えない)。カードが消えていれば無いものとして扱う
   */
  private get submissions(): Y.Map<{ cardId: string; at: number }> {
    return this.doc.getMap('submissions') as Y.Map<{ cardId: string; at: number }>
  }

  submissionCard(key: string): string | undefined {
    const cardId = this.submissions.get(key)?.cardId
    return cardId && this.shapes.has(cardId) ? cardId : undefined
  }

  noteSubmission(key: string, cardId: string, now: number): void {
    this.doc.transact(() => {
      this.submissions.set(key, { cardId, at: now })
      // 古い覚えは捨てる(再送は数分のうちに来る。1 週間で十分)
      for (const [k, v] of [...this.submissions.entries()]) if (now - v.at > SUBMISSION_KEEP_MS) this.submissions.delete(k)
    }, { server: true, user: 'system', internal: true } satisfies ServerOrigin)
  }

  /** そのカードを最後に書いたクライアントのセッション(作成の資格に使う)。分からなければ undefined */
  writerSid(shapeId: string): string | undefined {
    return this.shadow.get(shapeId)?.sid || undefined
  }

  /**
   * 「gembase へ送る」: 止めていたカード(sendHeld)を送れるようにする。押した人が作った人になる(その人のセッションで送る)。
   * 止めていないカード・依頼カードでないときは false。中身の検査は呼び手(routes/rooms.ts)がする
   */
  releaseHold(shapeId: string, user: SessionUser): boolean {
    const m = this.shapes.get(shapeId)
    if (!isRequestCard(m) || m.get('sendHeld') !== true || m.get('gembaseId')) return false
    this.setServerFields(shapeId, { sendHeld: false, syncState: '送信待ち', syncError: '' }, user.name)
    this.noteWriter(shapeId, user.sid)
    return true
  }

  /** サーバーがカードを作ったとき、作った人のセッションを覚える(依頼フォーム) */
  noteWriter(shapeId: string, sid: string): void {
    const s = this.shadow.get(shapeId)
    if (s) s.sid = sid
  }

  // ---- 守る欄のガード --------------------------------------------------------
  private onShapesChanged(events: Array<Y.YEvent<any>>, txn: Y.Transaction): void {
    const ids = new Set<string>()
    for (const ev of events) {
      if (ev.target === this.shapes) {
        for (const id of ev.changes.keys.keys()) ids.add(id)
      } else {
        const first = ev.path[0]
        if (typeof first === 'string') ids.add(first)
      }
    }
    if (ids.size === 0) return
    for (const id of ids) {
      const m = this.shapes.get(id)
      if (isRequestCard(m) && m.get('gembaseId')) this.linkedJson.set(id, m.toJSON() as Record<string, unknown>)
      else if (m) this.linkedJson.delete(id)
    }
    if (isConn(txn.origin)) {
      this.guardClientChanges(ids, txn.origin)
      return
    }
    this.trustServerChanges(ids)
    if (isServerOrigin(txn.origin) && txn.origin.internal) return
    const cards = [...ids].filter((id) => isRequestCard(this.shapes.get(id)))
    if (cards.length === 0) return
    try {
      this.onServerChange?.(cards)
    } catch (err) {
      console.error(`[room] onServerChange failed ${this.id}`, err)
    }
  }

  /** サーバー起点・load の変更はそのまま信じ、影の索引を今の値に合わせる(消えたカード・依頼カードでなくなった図形は外す) */
  private trustServerChanges(ids: Iterable<string>): void {
    for (const id of ids) {
      const m = this.shapes.get(id)
      if (isRequestCard(m)) {
        this.shadow.set(id, { values: readProtected(m), sid: this.shadow.get(id)?.sid ?? '' })
        this.relinkable.delete(id)
      } else {
        this.shadow.delete(id)
        this.linkedJson.delete(id)
      }
    }
  }

  /**
   * クライアント起点の変更の検査。
   * 影の索引に無い依頼カード(新しく現れた: 作成・複製・貼り付け・雛形・CSV・番号付きのままの持ち込み)は、守る欄を既定値にし、
   * 作った人(createdBy)をその接続の利用者にして、送らずに止める(sendHeld・下書き。人が「gembase へ送る」を押すまで送らない)。
   * 影の索引にあるカードは、守る欄が最後のサーバー値と違えば戻す。戻しはサーバー起点の更新で行う
   */
  private guardClientChanges(ids: Iterable<string>, conn: Conn): void {
    const fixes: Array<[Y.Map<unknown>, Array<[string, unknown]>]> = []
    /** 図形ごと消された、受付に紐付いた依頼カード(archived で戻す) */
    const restores: Array<[string, Record<string, unknown>, ProtectedValues]> = []
    for (const id of ids) {
      const m = this.shapes.get(id)
      if (!isRequestCard(m)) {
        const known = this.shadow.get(id)
        const kept = this.linkedJson.get(id)
        // 依頼カードは物理削除させない(履歴・一覧に残す。受付は gembase に残り、読み戻しでカードが戻ることも無い)。消された物は archived で戻す。
        // 影の索引は残す(戻したあとも、守る欄の最後のサーバー値と、現れた順を保つ)
        if (!m && known?.values.gembaseId && kept) {
          restores.push([id, kept, known.values])
          continue
        }
        if (known?.values.gembaseId) this.relinkable.set(id, known.values.createdBy)
        this.shadow.delete(id)
        continue
      }
      this.touched.set(id, conn.user)
      const known = this.shadow.get(id)
      // 新しく現れたカードは送らずに止める。前に受付に紐付いていた同じ id(取り消しで戻った)だけは、今までどおり送って紐付け直す
      let want = known?.values
      if (!want) {
        const author = this.relinkable.get(id)
        want = this.relinkable.delete(id) ? { ...PROTECTED_DEFAULTS, createdBy: author! } : { ...HELD_DEFAULTS, createdBy: conn.user.name }
      }
      const now = readProtected(m)
      const diff = PROTECTED_CARD_FIELDS.filter((k) => now[k] !== want[k]).map((k) => [k, want[k]] as [string, unknown])
      if (known) known.sid = conn.user.sid
      else this.shadow.set(id, { values: { ...want }, sid: conn.user.sid })
      if (diff.length > 0) fixes.push([m, diff])
    }
    if (fixes.length > 0) {
      // 観測の最中の transact は、いまの更新のまとまりが終わったあとに続けて走る(その更新を受けた他の接続者には、そのあとで戻しが届く)
      this.doc.transact(() => {
        for (const [m, diff] of fixes) for (const [k, v] of diff) m.set(k, v)
      }, { server: true, user: 'system', internal: true } satisfies ServerOrigin)
    }
    if (restores.length > 0) {
      // internal にしない: サーバー起点の変更として onServerChange に届く(archived を見たことにする。自動アーカイブと同じ)
      this.doc.transact(() => {
        for (const [id, kept, values] of restores) {
          const restored = new Y.Map<unknown>()
          this.shapes.set(id, restored)
          for (const [k, v] of Object.entries({ ...kept, ...values, archived: true, updatedAt: Date.now() })) restored.set(k, v)
        }
      }, { server: true, user: 'system' } satisfies ServerOrigin)
    }
  }

  /** 更新のまとまりが終わったあと: 同じ gembaseId を持つカードの後から現れた方を空にし、触られたカードを onClientUpdate へ渡す */
  private flushClientTouches(): void {
    if (this.touched.size === 0) return
    const touched = this.touched
    this.touched = new Map()
    this.clearDuplicateLinks()
    const bySid = new Map<string, { user: SessionUser; ids: string[] }>()
    for (const [id, user] of touched) {
      if (!isRequestCard(this.shapes.get(id))) continue
      const g = bySid.get(user.sid) ?? { user, ids: [] }
      g.ids.push(id)
      bySid.set(user.sid, g)
    }
    for (const g of bySid.values()) {
      try {
        this.onClientUpdate?.(g.ids, g.user)
      } catch (err) {
        console.error(`[room] onClientUpdate failed ${this.id}`, err)
      }
    }
  }

  /** 1 つの受付を 2 枚のカードが指さないようにする。影の索引の並び(現れた順)で先のカードを残し、後のカードの守る欄を既定値に戻して止める */
  private clearDuplicateLinks(): void {
    const owner = new Set<string>()
    const later: Y.Map<unknown>[] = []
    for (const id of this.shadow.keys()) {
      const m = this.shapes.get(id)
      const gid = m ? String(m.get('gembaseId') ?? '') : ''
      if (!m || gid === '') continue
      if (owner.has(gid)) later.push(m)
      else owner.add(gid)
    }
    if (later.length === 0) return
    this.doc.transact(() => {
      // 作った人は受付との結びつきではないので、残す
      for (const m of later) for (const k of PROTECTED_CARD_FIELDS) if (k !== 'createdBy') m.set(k, HELD_DEFAULTS[k])
    }, { server: true, user: 'system', internal: true } satisfies ServerOrigin)
  }

  private logQueue: Promise<void> = Promise.resolve()
  private logWrites = 0
  static LOG_MAX_BYTES = 5 * 1024 * 1024
  static LOG_GENERATIONS = 5
  private appendLog(entries: HistoryEntry[]): Promise<void> {
    const text = entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
    this.logQueue = this.logQueue
      .then(async () => {
        await this.writeGate?.()
        await appendFile(this.logFile, text)
        // 100 回に 1 回だけサイズを確認してローテーション
        if (++this.logWrites % 100 === 0) await rotateLog(this.logFile, Room.LOG_MAX_BYTES, Room.LOG_GENERATIONS)
      })
      .catch((err) => console.error('[room] log failed', err))
    return this.logQueue
  }

  /** 追記待ちの履歴をすべて書き終えるまで待つ(閉じる前に) */
  flushLog(): Promise<void> {
    return this.logQueue
  }

  /** 履歴を新しい順に返す。ローテーション済みの世代も遡って読む */
  async history(shapeId?: string, limit = 200): Promise<HistoryEntry[]> {
    await this.logQueue
    const out: HistoryEntry[] = []
    const files = [this.logFile, ...Array.from({ length: Room.LOG_GENERATIONS }, (_, i) => rotatedName(this.logFile, i + 1))]
    for (const f of files) {
      if (out.length >= limit) break
      if (!existsSync(f)) continue
      const lines = (await readFile(f, 'utf8')).split('\n').filter(Boolean)
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        try {
          const e = JSON.parse(lines[i]!) as HistoryEntry
          if (!shapeId || e.shapeId === shapeId) out.push(e)
        } catch {
          /* 壊れた行は飛ばす */
        }
      }
    }
    return out
  }

  /**
   * 完了・取消になってから days 日以上経ったカードをアーカイブする。返り値は件数。
   * 数え始めは closedAt(読み戻しが 完了・取消 を見た時刻)。closedAt が 0 のカード(古い保存データなど)は外さない
   */
  autoArchive(days: number, now = Date.now()): number {
    const limit = now - days * 86400_000
    const targets: string[] = []
    this.shapes.forEach((m, id) => {
      if (m.get('type') !== 'request-card' || m.get('archived')) return
      if (!CLOSED_STATUSES.includes(m.get('status') as never)) return
      const closedAt = Number(m.get('closedAt') ?? 0)
      if (closedAt > 0 && closedAt < limit) targets.push(id)
    })
    if (targets.length) {
      this.doc.transact(() => {
        for (const id of targets) this.shapes.get(id)?.set('archived', true)
      }, { server: true, user: 'system' } satisfies ServerOrigin)
    }
    return targets.length
  }

  // ---- 版(スナップショット): 名前を付けて保存し、後で復元できる ----------------
  private get snapDir(): string {
    return this.file.replace(/\.yjs$/, '.versions')
  }
  /** 版の一覧(新しい順)。壊れた版の 1 件で全体を落とさない(その 1 件は飛ばし、警告に名前だけ出す) */
  async listVersions(): Promise<VersionInfo[]> {
    if (!existsSync(this.snapDir)) return []
    const files = (await readdir(this.snapDir)).filter((f) => f.endsWith('.json'))
    const read = await Promise.all(
      files.map(async (f): Promise<VersionInfo | null> => {
        try {
          const info = JSON.parse(await readFile(join(this.snapDir, f), 'utf8')) as Partial<VersionInfo> | null
          if (info && typeof info.id === 'string' && typeof info.ts === 'number') return info as VersionInfo
        } catch {
          /* 下で飛ばす */
        }
        console.warn(`[room] 壊れた版を飛ばしました ${this.id} ${f}`)
        return null
      })
    )
    return read.filter((v): v is VersionInfo => v !== null).sort((a, b) => b.ts - a.ts)
  }
  /** 版が在るか(id の形が正しく、保存データのファイルがある) */
  hasVersion(id: string): boolean {
    return /^v_[a-z0-9]+$/.test(id) && existsSync(join(this.snapDir, `${id}.yjs`))
  }
  /**
   * 版を保存する。auto は復元の前の自動保存。keepId の版は上限の掃除で消さない(いま復元しようとしている版)。
   * 上限(MAX_VERSIONS)を超えたら、古い自動保存から消す。名前を付けた版は上限では消さない(消すのは利用者の削除だけ)。いま保存した版も消さない
   */
  async saveVersion(name: string, by: string, opts: { keepId?: string; auto?: boolean } = {}): Promise<VersionInfo> {
    await mkdir(this.snapDir, { recursive: true })
    const id = `v_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const info: VersionInfo = { id, name: name || new Date().toLocaleString('ja-JP'), by, ts: Date.now(), shapes: this.shapes.size, ...(opts.auto ? { auto: true } : {}) }
    await atomicWrite(join(this.snapDir, `${id}.yjs`), Y.encodeStateAsUpdate(this.doc))
    await atomicWrite(join(this.snapDir, `${id}.json`), JSON.stringify(info))
    try {
      const all = await this.listVersions()
      const excess = all.length - MAX_VERSIONS
      if (excess > 0) {
        const autos = all.filter((v) => isAutoVersion(v) && v.id !== opts.keepId && v.id !== id).reverse() // 古い順
        for (const old of autos.slice(0, excess)) await this.deleteVersion(old.id)
      }
      await this.pruneBrokenVersions()
    } catch (err) {
      console.error(`[room] 古い版の削除に失敗 ${this.id}`, err)
    }
    return info
  }
  /** 読めない版の JSON(一覧が飛ばす物)は、30 日より古ければ、その版の保存データごと消す(最近の物は、直す余地を残して置く) */
  private async pruneBrokenVersions(now = Date.now()): Promise<void> {
    if (!existsSync(this.snapDir)) return
    for (const f of (await readdir(this.snapDir)).filter((n) => n.endsWith('.json'))) {
      const path = join(this.snapDir, f)
      // 読めなかった(使用中・権限の一時の拒否が続く・そのほか)ことは「壊れている」ではない。名前つきの良い版を消さないよう、飛ばす。
      // 消すのは、読めたうえで JSON として壊れている・形が違う物だけ(R6-110)
      let bytes: Uint8Array | null
      try {
        bytes = await readFileIfExists(path)
      } catch {
        continue
      }
      if (bytes === null) continue // 調べている間に消えた
      try {
        const info = JSON.parse(Buffer.from(bytes).toString('utf8')) as Partial<VersionInfo> | null
        if (info && typeof info.id === 'string' && typeof info.ts === 'number') continue
      } catch {
        /* 読めたが JSON として壊れている */
      }
      try {
        if (now - (await stat(path)).mtimeMs <= BROKEN_VERSION_KEEP_MS) continue
        await rm(path, { force: true })
        await rm(path.replace(/\.json$/, '.yjs'), { force: true })
        console.warn(`[room] 30 日を過ぎた壊れた版を消しました ${this.id} ${f}`)
      } catch (err) {
        // 調べている間に消えた(別の掃除・手で消した)ファイルは飛ばす。ほかの失敗も、あとのファイルの掃除を止めない
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[room] 壊れた版の掃除に失敗 ${this.id} ${f}`, err)
      }
    }
  }
  /** 版の内容で図形・ページ・コメントを置き換える(全接続者に同期される) */
  async restoreVersion(id: string, by: string): Promise<boolean> {
    const file = join(this.snapDir, `${id}.yjs`)
    if (!/^v_[a-z0-9]+$/.test(id) || !existsSync(file)) return false
    const tmp = new Y.Doc()
    Y.applyUpdate(tmp, new Uint8Array(await readFile(file)))
    const src = {
      shapes: tmp.getMap('shapes').toJSON() as Record<string, Record<string, unknown>>,
      pages: tmp.getMap('pages').toJSON() as Record<string, unknown>,
      comments: tmp.getMap('comments').toJSON() as Record<string, Record<string, unknown>>
    }
    this.doc.transact(() => {
      for (const [name, data] of [['shapes', src.shapes], ['comments', src.comments]] as const) {
        const map = this.doc.getMap(name) as Y.Map<Y.Map<unknown>>
        for (const k of [...map.keys()]) map.delete(k)
        for (const [k, v] of Object.entries(data)) {
          const m = new Y.Map<unknown>()
          for (const [kk, vv] of Object.entries(v)) m.set(kk, vv)
          map.set(k, m)
        }
      }
      const pages = this.doc.getMap('pages')
      for (const k of [...pages.keys()]) pages.delete(k)
      for (const [k, v] of Object.entries(src.pages)) pages.set(k, v)
    }, { server: true, user: by } satisfies ServerOrigin)
    tmp.destroy()
    try {
      this.onRestored?.()
    } catch (err) {
      console.error(`[room] onRestored failed ${this.id}`, err)
    }
    return true
  }
  async deleteVersion(id: string): Promise<boolean> {
    if (!/^v_[a-z0-9]+$/.test(id)) return false
    const { rm } = await import('node:fs/promises')
    await rm(join(this.snapDir, `${id}.yjs`), { force: true })
    await rm(join(this.snapDir, `${id}.json`), { force: true })
    return true
  }

  getCard(shapeId: string): RequestCardShape | null {
    const m = this.shapes.get(shapeId)
    if (!m || m.get('type') !== 'request-card') return null
    const s = normalizeShape(m.toJSON() as Record<string, unknown>)
    return s && s.type === 'request-card' ? s : null
  }

  /** サーバー側で図形を作る(依頼フォームなど)。z は最前面 */
  putShape(shape: Shape, user: string): void {
    this.doc.transact(() => {
      const m = new Y.Map<unknown>()
      for (const [k, v] of Object.entries(shape)) m.set(k, v)
      this.shapes.set(shape.id, m)
    }, { server: true, user } satisfies ServerOrigin)
  }

  maxZ(): number {
    let z = 0
    this.shapes.forEach((m) => (z = Math.max(z, Number(m.get('z') ?? 0))))
    return z
  }

  connect(ws: WebSocket, user: SessionUser, readonly: boolean): void {
    const conn: Conn = { ws, readonly, user, controlled: new Set() }
    this.conns.add(conn)
    ws.binaryType = 'arraybuffer'

    ws.on('message', (data: ArrayBuffer | Buffer) => {
      try {
        this.onMessage(conn, new Uint8Array(data as ArrayBuffer))
      } catch (err) {
        console.error(`[room] bad message from ${user.name}`, err)
      }
    })
    const close = () => {
      if (!this.conns.has(conn)) return
      this.conns.delete(conn)
      awarenessProtocol.removeAwarenessStates(this.awareness, [...conn.controlled], null)
      if (this.conns.size === 0) void this.persist()
    }
    ws.on('close', close)
    ws.on('error', close)

    // 初回: sync step1 と現在の awareness を送る
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MSG_SYNC)
    syncProtocol.writeSyncStep1(enc, this.doc)
    this.send(conn, encoding.toUint8Array(enc))
    const states = this.awareness.getStates()
    if (states.size > 0) {
      const e2 = encoding.createEncoder()
      encoding.writeVarUint(e2, MSG_AWARENESS)
      encoding.writeVarUint8Array(e2, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...states.keys()]))
      this.send(conn, encoding.toUint8Array(e2))
    }
  }

  private onMessage(conn: Conn, data: Uint8Array): void {
    // 閉じると決めた接続(役が下がった・セッションが終わった)の通は、何も適用しない。ws は close() を呼んだ時点で OPEN でなくなるが、
    // 相手が閉じる知らせを読まないと、閉じ切るまで(約 30 秒)通は届き続ける(③-A09)
    if (conn.ws.readyState !== conn.ws.OPEN) return
    const dec = decoding.createDecoder(data)
    const type = decoding.readVarUint(dec)
    if (type === MSG_SYNC) {
      const syncType = decoding.readVarUint(dec)
      if (syncType === syncProtocol.messageYjsSyncStep1) {
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, MSG_SYNC)
        syncProtocol.writeSyncStep2(enc, this.doc, decoding.readVarUint8Array(dec))
        this.send(conn, encoding.toUint8Array(enc))
      } else if (!conn.readonly) {
        // step2 も update も「更新を適用」で同じ
        Y.applyUpdate(this.doc, decoding.readVarUint8Array(dec), conn)
      }
    } else if (type === MSG_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(dec), conn)
    }
  }

  private send(conn: Conn, data: Uint8Array): void {
    if (conn.ws.readyState !== conn.ws.OPEN) return
    conn.ws.send(data, (err) => err && console.error('[room] send failed', err))
  }

  private broadcast(data: Uint8Array, except: unknown): void {
    for (const c of this.conns) if (c !== except) this.send(c, data)
  }

  private schedulePersist(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.persist()
    }, PERSIST_DELAY_MS)
  }

  /**
   * 保存は 1 つずつ(タイマーの保存と、閉じるときの保存・バックアップ前の保存が、同じファイルへ同時に rename しない)。
   * 保存が走っている間に来た要求は、まだ始まっていない 1 本の待ちにまとめる。その 1 本は始まる時に最新の状態を書く
   */
  private persistChain: Promise<void> = Promise.resolve()
  private persistQueued: Promise<void> | null = null

  persist(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.persistQueued) return this.persistQueued
    const run = this.persistChain.then(() => {
      this.persistQueued = null
      return this.persistNow()
    })
    this.persistQueued = run
    this.persistChain = run
    return run
  }

  private async persistNow(): Promise<void> {
    try {
      await this.writeGate?.() // バックアップがコピーしている間は待つ(待ったあとの最新の状態を書く)
      await atomicWrite(this.file, Y.encodeStateAsUpdate(this.doc))
      this.persistFailing = false
      if (Date.now() - this.lastBackupAt >= BACKUP_INTERVAL_MS) await this.refreshBackup()
    } catch (err) {
      this.persistFailures++
      this.persistFailing = true
      console.error(`[room] persist failed ${this.id}`, err)
    }
  }

  destroy(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.awareness.destroy()
    this.doc.destroy()
  }
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** ボード(ルーム)の生成・読込・永続化を担当 */
export class RoomManager {
  private readonly live = new Map<string, Room>()
  /** 読込中のルーム。同じ id を同時に 2 回開いて別々の Room ができるのを防ぐ */
  private readonly opening = new Map<string, Promise<Room | null>>()
  /** 読み込めず、開かなかった部屋(再起動までそのまま。壊れた物の写しを増やさない)と、控えから戻した部屋 */
  private readonly failed = new Map<string, RoomIssue>()
  private readonly recovered = new Map<string, RoomIssue>()
  /** 読めなかっただけ(壊れではない)の部屋を、やり直してよい時刻 */
  private readonly retryAt = new Map<string, number>()
  /** 読めなかった部屋を開き直すまでの待ち(ミリ秒。試験で変える) */
  retryAfterMs = 30_000
  /** クライアントの更新・依頼フォームの投入で依頼カードが変わったときに呼ばれる(gembase への送信用)。shapeIds は依頼カードだけ */
  onClientUpdate: ((roomId: string, shapeIds: string[], user: SessionUser, room: Room) => void) | null = null
  /** 版の復元が終わったときに呼ばれる(復元で古くなった値を gembase から読み直す) */
  onRestored: ((roomId: string) => void) | null = null
  /** ルームを読み込み終えたときに呼ばれる(gembase との比べる元を、保存済みの値から用意する) */
  onOpen: ((room: Room) => void) | null = null
  /** サーバー起点・load の変更で依頼カードが変わったときに呼ばれる(Room.onServerChange と同じ。部屋の id と Room つき) */
  onServerChange: ((roomId: string, shapeIds: string[], room: Room) => void) | null = null

  /** バックアップの静止中の門。張られている間、開いている部屋の保存(.yjs・履歴)は解けるまで待つ */
  private gate: Promise<void> | null = null
  private openGate: (() => void) | null = null
  /** 停止中(closeAll)。静止の門で待たない(停止の猶予は短い。最後の保存が最長 60 秒の静止に引っかかると、最後の編集が失われる) */
  private closing = false

  constructor(private readonly dir: string) {}

  /**
   * バックアップ用の静止。開いている部屋の履歴と .yjs を保存し終えてから、解く関数を返すまで書込を止める(部屋の中身は止めない。メモリ上では普通に動き、解けたあとに保存される)。
   * 返った関数で解く。解き忘れても MAX_QUIESCE_MS で解ける。同時に 2 つは張らず、先の静止が解けるのを待つ
   */
  async quiesce(): Promise<() => void> {
    if (this.closing) return () => undefined
    while (this.gate) await this.gate
    if (this.closing) return () => undefined
    await Promise.all(
      [...this.live.values()].map(async (r) => {
        await r.flushLog()
        await r.persist()
      })
    )
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    this.gate = gate
    const timer = setTimeout(() => release(), MAX_QUIESCE_MS)
    timer.unref()
    const release = (): void => {
      clearTimeout(timer)
      if (this.gate === gate) {
        this.gate = null
        this.openGate = null
      }
      open()
    }
    this.openGate = release
    return release
  }

  async init(): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    // 前の起動が書込の途中で止まって取り残した一時ファイルを片付ける
    const swept = await sweepTemp(this.dir)
    if (swept > 0) console.log(`[room] 取り残された一時ファイルを ${swept} 個消しました`)
    if ((await this.list()).length === 0) {
      for (const name of DEFAULT_ROOMS) await this.create(name)
    }
  }

  async list(): Promise<RoomMeta[]> {
    const files = (await readdir(this.dir)).filter((f) => f.endsWith('.meta.json'))
    const metas = await Promise.all(
      files.map(async (f) => JSON.parse(await readFile(join(this.dir, f), 'utf8')) as RoomMeta)
    )
    return metas.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  async create(name: string): Promise<RoomMeta> {
    const id = `b_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const meta: RoomMeta = { id, name, createdAt: new Date().toISOString() }
    await atomicWrite(join(this.dir, `${id}.meta.json`), JSON.stringify(meta, null, 2))
    return meta
  }

  async meta(id: string): Promise<RoomMeta | null> {
    if (!ROOM_ID.test(id)) return null
    try {
      return JSON.parse(await readFile(join(this.dir, `${id}.meta.json`), 'utf8')) as RoomMeta
    } catch {
      return null
    }
  }

  /** ルームを開く(メタが無い id は開かない)。メモリ上に無ければファイルから読む */
  async get(id: string): Promise<Room | null> {
    const existing = this.live.get(id)
    if (existing) return existing
    if (this.failed.has(id)) {
      // 壊れていた部屋は再起動まで開かない。読めなかっただけの部屋は、待ちを過ぎたら開き直す
      const at = this.retryAt.get(id)
      if (at === undefined || Date.now() < at) return null
      this.failed.delete(id)
      this.retryAt.delete(id)
    }
    const pending = this.opening.get(id)
    if (pending) return pending
    const opened = this.open(id).finally(() => this.opening.delete(id))
    this.opening.set(id, opened)
    return opened
  }

  private async open(id: string): Promise<Room | null> {
    if (!(await this.meta(id))) return null
    const room = new Room(id, join(this.dir, `${id}.yjs`), join(this.dir, `${id}.log.jsonl`))
    room.onClientUpdate = (shapeIds, user) => this.onClientUpdate?.(id, shapeIds, user, room)
    room.onRestored = () => this.onRestored?.(id)
    room.onServerChange = (shapeIds) => this.onServerChange?.(id, shapeIds, room)
    room.writeGate = () => (this.closing ? null : this.gate)
    try {
      const recovered = await room.load()
      if (recovered) this.recovered.set(id, { id, at: new Date().toISOString(), kind: 'corrupt', ...recovered })
    } catch (err) {
      // 空の部屋として開かない(最初の編集で、壊れた物が空の状態に置き換わってしまう)。ファイルはそのまま残す
      room.destroy()
      const quarantine = err instanceof RoomLoadError ? err.quarantine : ''
      const unreadable = err instanceof RoomLoadError && err.unreadable
      this.failed.set(id, { id, at: new Date().toISOString(), reason: err instanceof RoomLoadError ? err.message : errKind(err), quarantine, kind: unreadable ? 'unreadable' : 'corrupt' })
      if (unreadable) this.retryAt.set(id, Date.now() + this.retryAfterMs)
      return null
    }
    this.live.set(id, room)
    try {
      this.onOpen?.(room)
    } catch (err) {
      console.error(`[room] onOpen failed ${id}`, err)
    }
    console.log(`[room] open ${id}`)
    return room
  }

  /** ボード上の依頼カードを平坦なレコードにして返す */
  async listRequests(id: string): Promise<RequestRecord[] | null> {
    const meta = await this.meta(id)
    const room = meta && (await this.get(id))
    if (!meta || !room) return null
    return room
      .listShapes()
      .filter((s): s is Extract<Shape, { type: 'request-card' }> => s.type === 'request-card')
      .map((s) => toRequestRecord(s, meta.name))
  }

  async history(id: string, shapeId?: string): Promise<HistoryEntry[] | null> {
    const room = await this.get(id)
    return room ? room.history(shapeId) : null
  }

  /**
   * 依頼フォームからの投入: カードを空いている場所に置き、添付画像を横に並べて紐付ける。
   * 位置は「受付グリッド」(左上から 4 列)に順に置く。
   */
  async createRequest(
    id: string,
    user: SessionUser,
    input: Partial<RequestCardShape>,
    images: Array<{ src: string; name: string; w: number; h: number }>,
    submissionId?: string
  ): Promise<RequestCardShape | null> {
    const room = await this.get(id)
    if (!room) return null
    // 同じ提出の再送(応答が途中で切れた・待っている間にもう一度押した)は、作り直さず同じカードを返す。
    // 調べてから覚えるまでの間に await を挟まない(同時に来た 2 本が両方作らない)
    const submissionKey = submissionId ? `${user.name}:${submissionId}` : undefined
    if (submissionKey) {
      const known = room.submissionCard(submissionKey)
      const existing = known ? room.getCard(known) : null
      if (existing) return existing
    }
    // 置き場所は「件数」ではなく、ボードに見えている依頼カード・画像の外接矩形を見て、空いている最初の升に決める
    // (途中のカードをアーカイブしたあとも、動かされたカードの上にも重ならない)。アーカイブしたカードは見えないので避けない
    const obstacles: Rect[] = room
      .listShapes()
      .filter((s) => (s.type === 'request-card' && !(s as RequestCardShape).archived) || s.type === 'image')
      .map((s) => ({ x: s.x, y: s.y, w: s.w, h: s.h }))
    let x = 0
    let y = 0
    // 障害物 1 つが塞ぐ升は限られるので、障害物の数 + 1 升目までに必ず空きがある。念のため上限も置く
    for (let index = 0; index <= Math.min(obstacles.length * 4 + 8, 100_000); index++) {
      x = 40 + (index % 4) * (CARD_W + 30)
      y = 40 + Math.floor(index / 4) * (CARD_H + 30)
      const cell = { x, y, w: CARD_W, h: CARD_H }
      if (!obstacles.some((o) => intersects(cell, o))) break
    }
    let z = room.maxZ() + 1
    const now = Date.now()
    const linkedShapeIds: string[] = []
    let ix = 40 + 4 * (CARD_W + 30) + 40
    for (const img of images) {
      const k = Math.min(1, 300 / Math.max(img.w, img.h, 1))
      const w = Math.max(1, Math.round(img.w * k))
      const h = Math.max(1, Math.round(img.h * k))
      // 画像は、カードの右の列から順に、先に置かれた物に重ならない位置へ(重なったら、その物の右へ送る)
      // 右へしか動かないので、同じ障害物に 2 度は当たらない(障害物の数で打ち切る)
      for (let n = 0, hit = obstacles.find((o) => intersects({ x: ix, y, w, h }, o)); hit && n <= obstacles.length; n++, hit = obstacles.find((o) => intersects({ x: ix, y, w, h }, o))) ix = hit.x + hit.w + 20
      const shape: Shape = {
        ...defaultsFor('image'),
        id: `s_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
        x: ix,
        y,
        w,
        h,
        z: z++,
        by: user.name,
        updatedAt: now,
        src: img.src,
        name: img.name
      } as Shape
      room.putShape(shape, user.name)
      linkedShapeIds.push(shape.id)
      obstacles.push({ x: ix, y, w, h })
      ix += w + 20
    }
    const card: RequestCardShape = {
      ...defaultsFor('request-card'),
      ...input,
      // 守る欄は入力で決めない(受付番号・状態は gembase へ送ったあとにサーバーが付ける)
      ...PROTECTED_DEFAULTS,
      type: 'request-card',
      id: `s_${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      x,
      y,
      z: z++,
      by: user.name,
      updatedAt: now,
      requester: input.requester || user.name,
      requestedAt: input.requestedAt || jstToday(now),
      linkedShapeIds,
      archived: false,
      createdBy: user.name
    } as RequestCardShape
    room.putShape(card, user.name)
    if (submissionKey) room.noteSubmission(submissionKey, card.id, now)
    // 作った人のセッションで gembase へ送る。番号はまだ付いていない(送信が終わると、サーバーがカードに書く)
    room.noteWriter(card.id, user.sid)
    this.onClientUpdate?.(id, [card.id], user, room)
    return card
  }

  /** 全ボードの自動アーカイブ。返り値は合計件数 */
  async autoArchiveAll(days: number): Promise<number> {
    let n = 0
    for (const meta of await this.list()) {
      const room = await this.get(meta.id)
      if (room) n += room.autoArchive(days)
    }
    return n
  }

  /**
   * 保存の状態(/api/health 用)。failed = 読めずに開かなかった部屋、recovered = 控えから戻した部屋、
   * persistFailures = 保存の失敗の回数(開いている部屋の合計)、persistFailing = いま保存に失敗している部屋がある
   */
  health(): { failed: RoomIssue[]; recovered: RoomIssue[]; persistFailures: number; persistFailing: boolean } {
    const rooms = [...this.live.values()]
    return {
      failed: [...this.failed.values()],
      recovered: [...this.recovered.values()],
      persistFailures: rooms.reduce((n, r) => n + r.persistFailures, 0),
      persistFailing: rooms.some((r) => r.persistFailing)
    }
  }

  /** 開いているルーム数(死活監視の表示用) */
  openCount(): number {
    return this.live.size
  }

  /** 全部屋を保存して閉じる。部屋ごとに並行して保存する(一時の失敗の再試行が部屋の数だけ続いて、停止の猶予を超えないように) */
  async closeAll(): Promise<void> {
    // バックアップの静止が張られていても、停止の保存は待たない。いま門で待っている保存も開ける。
    // 書込は一時ファイル+rename なので、コピー中のバックアップが見るのは古い版か新しい版のどちらかで、書きかけは見ない(rename の一時の失敗は再試行される)。
    // コピーが不揃いなら、そのバックアップは次の周期でやり直される
    this.closing = true
    this.openGate?.()
    await Promise.all(
      [...this.live.values()].map(async (r) => {
        await r.flushLog()
        await r.persist()
        r.destroy()
      })
    )
    this.live.clear()
  }
}
