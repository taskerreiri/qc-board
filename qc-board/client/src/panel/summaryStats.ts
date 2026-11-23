import { CLOSED_STATUSES, todayString, type RequestCardShape } from '@shared/shapes'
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
  /** 完了したカードの、依頼日から完了になった日までの日数(依頼日・完了の時刻が読めないものは入れない) */
  leadDays: number[]
  avgLead: number | null
  /** 完了なのに完了の時刻(closedAt)が無く、リードタイムを測れなかったカードの数(平均には入れない) */
  unknownLead: number
  /** 7 つの表示ごとの件数。0 件も含め、DISPLAY_STATES の順 */
  byStatus: Array<readonly [DisplayState, number]>
}

/** 集計ビューの数え方。表示の 7 状態で数え、検査結果は数えない(結果は gembase の持ち物で、ボードは持たない) */
export function summaryStats(cards: RequestCardShape[], today: string): SummaryStats {
  const open = cards.filter((c) => !CLOSED_STATUSES.includes(c.status))
  const leadDays = cards
    .filter((c) => c.status === '完了')
    .map((c) => {
      // 終わりの日は、完了になった時刻(closedAt)のローカル日付。最後の編集(updatedAt)は完了後の直しでも進むので使わない。
      // closedAt が 0(古い保存データなど)の完了は、いつ終わったか分からないので測らない
      return c.requestedAt && c.closedAt > 0 ? (Date.parse(todayString(new Date(c.closedAt))) - Date.parse(c.requestedAt)) / DAY : NaN
    })
    .filter((d) => Number.isFinite(d) && d >= 0)
  return {
    open,
    overdue: open.filter((c) => dueState(c, today) === 'overdue'),
    soon: open.filter((c) => dueState(c, today) === 'soon'),
    urgent: open.filter((c) => c.priority === '至急'),
    leadDays,
    unknownLead: cards.filter((c) => c.status === '完了' && !(c.closedAt > 0)).length,
    avgLead: leadDays.length ? leadDays.reduce((a, b) => a + b, 0) / leadDays.length : null,
    byStatus: DISPLAY_STATES.map((s) => [s, cards.filter((c) => c.status === s).length] as const)
  }
}

/** 平均リードタイムのタイルの下の文。測れなかった完了があれば、その数も添える(黙って母数から外さない) */
export function leadTimeNote(measured: number, unknown: number): string {
  return `完了 ${measured} 件から${unknown > 0 ? ` · ほか ${unknown} 件は時刻不明` : ''}`
}
