/**
 * 工程内検査 連絡票(様式-4 外観検査)の定数と純粋関数。
 *
 * 仕様の出典は docs/inspection-forms.md。現物のスキャンから起こし、用語は利用者に確認済み。
 *
 * このファイルは **既存のどの経路にも接続していない**。shapes.ts の RESULTS / REQUEST_RECORD_COLUMNS /
 * IMPORT_ALIASES などは一切変更せず、様式-4 用の語彙をここに閉じ込める。
 * 既存の依頼カード(request-card)の振る舞いを 1 バイトも変えないための分離。
 *
 * server から読むときは相対パスで import すること(server 側は @shared エイリアスを使わない):
 *   import { defectScore } from '../../shared/inspection'
 */

// ---- 様式 ----------------------------------------------------------------

/** 工程内検査様式の番号。まず 4(外観検査)だけを実装する */
export const FORM_TYPES = ['1', '2', '3', '4', '5', '6'] as const
export type FormType = (typeof FORM_TYPES)[number]

export const FORM_LABELS: Record<FormType, string> = {
  '1': 'UT / MT / PT 検査連絡票',
  '2': 'RT 検査連絡票',
  '3': '寸法検査連絡票',
  '4': '外観検査連絡票',
  '5': '塗装検査連絡票',
  '6': '検査連絡票',
}

// ---- 判定 ----------------------------------------------------------------

/**
 * 明細行の判定。紙は「適合 / 不適合」の二値だが、未入力を表すために '未判定' を足している。
 *
 * shapes.ts の RESULTS('未判定'/'合格'/'条件付合格'/'不合格')とは**別の軸**。
 * RESULTS を広げると SheetCell の選択肢・CardEditor のチップ・Summary の文字列走査・
 * 貼り付け検証・チップの配色(styles.css の完全一致)が同時に劣化するため、統合しない。
 */
export const JUDGMENTS = ['未判定', '適合', '不適合'] as const
export type Judgment = (typeof JUDGMENTS)[number]

/** 区分。不適合だった依頼票は補修後に再検の連絡票を新規発行する(docs §5 ルール3) */
export const LINE_KINDS = ['初検', '再検'] as const
export type LineKind = (typeof LINE_KINDS)[number]

/**
 * 判定 → 既存の検査結果(InspectionResult)への一方向マップ。
 * 逆変換は作らない。'条件付合格' に対応する判定が紙に無く、往復させると情報が壊れるため。
 */
export function judgmentToResult(j: Judgment): '未判定' | '合格' | '不合格' {
  if (j === '適合') return '合格'
  if (j === '不適合') return '不合格'
  return '未判定'
}

// ---- 安全情報 ------------------------------------------------------------

/**
 * 様式-4 の安全確認項目(docs §4)。紙は「良・否」または「有・無」の二択。
 * 丸を付けない運用がありうるので、未記入('')を含む 3 状態で持つ。
 */
export const SAFETY_ITEMS_F4 = [
  { key: 's_scaffold', label: '足場上の整理・足場の結束及び状況', choices: ['良', '否'], caution: '否' },
  { key: 's_lap', label: 'ラップ作業の有無(緊急)', choices: ['有', '無'], caution: '有' },
  { key: 's_light', label: '照明の有無', choices: ['有', '無'], caution: '無' },
  { key: 's_around', label: '周辺情報', choices: ['良', '否'], caution: '否' },
  { key: 's_fall', label: '落下物(バラ材等)', choices: ['有', '無'], caution: '有' },
  { key: 's_changed', label: '検査依頼後、反転等の検査箇所の状況変化', choices: ['有', '無'], caution: '有' },
  { key: 's_sheet', label: '検査箇所状況変化後の確認シートの添付', choices: ['有', '無'], caution: '無' },
] as const

export type SafetyKeyF4 = (typeof SAFETY_ITEMS_F4)[number]['key']

/**
 * 安全情報から出す注意書き。**送信は妨げない**(帳票にも禁止とは書かれていないため)。
 *
 * `caution` はどちらの選択肢が注意側かという表示上の目印で、
 * 帳票の項目文そのものから読み取れる範囲に留めている(例: 照明が「無」なら注意)。
 * 唯一の組み合わせ判定が「状況変化あり + 確認シート無し」で、これは帳票の
 * 項目名(「検査箇所状況変化"後"の確認シートの添付」)が明示している依存関係。
 */
export function safetyAlerts(s: Partial<Record<SafetyKeyF4, string>>): string[] {
  const out: string[] = []
  for (const it of SAFETY_ITEMS_F4) {
    if (s[it.key] === it.caution) out.push(`${it.label}: ${it.caution}`)
  }
  if (s.s_changed === '有' && s.s_sheet === '無') out.push('状況が変化していますが確認シートが添付されていません')
  return out
}

/** 7 項目のうち記入済みの数 */
export function safetyFilledCount(s: Partial<Record<SafetyKeyF4, string>>): number {
  return SAFETY_ITEMS_F4.filter((it) => !!s[it.key]).length
}

// ---- 欠陥コード ----------------------------------------------------------

/**
 * 様式-4 外観検査の欠陥(docs §6.1)。減点式で、重みは 3.0 / 1.0 / 0.5 / 0.1 の 4 段。
 *
 * - `key`   図形のフィールド名に使う識別子。`field` は 'd_' + key
 * - `code`  紙に印字されている略号。5 項目は略号を持たないので空文字
 * - `weight10` 重みの 10 倍の整数。合計を整数で足してから割ることで、
 *              0.1 を 3 回足すと 0.30000000000000004 になる浮動小数の誤差を避ける
 *
 * 「ビート不整」は帳票の表記どおり(一般的な用語は「ビード不整」)。
 */
export const DEFECT_CODES_F4 = [
  { key: 'CR', code: 'CR', label: '割れ', weight10: 30 },
  { key: 'MISS', code: '', label: '溶接忘れ', weight10: 30 },
  { key: 'UC', code: 'UC', label: 'アンダーカット', weight10: 10 },
  { key: 'SIZE', code: '', label: 'サイズ不足', weight10: 10 },
  { key: 'OL', code: 'OL', label: 'オーバーラップ', weight10: 10 },
  { key: 'BEAD', code: '', label: 'ビート不整', weight10: 10 },
  { key: 'BH', code: 'BH', label: 'ピット BH', weight10: 10 },
  { key: 'AS', code: 'AS', label: 'アークストライク', weight10: 5 },
  { key: 'SP', code: 'SP', label: 'スパッタ', weight10: 5 },
  { key: 'SL', code: 'SL', label: 'スラグ巻込み', weight10: 5 },
  { key: 'KIZU', code: '', label: 'キズ', weight10: 1 },
  { key: 'OG', code: 'OG', label: 'オーバーグラインダー', weight10: 1 },
  { key: 'ETC', code: '', label: '他', weight10: 1 },
] as const

export type DefectKeyF4 = (typeof DEFECT_CODES_F4)[number]['key']
/** 図形のフィールド名。'd_CR' のような平坦なスカラー欄 */
export type DefectFieldF4 = `d_${DefectKeyF4}`

/** 欠陥コードから図形のフィールド名を作る */
export function defectField(key: DefectKeyF4): DefectFieldF4 {
  return `d_${key}`
}

/** 重み別にまとめた表示用のグループ。3.0 → 1.0 → 0.5 → 0.1 の順 */
export const DEFECT_GROUPS_F4: Array<{ weight: number; items: typeof DEFECT_CODES_F4[number][] }> = (() => {
  const order = [30, 10, 5, 1]
  return order.map((w10) => ({
    weight: w10 / 10,
    items: DEFECT_CODES_F4.filter((d) => d.weight10 === w10) as unknown as typeof DEFECT_CODES_F4[number][],
  }))
})()

/**
 * 欠陥の重み付き合計点。「重み × 個数」の総和。
 *
 * 合計は整数(重みの 10 倍)で足してから最後に 10 で割る。浮動小数のまま足すと
 * 0.1 × 3 が 0.30000000000000004 になり、表示と比較の両方がぶれるため。
 *
 * しきい値による自動判定は**行わない**。合否の基準が未確認のため(docs §9-2)。
 */
export function defectScore(counts: Partial<Record<DefectFieldF4, number>>): number {
  let sum10 = 0
  for (const d of DEFECT_CODES_F4) {
    const n = counts[defectField(d.key)]
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) sum10 += d.weight10 * Math.floor(n)
  }
  return sum10 / 10
}

/** 欠陥の総個数(重みを掛けない素の数) */
export function defectCount(counts: Partial<Record<DefectFieldF4, number>>): number {
  let n = 0
  for (const d of DEFECT_CODES_F4) {
    const v = counts[defectField(d.key)]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) n += Math.floor(v)
  }
  return n
}

// ---- 日付・時刻 ----------------------------------------------------------

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const TIME_RE = /^(\d{1,2}):(\d{2})$/

/**
 * 'YYYY-MM-DD' と 'HH:mm' から**ローカル時刻の** Date を作る。無効なら null。
 *
 * Date.parse を使わないのは、ECMAScript が日付のみ('2026-09-05')を UTC、
 * 日時付き('2026-09-05T11:00')をローカルとして解釈するため。片方だけ時刻付きにすると
 * JST では 9 時間ずれ、日付の大小比較が実質 1 日ずれる。
 */
export function toLocalDateTime(date: string, time = '00:00'): Date | null {
  const d = DATE_RE.exec(date)
  if (!d) return null
  const t = TIME_RE.exec(time) ?? TIME_RE.exec('00:00')!
  const y = Number(d[1])
  const mo = Number(d[2])
  const da = Number(d[3])
  const hh = Number(t[1])
  const mi = Number(t[2])
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || hh > 23 || mi > 59) return null
  const dt = new Date(y, mo - 1, da, hh, mi, 0, 0)
  // 2 月 31 日のような繰り上がりを弾く
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== da) return null
  return dt
}

/**
 * 紙の「希望検査日時」は 月 / 日 / 時 で**年が無い**(docs §2)。
 * 依頼日の年を補って 'YYYY-MM-DD' にする。
 */
export function resolveDesiredDate(month: number, day: number, requestedAt: string): string {
  const r = DATE_RE.exec(requestedAt)
  const year = r ? Number(r[1]) : new Date().getFullYear()
  const mm = String(month).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  return `${year}-${mm}-${dd}`
}

/** 締切: 検査希望日の前日 A.M.11:00 (docs §5 ルール1。全様式に共通) */
export function deadlineFor(desiredDate: string): Date | null {
  const d = toLocalDateTime(desiredDate, '00:00')
  if (!d) return null
  d.setDate(d.getDate() - 1)
  d.setHours(11, 0, 0, 0)
  return d
}

export interface DeadlineCheck {
  /** 判定できたか。日付が不正なら false のまま reason に理由が入る */
  known: boolean
  /** 締切に間に合っているか */
  inTime: boolean
  deadline: Date | null
  message: string
}

/**
 * 前日 11:00 の締切を過ぎていないか。
 *
 * 帳票の注記は「以降は対応できない場合もありますので注意して下さい」であり、
 * 受付を禁じる書き方ではない。したがって**送信をブロックせず警告に留める**判断の材料として返す。
 */
export function checkDeadline11(desiredDate: string, now: Date): DeadlineCheck {
  const deadline = deadlineFor(desiredDate)
  if (!deadline) return { known: false, inTime: true, deadline: null, message: '' }
  const inTime = now.getTime() <= deadline.getTime()
  const mm = String(deadline.getMonth() + 1)
  const dd = String(deadline.getDate())
  return {
    known: true,
    inTime,
    deadline,
    message: inTime ? '' : `締切(${mm}/${dd} 11:00)を過ぎています。対応できない場合があります`,
  }
}
