/**
 * Dockerfile のビルド段(③-A157)。ビルド段は client・shared・server と tsconfig だけをコピーする(scripts/ は無い)ので、
 * 型検査が scripts/ を読む試験(server/test)まで含むと落ちる。Dockerfile の COPY をそのまま再現した作業フォルダで、
 * Dockerfile の型検査の命令を流して通ることを確かめる。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const dockerfile = readFileSync(join(ROOT, 'Dockerfile'), 'utf8')

/** ビルド段(FROM ... AS build から次の FROM まで) */
function buildStage(): string {
  const start = dockerfile.indexOf('AS build')
  assert.ok(start >= 0, 'ビルド段が無い')
  const next = dockerfile.indexOf('\nFROM ', start)
  return dockerfile.slice(start, next < 0 ? undefined : next)
}

test('Dockerfile のビルド段: COPY した物だけの作業フォルダで、型検査の命令(tsc)が通る', { timeout: 180_000 }, () => {
  const stage = buildStage()
  const dir = mkdtempSync(join(tmpdir(), 'qc-docker-'))
  try {
    // COPY <元...> ./<先> を、そのまま再現する(ビルド段の COPY だけ。node_modules は npm ci の代わりに元をつなぐ)
    for (const line of stage.split(/\r?\n/)) {
      const m = line.match(/^COPY (.+) \.\/(\S*)$/)
      if (!m) continue
      const sources = m[1]!.trim().split(/\s+/)
      const dest = m[2]!
      for (const src of sources) cpSync(join(ROOT, src), join(dir, dest === '' || dest.endsWith('/') ? join(dest, src) : dest), { recursive: true })
    }
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'junction')
    // RUN の型検査の命令(npm run typecheck、または npx tsc ...)を取り出して流す(build は vite なので、ここでは型検査だけ)
    const run = stage.split(/\r?\n/).find((l) => l.startsWith('RUN ') && /typecheck|tsc/.test(l))
    assert.ok(run, '型検査の RUN が無い')
    const commands = run.slice(4).split('&&').map((c) => c.trim()).filter((c) => /typecheck|tsc/.test(c))
    for (const command of commands) {
      const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts as Record<string, string>
      const expanded = command === 'npm run typecheck' ? scripts['typecheck']!.split('&&').map((c) => c.trim()) : [command]
      for (const c of expanded) {
        const args = c.replace(/^npx /, '').split(/\s+/)
        const r = spawnSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), ...args.slice(1)], { cwd: dir, encoding: 'utf8' })
        assert.equal(r.status, 0, `${c}\n${r.stdout}${r.stderr}`)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('Dockerfile: 型検査は server/test を含む設定(tsconfig.server.json)ではなく、ビルド用の設定(tsconfig.build.json)で流す', () => {
  const stage = buildStage()
  assert.match(stage, /tsconfig\.build\.json/)
  assert.doesNotMatch(stage, /npm run typecheck/)
  const build = JSON.parse(readFileSync(join(ROOT, 'tsconfig.build.json'), 'utf8')) as { include?: string[]; extends?: string }
  assert.deepEqual(build.include, ['server/src', 'shared'])
})
