import { PRIORITIES, PROTECTED_CARD_FIELDS, normalizeDate, sortedLocked, type Priority, type RequestCardShape, type RequestRecord } from '@shared/shapes'
import { INSP_METHODS } from '@shared/vocab'
import { WRITABLE_KINDS, type Column } from './sheetColumns'

export interface CellPos {
  r: number
  c: number
}
export interface CellRange {
  anchor: CellPos
  focus: CellPos
}
export interface RangeRect {
  r0: number
  r1: number
  c0: number
  c1: number
}

export function rectOf(range: CellRange | null): RangeRect | null {
  if (!range) return null
  return {
    r0: Math.min(range.anchor.r, range.focus.r),
    r1: Math.max(range.anchor.r, range.focus.r),
    c0: Math.min(range.anchor.c, range.focus.c),
    c1: Math.max(range.anchor.c, range.focus.c)
  }
}

export function isMulti(rect: RangeRect | null): rect is RangeRect {
  return !!rect && (rect.r0 !== rect.r1 || rect.c0 !== rect.c1)
}

/** 範囲の値をタブ区切り(Excel に貼れる形)にする */
export function toTsv(rect: RangeRect, rows: RequestRecord[], cols: Column[]): string {
  const lines: string[] = []
  for (let r = rect.r0; r <= rect.r1; r++) {
    const rec = rows[r]
    if (!rec) break
    lines.push(
      cols
        .slice(rect.c0, rect.c1 + 1)
        .map((c) => String(rec[c.key] ?? '').replace(/[\t\r\n]/g, ' '))
        .join('\t')
    )
  }
  return lines.join('\n')
}

/** タブ区切り / 改行区切りの文字列を 2 次元配列に。末尾の空行は捨てる */
export function parseTsv(text: string): string[][] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines.map((l) => l.split('\t'))
}

/**
 * 貼り付けた値を列の種類に合わせて検証し、カードへの patch にする。
 * 書けない列(読むだけの種類、または守る欄)と、受け付けない値(未知の優先度・検査方法、読めない日付)は null を返して飛ばす
 */
export function coerceCell(col: Column, raw: string): Partial<RequestCardShape> | null {
  // 種類の表が間違っていても、守る欄は書かない(サーバーに戻されるだけで、書けたように見えるのを避ける)
  if (!WRITABLE_KINDS.includes(col.kind) || (PROTECTED_CARD_FIELDS as readonly string[]).includes(col.key)) return null
  const v = raw.trim()
  switch (col.kind) {
    case 'priority':
      return PRIORITIES.includes(v as Priority) ? { priority: v as Priority } : null
    case 'method':
      return v === '' || (INSP_METHODS as readonly string[]).includes(v) ? ({ [col.key]: v } as Partial<RequestCardShape>) : null
    case 'date': {
      if (v === '') return { [col.key]: '' } as Partial<RequestCardShape>
      const d = normalizeDate(v)
      return /^\d{4}-\d{2}-\d{2}$/.test(d) ? ({ [col.key]: d } as Partial<RequestCardShape>) : null
    }
    default:
      return { [col.key]: v.slice(0, 2000) } as Partial<RequestCardShape>
  }
}

/**
 * 一括変更(優先度・担当・アーカイブ)を適用する patch の一覧と、飛ばしたカードの数。
 * 仕分け済みの受付のカードで、patch の欄が両方向の欄(優先度など)なら飛ばす(サーバーが戻すので、書いても変わらない)。
 * ボードだけの欄(担当・アーカイブ)は仕分け済みでも通る
 */
export function bulkPatches(cards: Array<Pick<RequestCardShape, 'id' | 'sortedAt'>>, patch: Partial<RequestCardShape>): { patches: Array<{ id: string; patch: Partial<RequestCardShape> }>; skipped: number } {
  const keys = Object.keys(patch)
  const ok = cards.filter((c) => !keys.some((k) => sortedLocked(c, k)))
  return { patches: ok.map((c) => ({ id: c.id, patch })), skipped: cards.length - ok.length }
}

/** 一括変更で飛ばしたカードの知らせ(貼り付けの知らせと同じく、理由と行き先を添える)。無ければ空 */
export function bulkSkipNote(skipped: number): string {
  return skipped > 0 ? `一括変更: 仕分け済みの受付のカード ${skipped} 枚は飛ばしました(その欄は朝の画面で直します。ボードでは変えられません)` : ''
}

export interface PasteResult {
  patches: Array<{ id: string; patch: Partial<RequestCardShape> }>
  /** 書けないので飛ばしたセルの数(読むだけの列・守る欄・受け付けない値・仕分け済みの受付の両方向の欄)。貼る範囲の外にはみ出した分は数えない */
  skipped: number
}

/**
 * 貼り付けを適用する patch の一覧と、飛ばしたセルの数を作る。
 * - 1 値だけ貼ると、選択範囲全体をその値で埋める(Excel と同じ)
 * - 複数値は start を左上として並べ、行・列が足りない分は捨てる
 */
export function pastePatches(grid: string[][], start: CellPos, rect: RangeRect | null, rows: RequestCardShape[], cols: Column[]): PasteResult {
  const single = grid.length === 1 && grid[0]!.length === 1
  const fill = single && isMulti(rect) ? rect : null
  const out = new Map<string, Partial<RequestCardShape>>()
  let skipped = 0
  const put = (r: number, c: number, raw: string) => {
    const card = rows[r]
    const col = cols[c]
    if (!card || !col) return
    // 仕分け済みの受付の両方向の欄は、ボードでは直さない(朝の画面で直す)
    const patch = sortedLocked(card, col.key) ? null : coerceCell(col, raw)
    if (!patch) {
      skipped++
      return
    }
    out.set(card.id, { ...(out.get(card.id) ?? {}), ...patch })
  }
  if (fill) {
    for (let r = fill.r0; r <= fill.r1; r++) for (let c = fill.c0; c <= fill.c1; c++) put(r, c, grid[0]![0]!)
  } else {
    grid.forEach((line, i) => line.forEach((raw, j) => put(start.r + i, start.c + j, raw)))
  }
  return { patches: [...out.entries()].map(([id, patch]) => ({ id, patch })), skipped }
}
