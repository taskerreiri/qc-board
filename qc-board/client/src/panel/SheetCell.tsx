import type { JSX } from 'react'
import { PRIORITIES, RESULTS } from '@shared/shapes'
import type { Column } from './sheetColumns'

/** 一覧のセル。列の種類に応じて select / input / 読み取り専用の表示に分ける */
export function Cell({
  column,
  value,
  readonly,
  onChange
}: {
  column: Column
  value: string
  readonly: boolean
  onChange: (v: string) => void
}): JSX.Element {
  // 状態('select')は表示だけ。ボードでは動かせない(gembase の受付と依頼から丸めた結果)
  if (column.kind === 'readonly' || column.kind === 'select' || readonly) {
    return <span className="grid__ro">{value || (column.kind === 'readonly' ? '-' : '')}</span>
  }
  if (column.kind === 'priority' || column.kind === 'result') {
    const opts = column.kind === 'priority' ? PRIORITIES : RESULTS
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)} data-col={column.key}>
        {opts.map((s) => (
          <option key={s}>{s}</option>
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

