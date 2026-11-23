/**
 * docs/deploy.md の手順の試験(手順書が、守るべき一言を落とさないこと)。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const deploy = readFileSync(resolve(import.meta.dirname, '..', '..', 'docs', 'deploy.md'), 'utf8')
/** `## <見出し>` から次の `## ` までの本文 */
function section(title: string): string {
  const start = deploy.indexOf(`\n## ${title}`)
  assert.ok(start >= 0, `見出し ${title} が無い`)
  const next = deploy.indexOf('\n## ', start + 4)
  return deploy.slice(start, next < 0 ? undefined : next)
}

test('deploy.md(③-A156): 更新は inspection-dx の入れ替えスクリプトを使うと書き、常駐の worktree での git pull を手順にしない', () => {
  const s7 = section('7. 更新(新しい版を入れる)')
  assert.match(s7, /tools\/rollout\/qc-board-upgrade\.ps1/)
  assert.match(s7, /git pull. はしない/)
  // コードブロックに git pull を置かない(手順として流せる形で残さない)
  assert.equal(/```[^`]*git pull[^`]*```/.test(s7), false)
})

test('deploy.md(③-A155): バックアップから戻す手順は、先にブラウザの画面を全部閉じ、戻したあとはログインから入り直すと書く(2 か所: §6 の復旧と、壊れたボードの手順 2)', () => {
  const s6 = section('6. バックアップと復旧')
  const restore = s6.split('\n').find((l) => l.startsWith('- 復旧:'))
  assert.ok(restore, '復旧の行が無い')
  assert.match(restore, /画面を全部閉じ/)
  assert.match(restore, /ログインから入り直/)
  const broken = s6.split('\n').find((l) => l.startsWith('2. バックアップ:'))
  assert.ok(broken, '壊れたボードの手順 2 が無い')
  assert.match(broken, /画面を閉じ/)
  assert.match(broken, /ログインから入り直/)
})

test('deploy.md(③-A72): 監視のタスクの説明に、保守のとき止める方法と、実機での確認がまだであることを書く', () => {
  const s4 = section('4. 常駐(タスクスケジューラ)')
  assert.match(s4, /QcBoardMonitor/)
  assert.match(s4, /MAINTENANCE/)
  assert.match(s4, /Disable-ScheduledTask -TaskName QcBoardMonitor/)
  assert.match(s4, /実機での確認はまだ/)
  assert.match(s4, /<QC_DATA_DIR>\/MAINTENANCE/)
  assert.match(s4, /2 時間より古い/)
  assert.match(s4, /backoff/)
  assert.match(s4, /QC_HOST/)
})

test('deploy.md(③-A126): QC_ALLOW_NEW_CLIENT_KEY は 1 回限りで、印のファイル名と消し方を書く', () => {
  const s6 = section('6. バックアップと復旧')
  assert.match(s6, /1 回限り/)
  assert.match(s6, /client-key\.minted-by-override/)
  assert.match(s6, /自分で消して/)
})
