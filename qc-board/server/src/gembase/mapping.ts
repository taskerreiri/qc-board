/**
 * 依頼カード ⇔ gembase の受付(intake)の写し。純関数だけで、通信・時計・端末の時間帯に触らない。
 * カードの欄と受付の欄の対応は、このファイルだけが知る。
 */
import { createHmac } from 'node:crypto'
import { PRIORITIES, type RequestCardShape } from '../../../shared/shapes'
import { DESK_URL_SCHEMES, INSP_METHODS, INTAKE_STATES, type DisplayState, type IntakeAction, type IntakeState } from '../../../shared/vocab'

/** gembase(kintone 互換)のレコード。欄コード → { value }。$id・$revision も同じ形で入る */
export type GembaseRecord = Record<string, { value: unknown }>

/** gembase へ送る本体。欄コード → { value } */
export interface IntakeBody {
  record: Record<string, { value: unknown }>
}

const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v))
const blank = (v: unknown): boolean => str(v).trim() === ''
const field = (value: unknown): { value: unknown } => ({ value })

const JST_OFFSET_MS = 9 * 3600_000
const pad2 = (n: number): string => String(n).padStart(2, '0')

/** YYYY-MM-DD の形で、実在する日付か */
function isYmd(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) return false
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const t = new Date(Date.UTC(y, mo - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
}

/** 数量: 空はそのまま空、0 以上の 10 進数は正規形の文字列(3.0 → 3)、ほかは null(数として読めない) */
function qtyText(raw: string): string | null {
  const t = raw.trim()
  if (t === '') return ''
  return /^\d+(\.\d+)?$/.test(t) ? String(Number(t)) : null
}

/**
 * gembase の日時 → 日本時間の日付(YYYY-MM-DD)。端末の時間帯に依らない(UTC に 9 時間足して書式にする)。
 * 時間帯の無い日時は日本時間とみなし、日付だけの値はその日付とする。読めなければ空
 */
function jstDate(raw: unknown): string {
  const s = str(raw).trim()
  if (s === '') return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return isYmd(s) ? s : ''
  const zoned = /(Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}+09:00`
  const ms = Date.parse(zoned)
  if (Number.isNaN(ms)) return ''
  const d = new Date(ms + JST_OFFSET_MS)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

/** カードの希望納期(日付) → gembase の desired_at。日付でなければ空 */
function desiredAt(dueDate: string): string {
  const d = dueDate.trim()
  return isYmd(d) ? `${d}T00:00:00+09:00` : ''
}

/** 送ってよいか。空なら送れる。文は日本語で、カードの下書き理由としてそのまま画面に出せる */
export function validateCard(card: RequestCardShape): string[] {
  const errs: string[] = []
  if (blank(card.project)) errs.push('工事名を入れてください')
  if (blank(card.requester)) errs.push('依頼者を入れてください')
  if (blank(card.dueDate)) errs.push('希望納期を入れてください')
  else if (!isYmd(card.dueDate.trim())) errs.push('希望納期は YYYY-MM-DD の日付で入れてください')
  if (blank(card.partNo)) errs.push('品番を入れてください')
  const method = str(card.inspMethod).trim()
  if (method === '') errs.push('検査方法を選んでください')
  else if (!(INSP_METHODS as readonly string[]).includes(method)) errs.push(`検査方法は ${INSP_METHODS.join('・')} から選んでください`)
  if (method === 'UT' && blank(card.weldNo)) errs.push('UT は溶接線を入れてください')
  if (qtyText(str(card.qty)) === null) errs.push('数量は数で入れてください(例: 3)')
  return errs
}

/** 両方向の欄(作成・変更で同じ物)。items はカードの 1 行ぶん */
function sharedFields(card: RequestCardShape): Record<string, { value: unknown }> {
  const priority = (PRIORITIES as readonly string[]).includes(card.priority) ? card.priority : '通常'
  return {
    project: field(str(card.project).trim()),
    priority: field(priority),
    requester_dept: field(str(card.dept).trim()),
    requester_name: field(str(card.requester).trim()),
    desired_at: field(desiredAt(str(card.dueDate))),
    items: field([
      {
        value: {
          target_id: field(str(card.partNo).trim()),
          insp_method: field(str(card.inspMethod).trim()),
          weld_no: field(str(card.weldNo).trim()),
          lot: field(str(card.lot).trim()),
          qty: field(qtyText(str(card.qty)) ?? '')
        }
      }
    ]),
    note: field(str(card.note))
  }
}

/** 作成用。source = board、intake_state = 確定(OCR ではないので要確認にしない)、board_url を含む */
export function cardToIntake(card: RequestCardShape, opts: { boardUrl: string }): IntakeBody {
  return {
    record: {
      ...sharedFields(card),
      source: field('board'),
      intake_state: field('確定'),
      board_url: field(opts.boardUrl)
    }
  }
}

/** 変更用。両方向の欄だけ(intake_state・source・board_url は含めない) */
export function cardToIntakeUpdate(card: RequestCardShape): IntakeBody {
  return { record: sharedFields(card) }
}

/** 両方向の欄(カード側の名前)。受付との差を見るのも、送る欄を選ぶのもこの並び */
export const TWO_WAY_FIELDS = ['priority', 'project', 'dept', 'requester', 'dueDate', 'partNo', 'inspMethod', 'weldNo', 'lot', 'qty', 'note'] as const
export type TwoWayField = (typeof TWO_WAY_FIELDS)[number]
/** 両方向の欄の値。送るときの形に揃えた文字列(前後の空白・不正な優先度を落とす)。差の有無はこの値で比べる */
export type TwoWay = Record<TwoWayField, string>

const ITEM_FIELDS: readonly TwoWayField[] = ['partNo', 'inspMethod', 'weldNo', 'lot', 'qty']
/** 明細(items)に入る欄以外の、カードの欄 → 受付の欄コード */
const FIELD_CODE: Partial<Record<TwoWayField, string>> = {
  priority: 'priority',
  project: 'project',
  dept: 'requester_dept',
  requester: 'requester_name',
  dueDate: 'desired_at',
  note: 'note'
}

export function twoWayOf(card: Pick<RequestCardShape, TwoWayField>): TwoWay {
  const priority = (PRIORITIES as readonly string[]).includes(card.priority) ? card.priority : '通常'
  return {
    priority,
    project: str(card.project).trim(),
    dept: str(card.dept).trim(),
    requester: str(card.requester).trim(),
    dueDate: str(card.dueDate).trim(),
    partNo: str(card.partNo).trim(),
    inspMethod: str(card.inspMethod).trim(),
    weldNo: str(card.weldNo).trim(),
    lot: str(card.lot).trim(),
    qty: str(card.qty).trim(),
    note: str(card.note)
  }
}

/** 違う欄の名前(TWO_WAY_FIELDS の並び) */
export function changedFields(a: TwoWay, b: TwoWay): TwoWayField[] {
  return TWO_WAY_FIELDS.filter((f) => a[f] !== b[f])
}

/** 明細の 1 行(gembase の応答の形)。id は gembase が付けた行の id */
export interface ItemRow {
  id?: string
  value?: GembaseRecord
}

/** 受付の明細の行を読む。無ければ空 */
export function itemRowsOf(intake: GembaseRecord): ItemRow[] {
  const items = intake['items']?.value
  if (!Array.isArray(items)) return []
  return items.map((raw): ItemRow => {
    const o = raw !== null && typeof raw === 'object' ? (raw as { id?: unknown; value?: unknown }) : {}
    const row: ItemRow = {}
    if (!blank(o.id)) row.id = str(o.id)
    if (o.value !== null && typeof o.value === 'object') row.value = o.value as GembaseRecord
    return row
  })
}

/**
 * 変更用の本体: 変わった欄だけを入れる。明細の欄が変わったときは、最後に読んだ受付の明細に合わせる:
 * 1 行なら、その行の id と、その行の値に今の欄を重ねた値を送る(ボードの知らない列を消さない)。
 * 2 行以上ならボードでは直せないので items は入れず itemsBlocked を立てる。0 行なら新しい 1 行
 */
export function intakeUpdateFor(card: RequestCardShape, changed: readonly TwoWayField[], rows: readonly ItemRow[]): { record: Record<string, { value: unknown }>; itemsBlocked: boolean } {
  const all = sharedFields(card)
  const record: Record<string, { value: unknown }> = {}
  let touchesItems = false
  for (const f of changed) {
    const code = FIELD_CODE[f]
    if (code !== undefined) record[code] = all[code]!
    else touchesItems = true
  }
  if (!touchesItems) return { record, itemsBlocked: false }
  if (rows.length > 1) return { record, itemsBlocked: true }
  const cells = (all['items']!.value as Array<{ value: Record<string, { value: unknown }> }>)[0]!.value
  const row = rows[0]
  // 行の値は { value } だけにして(type などは送らない)、今のカードの 5 欄を重ねる
  const merged: Record<string, { value: unknown }> = {}
  for (const [code, cell] of Object.entries(row?.value ?? {})) merged[code] = field((cell as { value?: unknown } | null)?.value ?? '')
  Object.assign(merged, cells)
  record['items'] = field([row?.id !== undefined ? { id: row.id, value: merged } : { value: merged }])
  return { record, itemsBlocked: false }
}

export const isItemField = (f: TwoWayField): boolean => ITEM_FIELDS.includes(f)

/** board_url だけを書き換える本体(ボードから外す = 空、戻す = 書き直す) */
export function boardUrlUpdate(value: string): GembaseRecord {
  return { board_url: field(value) }
}

/**
 * 受付の状態を動かす本体(確定・差戻し・取消)。朝の画面(inspection-dx の src/morning/actions.mjs)と同じ欄だけを書く:
 * 確定 = intake_state / 差戻し = intake_state・return_reason・sorted_at を空に / 取消 = intake_state・return_reason。
 * reason は呼び手が前後の空白を落とし、差戻し・取消では空でないことを確かめてから渡す
 */
export function intakeStateUpdate(to: IntakeAction, reason: string): GembaseRecord {
  switch (to) {
    case '確定':
      return { intake_state: field('確定') }
    case '差戻し':
      return { intake_state: field('差戻し'), return_reason: field(reason), sorted_at: field('') }
    case '取消':
      return { intake_state: field('取消'), return_reason: field(reason) }
  }
}
/** 受付の今の状態(intake_state)。無ければ空 */
export const intakeStateOf = (intake: GembaseRecord): string => str(intake['intake_state']?.value)
/** 仕分けた日時(sorted_at)。仕分け前は空 */
export const sortedAtOf = (intake: GembaseRecord): string => str(intake['sorted_at']?.value).trim()
/** 受付の今の版($revision)。無ければ空 */
export const intakeRevisionOf = (intake: GembaseRecord): string => str(intake['$revision']?.value)

/** kintone のクエリの文字列リテラル("…"。" と \ は \ で escape) */
const quote = (id: string): string => `"${id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
const idList = (ids: readonly string[]): string => ids.map(quote).join(',')

/** 受付を $id で引く検索(読み戻し)。limit・offset は入れない(client.query が頁を送る) */
export const intakesByIdQuery = (gembaseIds: readonly string[]): string => `$id in (${idList(gembaseIds)})`
/** 依頼を、仕分け元の受付の $id で引く検索 */
export const requestsByIntakeQuery = (gembaseIds: readonly string[]): string => `intake_id in (${idList(gembaseIds)})`
/** 受付の $id。無ければ空 */
export const intakeIdOf = (intake: GembaseRecord): string => str(intake['$id']?.value)
/** 依頼の仕分け元の受付の $id(intake_id)。無ければ空 */
export const requestIntakeIdOf = (request: GembaseRecord): string => str(request['intake_id']?.value)

/**
 * 受付(と、その仕分け先の依頼)からカードへ読み戻す欄。
 * 明細は 1 行目だけを写す。依頼の状態は 'ステータス' 欄から読む
 */
export function intakeToCardPatch(intake: GembaseRecord, requests: GembaseRecord[]): Partial<RequestCardShape> {
  const get = (code: string): string => str(intake[code]?.value)
  const items = intake['items']?.value
  const row = Array.isArray(items) ? ((items[0] as { value?: GembaseRecord } | undefined)?.value ?? {}) : {}
  const cell = (code: string): string => str(row[code]?.value)
  const intakeState = get('intake_state')
  const patch: Partial<RequestCardShape> = {
    no: get('receipt_no'),
    intakeState: (INTAKE_STATES as readonly string[]).includes(intakeState) ? (intakeState as IntakeState) : '',
    status: displayState(
      intakeState,
      requests.map((r) => str(r['ステータス']?.value))
    ),
    gembaseRevision: get('$revision'),
    project: get('project'),
    dept: get('requester_dept'),
    requester: get('requester_name'),
    dueDate: jstDate(intake['desired_at']?.value),
    partNo: cell('target_id'),
    inspMethod: cell('insp_method'),
    weldNo: cell('weld_no'),
    lot: cell('lot'),
    qty: cell('qty'),
    note: get('note')
  }
  const priority = get('priority')
  if ((PRIORITIES as readonly string[]).includes(priority)) patch.priority = priority as RequestCardShape['priority']
  return patch
}

/**
 * 受付の状態と依頼の状態 → ボードに出す 7 表示。順に決める:
 * 受付が 取消 → 取消、差戻し → 差戻し。依頼が無い → 受付。生きている依頼(取消でない)が無い → 取消。
 * 生きている依頼に 差戻し → 差戻し、保留 → 保留、全部 完了 → 完了、実施中・記録済・完了 が 1 つでも → 実施中、ほか → 準備中
 */
export function displayState(intakeState: string, requestStates: string[]): DisplayState {
  if (intakeState === '取消') return '取消'
  if (intakeState === '差戻し') return '差戻し'
  if (requestStates.length === 0) return '受付'
  const live = requestStates.filter((s) => s !== '取消')
  if (live.length === 0) return '取消'
  if (live.includes('差戻し')) return '差戻し'
  if (live.includes('保留')) return '保留'
  if (live.every((s) => s === '完了')) return '完了'
  if (live.some((s) => s === '実施中' || s === '記録済' || s === '完了')) return '実施中'
  return '準備中'
}

/** gembase の受付に書く board_url。公開 URL の末尾の / は落とし、部屋と図形の id は URL 用に符号化する */
export function boardUrl(publicUrl: string, roomId: string, shapeId: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/b/${encodeURIComponent(roomId)}?card=${encodeURIComponent(shapeId)}`
}

/**
 * gembase の clientKey(再送しても同じ・推せない)。shapeId そのものにしないのは、
 * 既存キーの引き当てが同じ clientKey を出した呼び手に受付番号を返すため。
 * `board:` ＋ HMAC-SHA256(secret, roomId + "\n" + shapeId) の 16 進先頭 40 桁
 */
export function clientKeyFor(secret: Buffer, roomId: string, shapeId: string): string {
  return 'board:' + createHmac('sha256', secret).update(`${roomId}\n${shapeId}`).digest('hex').slice(0, 40)
}

/** 机の URL を画面でリンクにしてよいときだけ返す。DESK_URL_SCHEMES に当たる scheme://… の絶対 URL 以外は null */
export function deskHref(deskUrl: string): string | null {
  const t = str(deskUrl).trim()
  // scheme:// の形だけを通す(https:x や https:\\x のように、ブラウザが読み方を変える形は断る)
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return null
  try {
    return DESK_URL_SCHEMES.includes(new URL(t).protocol) ? t : null
  } catch {
    return null
  }
}
