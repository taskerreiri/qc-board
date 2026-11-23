/**
 * ローカルのポートの扱い(③-A161)。台帳(~/.claude/PORTS.md)に無い固定のポートを試験で取らない。
 * E2E は、OS が選んだ空きポートで起動し(同時に 2 本流しても取り合わない)、README・Dockerfile の記述も「PORT は必須・台帳から採番」に合わせる。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

test('E2E のボードのポートは、固定の値(3123 など)ではなく OS の空きポート', () => {
  const e2e = read('scripts/e2e-sync.mjs')
  assert.equal(/FIXED_PORT|\b3123\b/.test(e2e), false, '固定のポートが残っている')
  assert.match(e2e, /const PORT = await osPort\(\)/)
  assert.equal(/(PORT|port)\s*[:=]\s*(3000|5173|8000|8080)\b/.test(e2e), false, '既定のポートの直書き')
})

test('README の PORT の行は必須(既定なし)・台帳から採番と書き、Dockerfile の実行例は台帳から採番したホストのポートを使う', () => {
  const row = read('README.md')
    .split(/\r?\n/)
    .find((l) => l.startsWith('| `PORT` |'))
  assert.ok(row, 'README に PORT の行が無い')
  assert.match(row, /必須/)
  assert.match(row, /PORTS\.md/)
  assert.equal(/\|\s*3000\s*\|/.test(row), false, '既定 3000 と読める')
  const lines = read('Dockerfile').split(/\r?\n/)
  const at = lines.findIndex((l) => l.startsWith('# 実行:'))
  assert.ok(at >= 0, 'Dockerfile に実行例が無い')
  const run = lines.slice(at, at + 2).join('\n')
  assert.equal(/-p 3000:3000/.test(run), false, '決め打ちのポートの実行例')
  assert.match(run, /PORTS\.md/)
})
