import type { SlipView } from './types'

/**
 * 検査連絡票の表示モードの保存先。
 *
 * 利用者ごとの設定なので、Yjs 文書にも awareness にも載せない。
 * 文書に入れると同じボードを見ている全員が同じモードに縛られ、
 * awareness に載せると個人の見た目の設定が全員へ配信されて在席一覧が無駄に再構築される。
 *
 * プライベートウィンドウなど localStorage が例外を投げる環境でも画面を落とさないよう、
 * 読み書きの両方を try/catch で囲む(既存の qc.drawerOpen / qc.sheet.cols と同じ規約)。
 */
const KEY = 'qc.slipView'

export function loadSlipView(): SlipView {
  try {
    return localStorage.getItem(KEY) === 'B' ? 'B' : 'A'
  } catch {
    return 'A'
  }
}

export function saveSlipView(v: SlipView): void {
  try {
    localStorage.setItem(KEY, v)
  } catch {
    /* 保存できなくても動作は続ける */
  }
}
