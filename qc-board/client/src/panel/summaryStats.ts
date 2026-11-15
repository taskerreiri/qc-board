import { CLOSED_STATUSES, type RequestCardShape } from '@shared/shapes'
import { DISPLAY_STATES, type DisplayState } from '@shared/vocab'
import { DAY, dueState } from './sheetColumns'

export interface SummaryStats {
  /** 完了・取消を除いたカード(対応中) */
  open: RequestCardShape[]
  /** 納期を過ぎた対応中のカード */
  overdue: RequestCardShape[]
  /** 納期まで 2 日以内の対応中のカード */
  soon: RequestCardShape[]
  urgent: RequestCardShape[]
  /** 完了したカードの、依頼日から終わりまでの日数(依頼日が読めないものは入れない) */
  leadDays: number[]
  avgLead: number | null
  /** 7 つの表示ごとの件数。0 件も含め、DISPLAY_STATES の順 */
  byStatus: Array<readonly [DisplayState, number]>
}

/** 集計ビューの数え方。表示の 7 状態で数え、検査結果は数えない(結果は gembase の持ち物で、ボードは持たない) */
export function summaryStats(cards: RequestCardShape[], today: string): SummaryStats {
  const open = cards.filter((c) => !CLOSED_STATUSES.includes(c.status))
  const leadDays = cards
    .filter((c) => c.status === '完了')
    .map((c) => {
      const end = c.judgedAt || new Date(c.updatedAt).toISOString().slice(0, 10)
      return c.requestedAt ? (Date.parse(end) - Date.parse(c.requestedAt)) / DAY : NaN
    })
    .filter((d) => Number.isFinite(d) && d >= 0)
  return {
    open,
    overdue: open.filter((c) => dueState(c, today) === 'overdue'),
    soon: open.filter((c) => dueState(c, today) === 'soon'),
    urgent: open.filter((c) => c.priority === '至急'),
    leadDays,
    avgLead: leadDays.length ? leadDays.reduce((a, b) => a + b, 0) / leadDays.length : null,
    byStatus: DISPLAY_STATES.map((s) => [s, cards.filter((c) => c.status === s).length] as const)
  }
}
