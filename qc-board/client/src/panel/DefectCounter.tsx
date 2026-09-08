import type { JSX } from 'react'
import { DEFECT_GROUPS_F4, defectField, defectScore, type DefectKeyF4 } from '@shared/inspection'
import type { InspectionLineShape } from '@shared/shapes'

/**
 * 様式-4 の欠陥 13 種の入力。
 *
 * サイドバーの実効幅は約 256px しかないため、13 項目を縦に積むと 400px を超えて
 * 他のフォームを押し出す。重み別の 4 ブロックに分け、各項目はチップ 1 個で表す。
 * 個数が 1 以上の項目にだけ数字バッジを出し、+ / − で増減する。
 *
 * 欄は d_CR / d_UC … と 1 コードずつ独立しているので、
 * 2 人が同じ行の別コードを同時に入力しても片方が消えない。
 */
export function DefectCounter({
  line,
  readonly,
  onChange
}: {
  line: InspectionLineShape
  readonly: boolean
  onChange: (patch: Partial<InspectionLineShape>) => void
}): JSX.Element {
  const score = defectScore(line)
  const bump = (key: DefectKeyF4, d: number) => {
    const f = defectField(key)
    const cur = Number(line[f] ?? 0)
    const next = Math.max(0, cur + d)
    if (next === cur) return
    onChange({ [f]: next } as Partial<InspectionLineShape>)
  }
  return (
    <div className="defects" data-testid="defect-counter">
      {DEFECT_GROUPS_F4.map((g) => (
        <div className="defects__group" key={g.weight}>
          <span className="defects__weight">×{g.weight}</span>
          <div className="defects__chips">
            {g.items.map((d) => {
              const n = Number(line[defectField(d.key)] ?? 0)
              return (
                <span key={d.key} className="defect" data-active={n > 0} data-defect={d.key} title={`${d.label}${d.code ? ` (${d.code})` : ''}　重み ${g.weight}`}>
                  <button className="defect__label" disabled={readonly} onClick={() => bump(d.key, 1)} data-defect-add={d.key}>
                    {d.code || d.label}
                    {n > 0 && <b className="defect__n">{n}</b>}
                  </button>
                  {n > 0 && !readonly && (
                    <button className="defect__minus" onClick={() => bump(d.key, -1)} title="1 減らす" data-defect-sub={d.key}>
                      −
                    </button>
                  )}
                </span>
              )
            })}
          </div>
        </div>
      ))}
      <div className="defects__total" data-testid="defect-total">
        合計 <b>{score}</b>
        <span className="muted">（重み × 個数。合否のしきい値は未確定のため自動判定はしません）</span>
      </div>
    </div>
  )
}
