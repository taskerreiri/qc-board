import type { Shape } from '@shared/shapes'
import type { SlipView } from './types'

/**
 * 盤面から外れている図形か。アーカイブ済みの依頼カード・検査連絡票とその明細が該当する。
 *
 * 同じ判定が描画・スナップ・PNG 書き出し・ミニマップ・全体表示・当たり判定の
 * 6 箇所に必要になる。式を各所に書き写すと、型が増えたときに一部だけ直して
 * 「アーカイブしたのに盤面に残る」不整合が出るので、ここに 1 つだけ置く。
 *
 * データは残す(一覧と監査ログには出る)。あくまで盤面に描かないだけ。
 */
export function isHidden(s: Shape): boolean {
  switch (s.type) {
    case 'request-card':
    case 'inspection-slip':
    case 'inspection-line':
      return s.archived
    default:
      return false
  }
}

/**
 * 表示モードのせいで最上位に描かない図形か。
 *
 * A モード(紙に忠実)では、明細行は連絡票の中に表として描くので、
 * 単独のカードとしては描かない。図形自体は消えていない — 描く場所が変わるだけ。
 *
 * この判定は描画・PNG 書き出し・当たり判定・ミニマップの 4 経路すべてに効かせる。
 * 描画だけに効かせると、A モードで見えていない明細を掴めてしまい、
 * 矢印の吸着先やコメントの付着先が連絡票か明細かで揺れる。
 */
export function isNested(s: Shape, view: SlipView): boolean {
  return view === 'A' && s.type === 'inspection-line' && !!s.slipId
}

/** 盤面に出す図形だけを残す。view を渡すと表示モードによる入れ子も除く */
export function visibleShapes<T extends Shape>(shapes: readonly T[], view?: SlipView): T[] {
  return shapes.filter((s) => !isHidden(s) && !(view && isNested(s, view)))
}
