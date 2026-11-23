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
