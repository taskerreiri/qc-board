import type { RequestCardShape } from '../../../shared/shapes'

/**
 * カードの状態の見せ方(フォームの完了画面が番号を待つのと、受付の操作の応答に使う)。
 * 守る欄の一部だけで、受付の中身は返さない。フォームの道(rooms.ts)と受付の操作の道(intake-state.ts)の両方がここから読む
 */
export function cardView(card: RequestCardShape) {
  return { no: card.no, syncState: card.syncState, syncError: card.syncError, status: card.status, intakeState: card.intakeState }
}
