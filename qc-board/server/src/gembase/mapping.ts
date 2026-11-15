/**
 * 依頼カード ⇔ gembase の受付(intake)の写し。純関数だけで、通信・時計・端末の時間帯に触らない。
 * カードの欄と受付の欄の対応は、このファイルだけが知る。
 */
import { createHmac } from 'node:crypto'
import { PRIORITIES, type RequestCardShape } from '../../../shared/shapes'
import { DESK_URL_SCHEMES, INSP_METHODS, INTAKE_STATES, type DisplayState, type IntakeState } from '../../../shared/vocab'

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
