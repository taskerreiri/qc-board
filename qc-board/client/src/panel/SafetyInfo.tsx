import type { JSX } from 'react'
import { SAFETY_ITEMS_F4, safetyAlerts, safetyFilledCount, type SafetyKeyF4 } from '@shared/inspection'
import type { InspectionSlipShape } from '@shared/shapes'

/**
 * 様式-4 の安全情報(7 項目)。紙は「良・否」または「有・無」に丸を付ける欄。
 *
 * 3 状態(未記入 / 選択肢1 / 選択肢2)で持つ。丸を付けずに提出される運用が実在するため、
 * 既定値をどちらかに寄せると「確認していない」と「確認して良だった」が区別できなくなる。
 * 選択中のチップをもう一度押すと未記入に戻せる。
 */
export function SafetyInfo({
  slip,
  readonly,
  onChange
}: {
  slip: InspectionSlipShape
  readonly: boolean
  onChange: (patch: Partial<InspectionSlipShape>) => void
}): JSX.Element {
  const alerts = safetyAlerts(slip)
  const filled = safetyFilledCount(slip)
  const pick = (key: SafetyKeyF4, v: string) => {
    // 同じ値をもう一度押したら未記入に戻す
    onChange({ [key]: slip[key] === v ? '' : v } as Partial<InspectionSlipShape>)
  }
  return (
    <div className="safety" data-testid="safety-info">
      <div className="panel__head">
        <h3>安全情報</h3>
        <span className="muted" data-testid="safety-filled">
          {filled}/{SAFETY_ITEMS_F4.length} 記入
        </span>
      </div>
      {SAFETY_ITEMS_F4.map((it) => (
        <div className="safety__row" key={it.key}>
          <span className="safety__label" title={it.label}>
            {it.label}
          </span>
          <span className="result-row">
            {it.choices.map((c) => (
              <button
                key={c}
                className="chip chip--safety"
                data-active={slip[it.key] === c}
                data-caution={c === it.caution}
                data-safety={`${it.key}:${c}`}
                disabled={readonly}
                onClick={() => pick(it.key, c)}
              >
                {c}
              </button>
            ))}
          </span>
        </div>
      ))}
      {alerts.length > 0 && (
        <ul className="safety__alerts" data-testid="safety-alerts">
          {alerts.map((a) => (
            <li key={a}>⚠ {a}</li>
          ))}
        </ul>
      )}
    </div>
  )
}
