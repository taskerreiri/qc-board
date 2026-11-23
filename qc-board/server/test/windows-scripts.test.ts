/**
 * 端末常駐の道具(scripts/windows/*.ps1)の試験。pwsh 7 が無い・Windows でなければ飛ばす。
 * - run.ps1: 一時のフォルダに写して流す(本物の .env・dist・data には触れない)。node は一時の cli.mjs の作り物で置き換える
 * - install-task.ps1: -WhatIf で、タスクの部品(動作・契機・設定・主体)を作って引数を確かめるだけ。タスクは登録しない
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..', '..')
const SCRIPTS = join(ROOT, 'scripts', 'windows')
const hasPwsh = process.platform === 'win32' && spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0
const skip = hasPwsh ? false : 'pwsh 7 が使えない(または Windows でない)'

/** qc-board の形の一時フォルダ(scripts/windows/run.ps1 だけ本物の写し)を作って、後始末つきで渡す */
function withBoardDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'qc-win-'))
  try {
    mkdirSync(join(dir, 'scripts', 'windows'), { recursive: true })
    for (const f of ['run.ps1', 'env-helper.ps1']) if (existsSync(join(SCRIPTS, f))) copyFileSync(join(SCRIPTS, f), join(dir, 'scripts', 'windows', f))
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

function runPs1(dir: string, extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env['PORT']
  delete env['QC_DATA_DIR']
  Object.assign(env, extraEnv)
  return spawnSync('pwsh', ['-NoProfile', '-File', join(dir, 'scripts', 'windows', 'run.ps1')], { cwd: tmpdir(), env, encoding: 'utf8', timeout: 60_000 })
}

const logsOf = (dir: string, data = 'data'): string => {
  const d = join(dir, data, 'logs')
  return existsSync(d) ? readdirSync(d).map((f) => readFileSync(join(d, f), 'utf8')).join('\n') : ''
}

test('run.ps1: .env に PORT が無ければ、PORTS.md から採番して .env に書くよう出して終了コード 2(.env の中身は出さない)', { skip }, () => {
  for (const envText of [null, 'QC_GEMBASE_INTAKE_TOKEN=SECRET-VALUE-1\n', 'PORT=\n', '# PORT=8123\n']) {
    withBoardDir((dir) => {
      mkdirSync(join(dir, 'dist', 'client'), { recursive: true })
      if (envText !== null) writeFileSync(join(dir, '.env'), envText)
      const r = runPs1(dir)
      assert.equal(r.status, 2, `${JSON.stringify(envText)}: ${r.stdout}${r.stderr}`)
      assert.ok(r.stdout.includes('~/.claude/PORTS.md から採番して .env に書いて'), r.stdout)
      assert.ok(logsOf(dir).includes('PORTS.md'), 'ログにも残す(タスクスケジューラから流したとき画面が無いため)')
      assert.ok(!(r.stdout + r.stderr + logsOf(dir)).includes('SECRET-VALUE'), '.env の中身を出した')
    })
  }
})

/** tsx の cli.mjs の作り物(受け取った PORT と作業フォルダを JSON で出して、正常終了する)を置く */
function fakeNode(dir: string): void {
  mkdirSync(join(dir, 'dist', 'client'), { recursive: true })
  mkdirSync(join(dir, 'node_modules', 'tsx', 'dist'), { recursive: true })
  writeFileSync(join(dir, 'node_modules', 'tsx', 'dist', 'cli.mjs'), "console.log(JSON.stringify({ port: process.env.PORT ?? null }))\n")
}

test('run.ps1(③-A154): .env の PORT は、BOM つき・引用符つき・CRLF でも読む。PORT="" と PORT=\'\' は無いものとして止まる。読んだ PORT は node へも渡す', { skip }, () => {
  const ok: Array<[string, string]> = [
    ['BOM つき', '\uFEFFPORT=8123\nQC_X=1\n'],
    ['二重引用符', 'PORT="8123"\n'],
    ['一重引用符・前後の空白', "  PORT = '8123'  \n"],
    ['CRLF', 'QC_X=1\r\nPORT=8123\r\n']
  ]
  for (const [label, text] of ok) {
    withBoardDir((dir) => {
      fakeNode(dir)
      writeFileSync(join(dir, '.env'), text)
      const r = runPs1(dir)
      assert.equal(r.status, 0, `${label}: ${r.stdout}${r.stderr}`)
      const started = JSON.parse(logsOf(dir).split('\n').find((l) => l.startsWith('{'))!) as { port: string }
      assert.equal(started.port, '8123', `${label}: node に PORT が渡っていない`)
    })
  }
  for (const [label, text] of [['空の二重引用符', 'PORT=""\n'], ['空の一重引用符', "PORT=''\n"], ['引用符の中が空白だけ', 'PORT="  "\n']] as const) {
    withBoardDir((dir) => {
      fakeNode(dir)
      writeFileSync(join(dir, '.env'), text)
      const r = runPs1(dir)
      assert.equal(r.status, 2, `${label}: ${r.stdout}${r.stderr}`)
      assert.ok(r.stdout.includes('.env に PORT がありません'), r.stdout)
    })
  }
})

test('run.ps1(③-A153): ログは QC_DATA_DIR(環境変数、無ければ .env)の logs/ へ書く', { skip }, () => {
  withBoardDir((dir) => {
    fakeNode(dir)
    writeFileSync(join(dir, '.env'), 'PORT=8123\n')
    const r = runPs1(dir, { QC_DATA_DIR: join(dir, 'd-env') })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.ok(logsOf(dir, 'd-env').includes('run start'), '環境変数の QC_DATA_DIR に書いていない')
    assert.equal(existsSync(join(dir, 'data', 'logs')), false, '既定の data/logs にも書いた')
  })
  withBoardDir((dir) => {
    fakeNode(dir)
    writeFileSync(join(dir, '.env'), `PORT=8123\nQC_DATA_DIR="${join(dir, 'd-file').split('\\').join('/')}"\n`)
    assert.equal(runPs1(dir).status, 0)
    assert.ok(logsOf(dir, 'd-file').includes('run start'), '.env の QC_DATA_DIR に書いていない')
  })
  withBoardDir((dir) => {
    fakeNode(dir)
    writeFileSync(join(dir, '.env'), 'PORT=8123\nQC_DATA_DIR=rel-data\n')
    assert.equal(runPs1(dir).status, 0)
    assert.ok(logsOf(dir, 'rel-data').includes('run start'), '相対の QC_DATA_DIR は qc-board/ からの相対')
  })
})

test('run.ps1(③-A153): 起動のたびに、30 日より古い board-*.log を消す。新しいログ・ほかの名前のファイルは消さない', { skip }, () => {
  withBoardDir((dir) => {
    fakeNode(dir)
    writeFileSync(join(dir, '.env'), 'PORT=8123\n')
    const logs = join(dir, 'data', 'logs')
    mkdirSync(logs, { recursive: true })
    const day = 24 * 3600
    const touch = (name: string, ageDays: number): void => {
      writeFileSync(join(logs, name), 'x')
      const t = Date.now() / 1000 - ageDays * day
      utimesSync(join(logs, name), t, t)
    }
    touch('board-20200101.log', 400)
    touch('board-20201201.log', 31)
    touch('board-20201202.log', 29)
    touch('other.log', 400)
    touch('board-20200101.txt', 400)
    const r = runPs1(dir)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const left = readdirSync(logs).filter((f) => !/^board-\d{8}\.log$/.test(f) || ['board-20201202.log'].includes(f)).sort()
    assert.deepEqual(left, ['board-20200101.txt', 'board-20201202.log', 'other.log'])
    assert.ok(!existsSync(join(logs, 'board-20200101.log')) && !existsSync(join(logs, 'board-20201201.log')))
  })
})

test('run.ps1: dist/client が無ければ「npm run build を先に」を出して終了コード 2', { skip }, () => {
  withBoardDir((dir) => {
    writeFileSync(join(dir, '.env'), 'PORT=8199\n')
    const r = runPs1(dir)
    assert.equal(r.status, 2, r.stdout + r.stderr)
    assert.ok(r.stdout.includes('npm run build を先に'), r.stdout)
    assert.ok(logsOf(dir).includes('npm run build を先に'))
  })
})

test('run.ps1: qc-board/ を作業フォルダにして node --env-file-if-exists=.env … server/src/index.ts を流し、出力(日本語も)を data/logs/board-YYYYMMDD.log へ。終了コードは node のまま', { skip }, () => {
  withBoardDir((dir) => {
    writeFileSync(join(dir, '.env'), 'PORT=8199\nQC_GEMBASE_INTAKE_TOKEN=SECRET-VALUE-2\n')
    mkdirSync(join(dir, 'dist', 'client'), { recursive: true })
    // tsx の cli.mjs の作り物: 受け取った引数と作業フォルダを JSON で出し、日本語を標準出力・標準エラーに出して、終了コード 3 で終わる
    mkdirSync(join(dir, 'node_modules', 'tsx', 'dist'), { recursive: true })
    writeFileSync(
      join(dir, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      [
        'console.log(JSON.stringify({ cwd: process.cwd(), execArgv: process.execArgv, argv: process.argv.slice(2), port: process.env.PORT }))',
        "console.log('[qc-board] 起動の表示(標準出力)')",
        "console.error('[qc-board] 起動できません: 試験(標準エラー)')",
        'process.exit(3)'
      ].join('\n')
    )
    const r = runPs1(dir)
    assert.equal(r.status, 3, r.stdout + r.stderr)
    const logDir = join(dir, 'data', 'logs')
    const files = readdirSync(logDir)
    assert.equal(files.length, 1)
    assert.match(files[0]!, /^board-\d{8}\.log$/)
    const log = readFileSync(join(logDir, files[0]!), 'utf8')
    assert.match(log, /# \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2} run start/)
    assert.match(log, /# \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2} run end exit=3/)
    assert.ok(log.includes('[qc-board] 起動の表示(標準出力)'), log)
    assert.ok(log.includes('[qc-board] 起動できません: 試験(標準エラー)'), log)
    const started = JSON.parse(log.split('\n').find((l) => l.startsWith('{'))!) as { cwd: string; execArgv: string[]; argv: string[]; port: string }
    assert.equal(resolve(started.cwd).toLowerCase(), resolve(dir).toLowerCase(), '作業フォルダが qc-board/ ではない')
    assert.deepEqual(started.execArgv, ['--env-file-if-exists=.env'])
    assert.deepEqual(started.argv, ['server/src/index.ts'])
    assert.equal(started.port, '8199', '.env の PORT が node に渡っていない')
    assert.ok(!(r.stdout + r.stderr + log).includes('SECRET-VALUE'), '.env の中身を出した')
  })
})

test('install-task.ps1 -WhatIf: タスク QcBoard の部品を作って引数を確かめる。登録も削除もしない(LoggedOn・Always とも)', { skip }, () => {
  for (const mode of ['LoggedOn', 'Always']) {
    const r = spawnSync('pwsh', ['-NoProfile', '-File', join(SCRIPTS, 'install-task.ps1'), '-Mode', mode, '-WhatIf'], { encoding: 'utf8', timeout: 60_000 })
    assert.equal(r.status, 0, `${mode}: ${r.stdout}${r.stderr}`)
    assert.ok(r.stdout.includes('QcBoard'), r.stdout)
    assert.ok(/what if/i.test(r.stdout), `${mode}: -WhatIf が効いていない: ${r.stdout}`)
    assert.ok(!r.stdout.includes('registered QcBoard'), `${mode}: 登録した`)
  }
  const bad = spawnSync('pwsh', ['-NoProfile', '-File', join(SCRIPTS, 'install-task.ps1'), '-Mode', 'Sometimes', '-WhatIf'], { encoding: 'utf8', timeout: 60_000 })
  assert.notEqual(bad.status, 0, 'Mode の値の検査が無い')
})

test('install-task.ps1・uninstall-task.ps1 の中身: タスク名 QcBoard・ログオン時と起動時・1 分後に 3 回まで再起動・作業フォルダ・時間切れ無し・pwsh で起動', () => {
  const install = readFileSync(join(SCRIPTS, 'install-task.ps1'), 'utf8')
  const uninstall = readFileSync(join(SCRIPTS, 'uninstall-task.ps1'), 'utf8')
  assert.ok(install.includes("$taskName = 'QcBoard'"), 'install')
  assert.ok(uninstall.includes("@('QcBoardMonitor', 'QcBoard')"), 'uninstall(監視のタスクを先に、次にボード)')
  assert.ok(/ValidateSet\('LoggedOn', 'Always'\)/.test(install))
  assert.ok(install.includes('-AtLogOn') && install.includes('-AtStartup'))
  assert.ok(/-RestartCount 3\b/.test(install) && /-RestartInterval \(New-TimeSpan -Minutes 1\)/.test(install))
  assert.ok(/-WorkingDirectory \$boardDir/.test(install))
  assert.ok(/-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/.test(install), '常駐なので実行時間の上限を外す(既定は 72 時間で止まる)')
  assert.ok(/Get-Command pwsh/.test(install) && !/powershell\.exe/i.test(install))
  assert.ok(/Unregister-ScheduledTask/.test(uninstall))
})
