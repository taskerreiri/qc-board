/**
 * ボード上の図形データの定義。クライアント(描画)とサーバー(同期・gembase)の両方から参照する。
 * Yjs の `shapes` マップに shapeId → Y.Map(この形の平坦なオブジェクト)で保持する。
 */
import { LEGACY_STATUS, type DisplayState, type IntakeState, type SyncState } from './vocab'

/** 終了扱いの表示(アーカイブ対象) */
export const CLOSED_STATUSES: readonly DisplayState[] = ['完了', '取消']
export const PRIORITIES = ['通常', '至急'] as const
export type Priority = (typeof PRIORITIES)[number]
export const RESULTS = ['未判定', '合格', '条件付合格', '不合格'] as const
export type InspectionResult = (typeof RESULTS)[number]

export type ShapeType =
  | 'draw'
  | 'text'
  | 'note'
  | 'arrow'
  | 'rect'
  | 'ellipse'
  | 'image'
  | 'frame'
  | 'table'
  | 'request-card'

export interface ShapeBase {
  id: string
  type: ShapeType
  x: number
  y: number
  w: number
  h: number
  rotation: number
  /** 重なり順(大きいほど手前) */
  z: number
  /** 最後に触った人(監査用) */
  by: string
  updatedAt: number
  /** 所属ページ(省略時は最初のページ) */
  page: string
  /** ロック中は移動・変形・削除できない */
  locked: boolean
  /** グループ id(同じ id の図形はまとめて選択・移動される) */
  groupId: string | null
}

export const DEFAULT_PAGE = 'p1'
export type TextAlign = 'left' | 'center' | 'right'

export interface DrawShape extends ShapeBase {
  type: 'draw'
  /** 図形座標系の点列 [x0,y0,x1,y1,...] */
  points: number[]
  color: string
  size: number
  /** 蛍光ペンは半透明 */
  opacity: number
}
export interface TextShape extends ShapeBase {
  type: 'text'
  text: string
  color: string
  fontSize: number
  bold: boolean
  italic: boolean
  underline: boolean
  align: TextAlign
}
export interface NoteShape extends ShapeBase {
  type: 'note'
  text: string
  color: string
  fontSize: number
  bold: boolean
  italic: boolean
  underline: boolean
  align: TextAlign
}
/** 矢印の端点を図形に吸着させる情報。nx/ny は図形内の相対位置(0〜1) */
export interface ArrowBinding {
  id: string
  nx: number
  ny: number
}
export type LineDash = 'solid' | 'dashed' | 'dotted'
export interface ArrowShape extends ShapeBase {
  type: 'arrow'
  /** 始点は (x,y)、終点は (x+dx, y+dy) */
  dx: number
  dy: number
  color: string
  size: number
  /** 吸着先(無ければ null)。吸着先が動くと端点が追従する */
  startBind: ArrowBinding | null
  endBind: ArrowBinding | null
  dash: LineDash
  /** 矢頭。両方 false なら直線 */
  headStart: boolean
  headEnd: boolean
}
export type GeoKind = 'rect' | 'rounded' | 'triangle' | 'diamond' | 'hexagon'
export const GEO_KINDS: Array<{ kind: GeoKind; label: string }> = [
  { kind: 'rect', label: '四角' },
  { kind: 'rounded', label: '角丸' },
  { kind: 'triangle', label: '三角' },
  { kind: 'diamond', label: 'ひし形' },
  { kind: 'hexagon', label: '六角' }
]
export interface RectShape extends ShapeBase {
  type: 'rect'
  kind: GeoKind
  color: string
  fill: string
  size: number
  dash: LineDash
  /** 図形の中に置く文字 */
  label: string
  fontSize: number
}
export interface EllipseShape extends ShapeBase {
  type: 'ellipse'
  color: string
  fill: string
  size: number
  dash: LineDash
  label: string
  fontSize: number
}
export interface ImageShape extends ShapeBase {
  type: 'image'
  src: string
  name: string
  /** 元画像のピクセル座標での切り抜き範囲。無ければ全体 */
  crop: { x: number; y: number; w: number; h: number } | null
}
/** 表: 行×列の文字セル。列幅・行高は個別に持つ(w/h はその合計) */
export interface TableShape extends ShapeBase {
  type: 'table'
  cells: string[][]
  colWidths: number[]
  rowHeights: number[]
  headerRow: boolean
  color: string
  fontSize: number
}
/** 区画: 名前付きの領域。動かすと中の図形も一緒に動く。常に背面 */
export interface FrameShape extends ShapeBase {
  type: 'frame'
  title: string
  color: string
}
export interface RequestCardShape extends ShapeBase {
  type: 'request-card'
  /** 受付番号(gembase が採番。例 20261116-001)。人が参照する主キー。古いカードの QC-YYYY-NNNN はそのまま残る */
  no: string
  title: string
  /** 依頼部門(gembase の requester_dept) */
  dept: string
  /** 工事名(gembase の project) */
  project: string
  /** 品番(gembase の items[0].target_id) */
  partNo: string
  /** 検査方法(INSP_METHODS のどれか) */
  inspMethod: string
  /** 溶接線番号(UT のとき必須) */
  weldNo: string
  lot: string
  qty: string
  /** 表示用の状態。受付と依頼の状態から丸めた結果で、ボードでは動かせない */
  status: DisplayState
  /** 依頼者名(カード作成時のユーザー名を自動記録) */
  requester: string
  /** 依頼日 YYYY-MM-DD */
  requestedAt: string
  /** 備考・検査項目のメモ */
  note: string
  /** 担当検査員 */
  assignee: string
  /** 希望納期 YYYY-MM-DD */
  dueDate: string
  priority: Priority
  /** 検査結果 */
  result: InspectionResult
  /** 測定値・所見など */
  resultNote: string
  judgedBy: string
  /** 判定日 YYYY-MM-DD */
  judgedAt: string
  /** ボードから外した(一覧・gembase には残る) */
  archived: boolean
  /** 紐付けた図面・写真(画像図形)の id */
  linkedShapeIds: string[]
  /** 机(別システム)の画面への URL。画面でリンクにするのは deskHref を通った物だけ */
  deskUrl: string
  /** gembase の受付レコード番号($id)。未送信は空文字 */
  gembaseId: string
  /** 最後に読んだ gembase の版($revision) */
  gembaseRevision: string
  /** gembase の受付の状態(要確認・確定・差戻し・取消)。未送信は空文字 */
  intakeState: IntakeState | ''
  /** gembase との同期の状態。空文字は同期済み */
  syncState: SyncState
  /** 同期に失敗した理由(画面に出す文) */
  syncError: string
  /** 受付が仕分けられた日時(gembase の受付の値の写し)。仕分け前は空。空でなければ両方向の欄はボードでは直せない(朝の画面で直す) */
  sortedAt: string
  /** 表示が 完了・取消 になった時刻(ミリ秒)。そうでなければ 0。自動アーカイブはここから数える */
  closedAt: number
  /** ボードで作った(クライアントから現れた)カード。人が「gembase へ送る」を押すまで gembase へ送らない */
  sendHeld: boolean
  /**
   * カードを作った人のユーザー名。作るときにサーバーが書き、あとから変わらない。依頼者が自分のカードを読めるかはこの欄で決める
   * (この欄を足す前のカードは空で、by で決める)
   */
  createdBy: string
}

/**
 * 依頼カードの守る欄。クライアントが書いてもサーバーが戻す(書けるのはサーバー起点の更新だけ)。
 * 値の出どころは gembase か、サーバーの判断(受付番号・受付の状態・同期の状態・検査の判定・作った人)
 */
export const PROTECTED_CARD_FIELDS = [
  'no',
  'gembaseId',
  'gembaseRevision',
  'status',
  'intakeState',
  'syncState',
  'syncError',
  'result',
  'resultNote',
  'judgedBy',
  'judgedAt',
  'sortedAt',
  'closedAt',
  'sendHeld',
  'createdBy'
] as const satisfies readonly (keyof RequestCardShape)[]
export type ProtectedCardField = (typeof PROTECTED_CARD_FIELDS)[number]

/** gembase の受付と写し合う欄(カードの欄名)。どの欄コードに写すかは server/src/gembase/mapping.ts だけが知る */
export const TWO_WAY_CARD_FIELDS = ['priority', 'project', 'dept', 'requester', 'dueDate', 'partNo', 'inspMethod', 'weldNo', 'lot', 'qty', 'note'] as const satisfies readonly (keyof RequestCardShape)[]

/** 仕分け済みの受付のカードで、ボードからは直せない欄か(両方向の欄。件名・担当・机の URL などボードだけの欄は直せる) */
export function sortedLocked(card: Pick<RequestCardShape, 'sortedAt'>, key: string): boolean {
  return card.sortedAt !== '' && (TWO_WAY_CARD_FIELDS as readonly string[]).includes(key)
}

export type Shape =
  | DrawShape
  | TextShape
  | NoteShape
  | ArrowShape
  | RectShape
  | EllipseShape
  | ImageShape
  | FrameShape
  | TableShape
  | RequestCardShape

export const CARD_W = 220
export const CARD_H = 148

/** ペン・図形の色(落ち着いた暖色系のパレット) */
export const DEFAULT_COLOR = '#141413'
export const COLORS = ['#141413', '#b5462b', '#3f6f9e', '#5f7a45', '#d97757', '#7b5c9c'] as const
/** 付箋の色(紙色) */
export const NOTE_COLORS = ['#f7ebcf', '#dfe9f2', '#e4e9d9', '#f3dcd4'] as const
export const HIGHLIGHT_COLOR = '#f2d16b'

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never
export type ShapeDefaults = DistributiveOmit<Shape, 'id' | 'x' | 'y' | 'z' | 'by' | 'updatedAt'>

/** 型ごとの既定値(id / 座標 / z / by / updatedAt は作成時に埋める) */
export function defaultsFor(type: ShapeType): ShapeDefaults {
  const base = { w: 0, h: 0, rotation: 0, page: DEFAULT_PAGE, locked: false, groupId: null as string | null }
  switch (type) {
    case 'draw':
      return { ...base, type, points: [], color: DEFAULT_COLOR, size: 3, opacity: 1 }
    case 'text':
      return { ...base, type, w: 200, h: 28, text: '', color: DEFAULT_COLOR, fontSize: 18, bold: false, italic: false, underline: false, align: 'left' }
    case 'note':
      return { ...base, type, w: 180, h: 180, text: '', color: NOTE_COLORS[0], fontSize: 18, bold: false, italic: false, underline: false, align: 'left' }
    case 'arrow':
      return { ...base, type, dx: 100, dy: 0, color: DEFAULT_COLOR, size: 3, startBind: null, endBind: null, dash: 'solid', headStart: false, headEnd: true }
    case 'rect':
      return { ...base, type, kind: 'rect', w: 120, h: 80, color: DEFAULT_COLOR, fill: 'transparent', size: 2, dash: 'solid', label: '', fontSize: 16 }
    case 'ellipse':
      return { ...base, type, w: 120, h: 80, color: DEFAULT_COLOR, fill: 'transparent', size: 2, dash: 'solid', label: '', fontSize: 16 }
    case 'image':
      return { ...base, type, w: 200, h: 150, src: '', name: '', crop: null }
    case 'frame':
      return { ...base, type, w: 600, h: 400, title: '区画', color: '#6a9bcc' }
    case 'table':
      return {
        ...base,
        type,
        w: 360,
        h: 120,
        cells: [
          ['項目', '基準', '結果'],
          ['', '', ''],
          ['', '', '']
        ],
        colWidths: [120, 120, 120],
        rowHeights: [40, 40, 40],
        headerRow: true,
        color: DEFAULT_COLOR,
        fontSize: 14
      }
    case 'request-card':
      return {
        ...base,
        type,
        w: CARD_W,
        h: CARD_H,
        no: '',
        title: '検査依頼',
        dept: '',
        project: '',
        partNo: '',
        inspMethod: '',
        weldNo: '',
        lot: '',
        qty: '',
        status: '受付',
        requester: '',
        requestedAt: '',
        note: '',
        assignee: '',
        dueDate: '',
        priority: '通常',
        result: '未判定',
        resultNote: '',
        judgedBy: '',
        judgedAt: '',
        archived: false,
        linkedShapeIds: [],
        deskUrl: '',
        gembaseId: '',
        gembaseRevision: '',
        intakeState: '',
        syncState: '',
        syncError: '',
        sortedAt: '',
        closedAt: 0,
        sendHeld: false,
        createdBy: ''
      }
  }
}

/** 保存データから読み込んだ図形の欠損項目を既定値で補う(古い版との互換) */
export function normalizeShape(raw: Record<string, unknown>): Shape | null {
  const type = raw['type'] as ShapeType
  if (!type || typeof raw['id'] !== 'string') return null
  try {
    const d = defaultsFor(type)
    const s = {
      ...d,
      ...raw,
      x: Number(raw['x'] ?? 0),
      y: Number(raw['y'] ?? 0),
      z: Number(raw['z'] ?? 0),
      by: String(raw['by'] ?? ''),
      updatedAt: Number(raw['updatedAt'] ?? 0),
      page: String(raw['page'] || DEFAULT_PAGE),
      locked: raw['locked'] === true,
      groupId: typeof raw['groupId'] === 'string' ? raw['groupId'] : null
    } as Shape
    if (s.type === 'request-card') {
      // 古い状態語(未受付・検査中)を今の表示に読み替える
      const st = String(s.status)
      if (Object.hasOwn(LEGACY_STATUS, st)) s.status = LEGACY_STATUS[st]!
      // 古い QC-YYYY-NNNN のカードは gembase へ送らない。札だけ付けてそのまま残す
      if (String(s.no).startsWith('QC-') && !s.gembaseId) s.syncState = '旧番号'
    }
    return s
  } catch {
    return null
  }
}

/** 今日の日付を YYYY-MM-DD で返す(ローカル時刻) */
export function todayString(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

// ---- 一覧・CSV 用の平坦なレコード --------------------------------------------
export interface RequestRecord {
  shapeId: string
  boardName: string
  no: string
  title: string
  project: string
  dept: string
  partNo: string
  inspMethod: string
  weldNo: string
  lot: string
  qty: string
  status: DisplayState
  /** gembase との同期の状態。空文字は同期済み */
  syncState: SyncState
  requester: string
  requestedAt: string
  note: string
  assignee: string
  dueDate: string
  priority: Priority
  archived: boolean
}

export const REQUEST_RECORD_COLUMNS: Array<{ key: keyof RequestRecord; label: string }> = [
  { key: 'no', label: '受付番号' },
  { key: 'status', label: '状態' },
  { key: 'syncState', label: '同期' },
  { key: 'priority', label: '優先度' },
  { key: 'title', label: '件名' },
  { key: 'project', label: '工事名' },
  { key: 'dept', label: '依頼部門' },
  { key: 'partNo', label: '品番' },
  { key: 'inspMethod', label: '検査方法' },
  { key: 'weldNo', label: '溶接線' },
  { key: 'lot', label: 'ロット' },
  { key: 'qty', label: '数量' },
  { key: 'requester', label: '依頼者' },
  { key: 'requestedAt', label: '依頼日' },
  { key: 'dueDate', label: '希望納期' },
  { key: 'assignee', label: '担当' },
  { key: 'note', label: '備考' },
  { key: 'archived', label: 'アーカイブ' },
  { key: 'boardName', label: 'ボード' },
  { key: 'shapeId', label: 'ID' }
]

/** 検索対象になる文字列(文字・付箋・ラベル・区画名・表のセル・画像名・依頼カードの各欄) */
export function shapeTexts(s: Shape): string[] {
  switch (s.type) {
    case 'text':
    case 'note':
      return [s.text]
    case 'rect':
    case 'ellipse':
      return [s.label]
    case 'frame':
      return [s.title]
    case 'table':
      return s.cells.flat()
    case 'image':
      return [s.name]
    case 'request-card':
      return [s.no, s.title, s.project, s.dept, s.partNo, s.weldNo, s.lot, s.requester, s.note, s.assignee]
    default:
      return []
  }
}

export function toRequestRecord(card: RequestCardShape, boardName: string): RequestRecord {
  return {
    shapeId: card.id,
    boardName,
    no: card.no,
    title: card.title,
    project: card.project,
    dept: card.dept,
    partNo: card.partNo,
    inspMethod: card.inspMethod,
    weldNo: card.weldNo,
    lot: card.lot,
    qty: card.qty,
    status: card.status,
    syncState: card.syncState,
    requester: card.requester,
    requestedAt: card.requestedAt,
    note: card.note,
    assignee: card.assignee,
    dueDate: card.dueDate,
    priority: card.priority,
    archived: card.archived
  }
}

/** 表計算が式として実行しうる先頭の文字(= + - @ タブ CR)。セルの先頭にあれば ' を付けて文字として読ませる(CSV の式の注入) */
const FORMULA_LEAD = /^[=+\-@\t\r]/

/** Excel で開ける CSV(BOM 付き UTF-8)。見出し行はそのまま。セルは、先頭が式の文字なら ' を付けてから、引用符で囲む(" は二重にする) */
export function toCsv(records: RequestRecord[]): string {
  const quote = (v: string) => `"${v.replace(/"/g, '""')}"`
  const cell = (v: string) => quote(FORMULA_LEAD.test(v) ? `'${v}` : v)
  const head = REQUEST_RECORD_COLUMNS.map((c) => quote(c.label)).join(',')
  const rows = records.map((r) =>
    REQUEST_RECORD_COLUMNS.map((c) => cell(typeof r[c.key] === 'boolean' ? (r[c.key] ? '1' : '') : String(r[c.key] ?? ''))).join(',')
  )
  return '﻿' + [head, ...rows].join('\r\n') + '\r\n'
}

// ---- 変更履歴 ----------------------------------------------------------
export interface HistoryEntry {
  ts: number
  user: string
  shapeId: string
  shapeType: ShapeType
  action: 'create' | 'update' | 'delete'
  /** 変更後の値(update は変わった項目のみ) */
  fields: Record<string, unknown>
  /** 受付番号(カードのとき) */
  no?: string
}

// ---- 日付 --------------------------------------------------------------
/** 2026/9/5, 2026-09-05, 9/5/2026 などを YYYY-MM-DD に寄せる。解釈できなければ空 */
export function normalizeDate(v: string): string {
  const m1 = v.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
  if (m1) return `${m1[1]}-${m1[2]!.padStart(2, '0')}-${m1[3]!.padStart(2, '0')}`
  const m2 = v.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/)
  if (m2) return `${m2[3]}-${m2[1]!.padStart(2, '0')}-${m2[2]!.padStart(2, '0')}`
  return ''
}

// ---- ページ・コメント ----------------------------------------------------
export interface PageInfo {
  id: string
  name: string
  order: number
}

export interface CommentReply {
  author: string
  text: string
  ts: number
}
export interface CommentThread {
  id: string
  page: string
  /** 図形に付いたコメントなら図形 id。無ければ座標に置く */
  shapeId: string | null
  x: number
  y: number
  author: string
  text: string
  ts: number
  resolved: boolean
  replies: CommentReply[]
}

export function normalizeComment(raw: Record<string, unknown>): CommentThread | null {
  if (typeof raw['id'] !== 'string') return null
  return {
    id: raw['id'],
    page: String(raw['page'] || DEFAULT_PAGE),
    shapeId: typeof raw['shapeId'] === 'string' ? raw['shapeId'] : null,
    x: Number(raw['x'] ?? 0),
    y: Number(raw['y'] ?? 0),
    author: String(raw['author'] ?? ''),
    text: String(raw['text'] ?? ''),
    ts: Number(raw['ts'] ?? 0),
    resolved: raw['resolved'] === true,
    replies: Array.isArray(raw['replies']) ? (raw['replies'] as CommentReply[]) : []
  }
}

/** 線種のダッシュ配列(太さに比例) */
export function dashArray(dash: LineDash, size: number): number[] | undefined {
  if (dash === 'dashed') return [size * 4, size * 3]
  if (dash === 'dotted') return [size, size * 2]
  return undefined
}

/** クリップボード用の包み。他アプリのテキストと区別するための印 */
export const CLIPBOARD_MARK = 'qc-board/shapes'

/** 区画の中に入っている図形(外接枠が区画に収まるもの) */
export function shapesInFrame(frame: FrameShape, all: Shape[]): Shape[] {
  return all.filter((s) => {
    if (s.id === frame.id || s.type === 'frame' || s.page !== frame.page) return false
    const b = s.type === 'arrow' ? { x: Math.min(s.x, s.x + s.dx), y: Math.min(s.y, s.y + s.dy), w: Math.abs(s.dx), h: Math.abs(s.dy) } : { x: s.x, y: s.y, w: s.w, h: s.h }
    return b.x >= frame.x && b.y >= frame.y && b.x + b.w <= frame.x + frame.w && b.y + b.h <= frame.y + frame.h
  })
}

// ---- 版(スナップショット) ----------------------------------------------
export interface VersionInfo {
  id: string
  name: string
  by: string
  ts: number
  shapes: number
  /** 復元の前にサーバーが自動で残した版(上限を超えたときに先に消える)。名前を付けて残した版には無い */
  auto?: boolean
}

/** 表の寸法をセルの幅・高さから求める */
export function tableSize(t: Pick<TableShape, 'colWidths' | 'rowHeights'>): { w: number; h: number } {
  return { w: t.colWidths.reduce((a, b) => a + b, 0), h: t.rowHeights.reduce((a, b) => a + b, 0) }
}

// ---- 自作の雛形 -----------------------------------------------------------
export interface UserTemplate {
  id: string
  name: string
  by: string
  ts: number
  /** 左上を原点にした相対座標の図形 */
  shapes: Array<Partial<Shape> & { type: ShapeType; id?: string }>
}
