import type { JSX } from 'react'
import { PRIORITIES } from '@shared/shapes'
import { INSP_METHODS } from '@shared/vocab'
import type { BadgeTone } from '../cardView'
import { WRITABLE_KINDS, type Column } from './sheetColumns'

/** 一覧のセル。書ける種類(WRITABLE_KINDS)だけ select / input にし、受付番号・状態・同期は読むだけの表示にする */
export function Cell({
  column,
  value,
  readonly,
  tone,
  onChange
}: {
  column: Column
  value: string
  readonly: boolean
  /** 同期の列だけ: 札の調子(色分け) */
  tone?: BadgeTone
  onChange: (v: string) => void
}): JSX.Element {
  if (readonly || !WRITABLE_KINDS.includes(column.kind)) {
    return (
      <span className="grid__ro" data-tone={column.kind === 'sync' ? tone : undefined} title={value}>
        {value || (column.kind === 'readonly' ? '-' : '')}
      </span>
    )
  }
  if (column.kind === 'priority' || column.kind === 'method') {
    const opts = column.kind === 'priority' ? PRIORITIES : ['', ...INSP_METHODS]
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)} data-col={column.key}>
        {opts.map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </select>
    )
  }
  return (
    <input
      type={column.kind === 'date' ? 'date' : 'text'}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onFocus={(e) => e.target.select()}
      data-col={column.key}
    />
  )
}
