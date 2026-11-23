import type { RequestCardShape } from '../../../shared/shapes'

/** 依頼者に見せる、同期の失敗の理由の固定の文(gembase が返した文・欄のコードは詳細として管理者にだけ見せる) */
export const MSG_REQUESTER_SYNC_ERROR = '確認が必要です。担当にお問い合わせください'

/**
 * カードの状態の見せ方(フォームの完了画面が番号を待つのと、受付の操作の応答に使う)。
 * 守る欄の一部だけで、受付の中身は返さない。フォームの道(rooms.ts)と受付の操作の道(intake-state.ts)の両方がここから読む
 */
export function cardView(card: RequestCardShape, viewer: 'admin' | 'requester') {
  // syncError は gembase が断った理由(欄のコード・内部の言い回し)を含みうる。依頼者には理由があることだけ伝え、詳細は管理者に限る
  const syncError = viewer === 'admin' || card.syncError.trim() === '' ? card.syncError : MSG_REQUESTER_SYNC_ERROR
  return { no: card.no, syncState: card.syncState, syncError, status: card.status, intakeState: card.intakeState }
}
