import type { JSX } from 'react'
import type { BoardEditor } from './editor'
import { useEditorSnapshot } from './hooks'

/**
 * 検査連絡票の見せ方の切り替え。
 *
 * A: 紙に忠実 — 連絡票 1 枚 = カード 1 枚。明細はその中に表として並ぶ
 * B: 部材単位 — 明細 1 行 = カード 1 枚。部材ごとに動かせる
 *
 * 保存されるデータは両モードで同じ。描く場所が変わるだけなので、
 * 同じボードを別々のモードで見ても支障はない。設定はこの端末にだけ残る。
 * 閲覧者にも使わせる(見た目の設定であって、書き込みではないため)。
 */
export function SlipViewToggle({ editor }: { editor: BoardEditor }): JSX.Element | null {
  const snap = useEditorSnapshot(editor)
  // 連絡票が 1 枚も無いボードでは出さない(既存の使い方を邪魔しない)
  const hasSlip = snap.allShapes.some((s) => s.type === 'inspection-slip')
  if (!hasSlip) return null
  const v = snap.slipView
  return (
    <button
      className="link"
      onClick={() => editor.setSlipView(v === 'A' ? 'B' : 'A')}
      data-testid="slip-view-toggle"
      data-slip-view={v}
      title={v === 'A' ? '明細を部材ごとのカードに分けて表示します' : '明細を連絡票の中にまとめて表示します'}
    >
      {v === 'A' ? '連絡票: 帳票' : '連絡票: 部材別'}
    </button>
  )
}
