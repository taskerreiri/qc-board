import type { Shape } from '@shared/shapes'
import { removeCardsMessage, requestCardsToRemove } from '../cardView'

/** 依頼カードを含む削除の前に、枚数を出して確かめる(含まなければそのまま true)。取り消されたら false */
export function confirmRemoveCards(ids: string[], byId: ReadonlyMap<string, Shape>): boolean {
  const n = requestCardsToRemove(ids, byId)
  return n === 0 || window.confirm(removeCardsMessage(n))
}
