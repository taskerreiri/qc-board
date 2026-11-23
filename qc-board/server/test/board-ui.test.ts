/**
 * 図面ボードの画面まわりの純粋な判定(③-A58 以降)。React・DOM には触れず、client/src の関数を直接試す。
 * 画面の振る舞い(接続が切れたらログインへ戻る・確認の出方・390px 幅の収まり)は scripts/e2e-sync.mjs が見る。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OFFLINE_NOTE, removeCardsMessage, requestCardsToRemove, sessionCheckDue } from '../../client/src/cardView'
import { WS_SESSION_ENDED } from '../../shared/vocab'

test('sessionCheckDue: 4001 以外で 2 回続けて切れたら確かめる。1 回の瞬断・4001(別経路)では確かめない(③-A58)', () => {
  assert.equal(sessionCheckDue(1006, 1), false)
  assert.equal(sessionCheckDue(1006, 2), true)
  assert.equal(sessionCheckDue(undefined, 3), true, 'close コードが無い切れも数える')
  assert.equal(sessionCheckDue(WS_SESSION_ENDED, 5), false)
})

test('OFFLINE_NOTE: 切れている間の変更は保存されないと伝える(③-A58)', () => {
  assert.match(OFFLINE_NOTE, /保存されません/)
})

test('requestCardsToRemove: 依頼カードで、ロックされていない物だけ数える(③-A60)', () => {
  const byId = new Map<string, { type: string; locked?: boolean }>([
    ['a', { type: 'request-card' }],
    ['b', { type: 'request-card', locked: true }],
    ['c', { type: 'note' }],
    ['d', { type: 'request-card' }]
  ])
  assert.equal(requestCardsToRemove(['a', 'b', 'c', 'd', 'zz'], byId), 2)
  assert.equal(requestCardsToRemove(['c'], byId), 0)
  assert.match(removeCardsMessage(3), /^3 枚の依頼カード/)
})
