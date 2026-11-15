import { CLOSED_STATUSES, todayString, type RequestRecord } from '@shared/shapes'

export type SortKey = keyof RequestRecord
/** 列の種類。readonly(受付番号・状態)と sync(同期の札)は読むだけで、セルからは書けない */
export type ColumnKind = 'text' | 'date' | 'priority' | 'method' | 'readonly' | 'sync'
export interface Column {
  key: SortKey
  label: string
  width: number
  kind: ColumnKind
}

/** セルから書ける種類。これ以外の種類の列は、入力欄にも貼り付けにもならない */
export const WRITABLE_KINDS: readonly ColumnKind[] = ['text', 'date', 'priority', 'method']

/** 一覧の列定義。順番がそのまま表示順。受付番号・状態・同期は gembase とサーバーが決める値なので読むだけ */
export const COLUMNS: Column[] = [
  { key: 'no', label: '受付番号', width: 118, kind: 'readonly' },
  { key: 'status', label: '状態', width: 84, kind: 'readonly' },
  { key: 'syncState', label: '同期', width: 210, kind: 'sync' },
  { key: 'priority', label: '優先度', width: 84, kind: 'priority' },
  { key: 'title', label: '件名', width: 120, kind: 'text' },
  { key: 'project', label: '工事名', width: 130, kind: 'text' },
  { key: 'dept', label: '依頼部門', width: 100, kind: 'text' },
  { key: 'partNo', label: '品番', width: 110, kind: 'text' },
  { key: 'inspMethod', label: '検査方法', width: 96, kind: 'method' },
  { key: 'lot', label: 'ロット', width: 100, kind: 'text' },
  { key: 'qty', label: '数量', width: 64, kind: 'text' },
  { key: 'requester', label: '依頼者', width: 90, kind: 'text' },
  { key: 'requestedAt', label: '依頼日', width: 130, kind: 'date' },
  { key: 'dueDate', label: '希望納期', width: 130, kind: 'date' },
  { key: 'assignee', label: '担当', width: 90, kind: 'text' },
  { key: 'note', label: '備考', width: 200, kind: 'text' }
]

export const DAY = 86400_000
/** localStorage のキー(表示列・列幅) */
export const COLS_KEY = 'qc.sheet.cols'
export const WIDTHS_KEY = 'qc.sheet.widths'

export function loadJson<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key)
    return v ? (JSON.parse(v) as T) : fallback
  } catch {
    return fallback
  }
}
export function saveJson(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    /* ignore */
  }
}


/** 納期の状態: 超過 / 2 日以内 / 余裕 / 納期なし・終了済み */
export function dueState(rec: Pick<RequestRecord, 'dueDate' | 'status'>, today = todayString()): 'overdue' | 'soon' | 'ok' | 'none' {
  if (!rec.dueDate || CLOSED_STATUSES.includes(rec.status)) return 'none'
  const diff = Math.round((Date.parse(rec.dueDate) - Date.parse(today)) / DAY)
  if (diff < 0) return 'overdue'
  if (diff <= 2) return 'soon'
  return 'ok'
}

