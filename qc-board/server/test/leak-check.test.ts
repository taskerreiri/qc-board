/**
 * 閉じ忘れの見張り(leak-check.ts)の試験。package.json の test:unit と同じ指定で、作り物の試験ファイルを流して確かめる。
 * 見張りは Node の試験の道具の中の順番に頼っているので、Node を上げて効かなくなったら、ここが落ちる。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')

/** test:unit の指定のまま、対象のファイルだけを source に差し替えて流す */
function runAsTestUnit(source: string): { status: number | null; output: string } {
  const dir = mkdtempSync(join(tmpdir(), 'qc-leak-'))
  try {
    const file = join(dir, 'sample.test.mjs')
    writeFileSync(file, source)
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }
    const [command, ...args] = pkg.scripts['test:unit']!.split(' ')
    assert.equal(command, 'node')
    assert.equal(args.pop(), 'server/test/*.test.ts')
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env['NODE_TEST_CONTEXT'] // 残すと、中の node --test は「試験の中の試験」と見て何も流さない
    const r = spawnSync(process.execPath, [...args, file.replaceAll('\\', '/')], { cwd: ROOT, env, encoding: 'utf8', timeout: 300_000 })
    return { status: r.status, output: `${r.stdout}${r.stderr}` }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

test('test:unit は、タイマー・サーバー・子プロセスを開けたまま終わる試験ファイルを、残った物の名前を出して失敗にする(③-A183 R6-119)', () => {
  // 子は、親が終わって stdin が閉じれば自分で終わる(置き去りにしない)
  const r = runAsTestUnit(`
    import { test } from 'node:test'
    import { createServer } from 'node:net'
    import { spawn } from 'node:child_process'
    test('開けたまま終わる', async () => {
      setInterval(() => {}, 1000)
      await new Promise((r) => createServer().listen(0, '127.0.0.1', r))
      spawn(process.execPath, ['-e', 'process.stdin.on("end", () => process.exit()).resume()'], { stdio: ['pipe', 'ignore', 'ignore'] })
    })
  `)
  assert.equal(r.status, 1, r.output)
  for (const left of ['Timeout +1', 'TCPServerWrap +1', 'ProcessWrap +1', 'PipeWrap +1', 'sample.test.mjs']) assert.ok(r.output.includes(left), `${left}: ${r.output}`)
})

test('閉じかけの物を待つ上限は 30 秒の 1 つの定数。少し遅れて消える物(6 秒の時計)は失敗にしない(③-A183 R6-121)', () => {
  assert.match(readFileSync(join(import.meta.dirname, 'leak-check.ts'), 'utf8'), /^export const SETTLE_MS = 30_000$/m)
  const r = runAsTestUnit(`
    import { test } from 'node:test'
    test('6 秒後に自分で消える時計を残して終わる', () => { setTimeout(() => {}, 6000) })
  `)
  assert.equal(r.status, 0, r.output)
})

test('試験ファイルの after で閉じた物は、閉じ終わるまで待ってから数える(失敗にしない)(③-A183 R6-119)', () => {
  const r = runAsTestUnit(`
    import { after, test } from 'node:test'
    import { createServer } from 'node:net'
    import { spawn } from 'node:child_process'
    const server = createServer()
    const timer = setInterval(() => {}, 1000)
    let child
    after(() => {
      clearInterval(timer)
      server.close()
      child.kill()
    })
    test('開けて、後始末で閉じる', async () => {
      await new Promise((r) => server.listen(0, '127.0.0.1', r))
      child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['pipe', 'pipe', 'pipe'] })
    })
  `)
  assert.equal(r.status, 0, r.output)
})
