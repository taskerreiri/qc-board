import type { Shape } from '@shared/shapes'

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

/** 盤面に出す図形だけを残す */
export function visibleShapes<T extends Shape>(shapes: readonly T[]): T[] {
  return shapes.filter((s) => !isHidden(s))
}
