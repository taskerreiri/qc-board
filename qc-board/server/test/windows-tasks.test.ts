/**
 * タスクスケジューラの登録(install-task.ps1)と起動の監視(monitor.ps1)の試験(③-A71・③-A72)。
 * タスクスケジューラの cmdlet は、同名の関数で差し替えて(関数は cmdlet より先に解決される)呼ばれ方を記録する。本物のタスクには触れない。
 * pwsh 7 が無い・Windows でなければ飛ばす。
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

/** タスクスケジューラの cmdlet の差し替え。呼ばれた順を $calls に残し、最後に JSON で出す */
const MOCK = String.raw`
$global:calls = New-Object System.Collections.ArrayList
$global:states = @{}
function TaskState([string]$n) { if ($global:states.ContainsKey($n)) { $global:states[$n] } else { $env:T_STATE } }
$global:failRegister = ($env:T_FAIL -eq '1')
function Get-ScheduledTask { param([string]$TaskName) [void]$global:calls.Add("Get:$TaskName"); $s = TaskState $TaskName; if ($s -eq 'none') { return $null }; [pscustomobject]@{ TaskName = $TaskName; State = $s } }
function Export-ScheduledTask { param([string]$TaskName) [void]$global:calls.Add("Export:$TaskName"); '<Task>old</Task>' }
function Stop-ScheduledTask { param([string]$TaskName) [void]$global:calls.Add("Stop:$TaskName"); if ($env:T_STOP_STUCK -ne '1') { $global:states[$TaskName] = 'Ready' } }
function Start-Sleep { param($Milliseconds, $Seconds) }
$global:triggers = New-Object System.Collections.ArrayList
function Start-ScheduledTask { param([string]$TaskName) [void]$global:calls.Add("Start:$TaskName") }
function Unregister-ScheduledTask { param([string]$TaskName, $Confirm) [void]$global:calls.Add("Unregister:$TaskName"); $global:states[$TaskName] = 'none' }
function Register-ScheduledTask { param([string]$TaskName, $Action, $Trigger, $Settings, $Principal, [string]$Xml)
  if ($Xml) { [void]$global:calls.Add("RegisterXml:$($TaskName):$Xml"); $global:states[$TaskName] = 'Ready'; return }
  if ($global:failRegister -and $TaskName -eq 'QcBoard') { [void]$global:calls.Add("RegisterFailed:$TaskName"); throw 'Register failed (access denied)' }
  [void]$global:calls.Add("Register:$TaskName"); $global:states[$TaskName] = 'Ready' }
function New-ScheduledTaskAction { param([Parameter(ValueFromRemainingArguments)]$Rest) 'action' }
function New-ScheduledTaskTrigger { param([Parameter(ValueFromRemainingArguments)]$Rest) [void]$global:triggers.Add(($Rest | ForEach-Object { "$_" }) -join ' '); 'trigger' }
function New-ScheduledTaskSettingsSet { param([Parameter(ValueFromRemainingArguments)]$Rest) 'settings' }
function New-ScheduledTaskPrincipal { param([Parameter(ValueFromRemainingArguments)]$Rest) 'principal' }
`

interface Run {
  status: number
  triggers: string[]
  calls: string[]
  error: string
  stdout: string
}

/** script を、差し替えた cmdlet のもとで流す。前処理(pre)と後処理(post)は pwsh の文 */
function runMocked(script: string, args: string, env: Record<string, string>, dir: string, pre = ''): Run {
  const driver = join(dir, 'driver.ps1')
  writeFileSync(
    driver,
    `${MOCK}\n${pre}\n$code = 0; $err = ''\ntry { & '${script.split('\\').join('/')}' ${args} } catch { $code = 1; $err = $_.Exception.Message }\n` +
      `Write-Output ('@@RESULT@@' + (ConvertTo-Json -Compress @{ code = $code; error = $err; calls = @($global:calls); triggers = @($global:triggers) }))\n`
  )
  const r = spawnSync('pwsh', ['-NoProfile', '-File', driver], { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 90_000 })
  const line = r.stdout.split('\n').find((l) => l.startsWith('@@RESULT@@'))
  assert.ok(line, `結果の行が無い: ${r.stdout}${r.stderr}`)
  const parsed = JSON.parse(line.slice('@@RESULT@@'.length)) as { code: number; error: string; calls: string[]; triggers: string[] }
  return { status: parsed.code, calls: parsed.calls, triggers: parsed.triggers, error: parsed.error, stdout: r.stdout }
}

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'qc-task-'))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

const withoutGets = (calls: string[]): string[] => calls.filter((c) => !c.startsWith('Get:') && !c.startsWith('Host:'))
const INSTALL = join(SCRIPTS, 'install-task.ps1')

test('install-task.ps1(③-A71): 既存のタスクがあれば、先に XML へ退避し、動いていれば止めてから外し、新しく登録する', { skip }, () => {
  withDir((dir) => {
    const r = runMocked(INSTALL, '-Mode LoggedOn', { T_STATE: 'Running' }, dir)
    assert.equal(r.status, 0, r.error)
    assert.deepEqual(withoutGets(r.calls), ['Export:QcBoard', 'Stop:QcBoard', 'Unregister:QcBoard', 'Register:QcBoard'])
  })
})

test('install-task.ps1(③-A71): 登録が失敗したら、退避した XML で元のタスクを戻してから失敗を伝える(動いていたタスクが消えたままにならない)', { skip }, () => {
  withDir((dir) => {
    const r = runMocked(INSTALL, '-Mode LoggedOn', { T_STATE: 'Running', T_FAIL: '1' }, dir)
    assert.equal(r.status, 1, '失敗を握りつぶした')
    assert.match(r.error, /Register failed/)
    assert.deepEqual(withoutGets(r.calls), ['Export:QcBoard', 'Stop:QcBoard', 'Unregister:QcBoard', 'RegisterFailed:QcBoard', 'RegisterXml:QcBoard:<Task>old</Task>'])
    assert.ok(/restored/i.test(r.stdout), r.stdout)
  })
})

test('install-task.ps1(③-A71): 既存が無ければ、退避も取り外しもせず登録するだけ。止まっているタスクは止めない', { skip }, () => {
  withDir((dir) => {
    const fresh = runMocked(INSTALL, '-Mode Always', { T_STATE: 'none' }, dir)
    assert.equal(fresh.status, 0, fresh.error)
    assert.deepEqual(withoutGets(fresh.calls), ['Register:QcBoard'])
    const idle = runMocked(INSTALL, '-Mode LoggedOn', { T_STATE: 'Ready' }, dir)
    assert.deepEqual(withoutGets(idle.calls), ['Export:QcBoard', 'Unregister:QcBoard', 'Register:QcBoard'])
  })
})

test('install-task.ps1(③-A71): 退避した XML はファイルにも残す(戻しも失敗したとき、手で戻せる)', { skip }, () => {
  withDir((dir) => {
    const r = runMocked(INSTALL, '-Mode LoggedOn', { T_STATE: 'Ready', TEMP: dir, TMP: dir }, dir)
    assert.equal(r.status, 0, r.error)
    const saved = readFileSyncSafe(join(dir, 'QcBoard-task-backup.xml'))
    assert.equal(saved.trim(), '<Task>old</Task>')
  })
})

function readFileSyncSafe(path: string): string {
  assert.ok(existsSync(path), `${path} が無い`)
  return readFileSync(path, 'utf8')
}

// ---- ③-A72: 起動の監視 ----

/** monitor.ps1 を流すための qc-board の形の一時フォルダ(.env に PORT) */
function withMonitorDir(fn: (dir: string, data: string) => void): void {
  withDir((dir) => {
    mkdirSync(join(dir, 'scripts', 'windows'), { recursive: true })
    for (const f of ['monitor.ps1', 'env-helper.ps1']) if (existsSync(join(SCRIPTS, f))) copyFileSync(join(SCRIPTS, f), join(dir, 'scripts', 'windows', f))
    writeFileSync(join(dir, '.env'), 'PORT=8123\n')
    fn(dir, join(dir, 'data'))
  })
}

/** Invoke-WebRequest の差し替え: T_HEALTH=ok なら 200、それ以外は接続できない */
const HEALTH_MOCK = String.raw`
function Invoke-WebRequest { param([string]$Uri, [int]$TimeoutSec, [switch]$UseBasicParsing, $Headers) [void]$global:calls.Add("Health:$Uri"); $hh = if ($Headers) { $Headers['Host'] } else { '' }; [void]$global:calls.Add("Host:$hh"); if ($env:T_HEALTH -eq 'ok' -or ($env:T_HEALTH_URI -and $env:T_HEALTH_URI -eq $Uri)) { return [pscustomobject]@{ StatusCode = 200 } }; throw 'connection refused' }
`

function runMonitor(dir: string, env: Record<string, string>) {
  return runMocked(join(dir, 'scripts', 'windows', 'monitor.ps1'), '', env, dir, HEALTH_MOCK)
}

test('monitor.ps1(③-A72): /api/health が答えれば何もしない(ログも増やさない)', { skip }, () => {
  withMonitorDir((dir, data) => {
    const r = runMonitor(dir, { T_STATE: 'Running', T_HEALTH: 'ok' })
    assert.equal(r.status, 0, r.error)
    assert.deepEqual(withoutGets(r.calls), ['Health:http://127.0.0.1:8123/api/health'])
    assert.equal(existsSync(join(data, 'logs')), false)
  })
})

test('monitor.ps1(③-A72): 答えず、タスクが動いていなければ(止まっている・再起動の回数を使い切った)起動し、ログに残す', { skip }, () => {
  withMonitorDir((dir, data) => {
    const r = runMonitor(dir, { T_STATE: 'Ready', T_HEALTH: 'down' })
    assert.equal(r.status, 0, r.error)
    assert.deepEqual(withoutGets(r.calls), ['Health:http://127.0.0.1:8123/api/health', 'Start:QcBoard'])
    assert.match(monitorLog(join(data, 'logs')), /starting QcBoard/)
  })
})

/** logs/ の board-monitor-YYYYMMDD.log の中身(日付は端末の日付なので、名前では選ばない) */
function monitorLog(dir: string): string {
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => /^board-monitor-\d{8}\.log$/.test(f))
        .map((f) => readFileSync(join(dir, f), 'utf8'))
        .join('\n')
    : ''
}

test('monitor.ps1(③-A72): 答えないがタスクは動いている間は、起動中・処理中かもしれないので待つ。3 回続けて答えなければ止めて起動し直す。答えれば数え直す', { skip }, () => {
  withMonitorDir((dir) => {
    const down = (): ReturnType<typeof runMonitor> => runMonitor(dir, { T_STATE: 'Running', T_HEALTH: 'down' })
    assert.deepEqual(withoutGets(down().calls), ['Health:http://127.0.0.1:8123/api/health'])
    assert.deepEqual(withoutGets(down().calls), ['Health:http://127.0.0.1:8123/api/health'])
    const third = down()
    assert.deepEqual(withoutGets(third.calls), ['Health:http://127.0.0.1:8123/api/health', 'Stop:QcBoard', 'Start:QcBoard'])
    // 答えたら数え直す: 次に 2 回答えなくても起動し直さない
    runMonitor(dir, { T_STATE: 'Running', T_HEALTH: 'ok' })
    down()
    assert.deepEqual(withoutGets(down().calls), ['Health:http://127.0.0.1:8123/api/health'])
  })
})

test('monitor.ps1(③-A72): 保守中の印(<QC_DATA_DIR>/MAINTENANCE)があるときと、タスクが無効・未登録のときは起動しない。PORT が分からなければ失敗で終わる', { skip }, () => {
  withMonitorDir((dir, data) => {
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'MAINTENANCE'), '')
    const m = runMonitor(dir, { T_STATE: 'Ready', T_HEALTH: 'down' })
    assert.deepEqual(withoutGets(m.calls), [], '保守中なのに起動を試みた')
    rmSync(join(data, 'MAINTENANCE'))
    assert.deepEqual(withoutGets(runMonitor(dir, { T_STATE: 'Disabled', T_HEALTH: 'down' }).calls), ['Health:http://127.0.0.1:8123/api/health'])
    assert.deepEqual(withoutGets(runMonitor(dir, { T_STATE: 'none', T_HEALTH: 'down' }).calls), ['Health:http://127.0.0.1:8123/api/health'])
    writeFileSync(join(dir, '.env'), 'QC_X=1\n')
    const noPort = runMonitor(dir, { T_STATE: 'Ready', T_HEALTH: 'down' })
    assert.equal(noPort.status, 1)
    assert.match(noPort.error, /PORT/)
  })
})

test('install-task.ps1 -WithMonitor(③-A72): 5 分ごとの監視タスク QcBoardMonitor も登録する(既定では登録しない)。uninstall-task.ps1 は両方を外す', { skip }, () => {
  withDir((dir) => {
    const plain = runMocked(INSTALL, '-Mode LoggedOn', { T_STATE: 'none' }, dir)
    assert.deepEqual(withoutGets(plain.calls), ['Register:QcBoard'])
    const withMonitor = runMocked(INSTALL, '-Mode LoggedOn -WithMonitor', { T_STATE: 'none' }, dir)
    assert.deepEqual(withoutGets(withMonitor.calls), ['Register:QcBoard', 'Register:QcBoardMonitor'])
    const uninstall = runMocked(join(SCRIPTS, 'uninstall-task.ps1'), '', { T_STATE: 'Running' }, dir)
    assert.ok(withoutGets(uninstall.calls).includes('Unregister:QcBoardMonitor') && withoutGets(uninstall.calls).includes('Unregister:QcBoard'), uninstall.calls.join(','))
  })
})

// ---- ③-A71 follow-up: 止められない間は取り替えない ----
test('install-task.ps1(③-A71): 停止を待っても古いタスクが動いたままなら、外さず(古い node がポートを持ったまま)、元のタスクを残して分かる文で失敗する', { skip }, () => {
  withDir((dir) => {
    const r = runMocked(INSTALL, '-Mode LoggedOn', { T_STATE: 'Running', T_STOP_STUCK: '1' }, dir)
    assert.equal(r.status, 1, '失敗にならなかった')
    assert.match(r.error, /still running/i)
    assert.match(r.error, /QcBoard/)
    assert.deepEqual(withoutGets(r.calls), ['Export:QcBoard', 'Stop:QcBoard'], '外した・登録した')
  })
})

// ---- ③-A72 follow-up: 監視の細部 ----
const HEALTH = 'Health:http://127.0.0.1:8123/api/health'

test('install-task.ps1 -WithMonitor(③-A72): 監視の繰り返しは、期間(RepetitionDuration)を長く(3650 日)明示する', { skip }, () => {
  withDir((dir) => {
    const r = runMocked(INSTALL, '-Mode LoggedOn -WithMonitor', { T_STATE: 'none' }, dir)
    const monitor = r.triggers.find((t) => /-RepetitionInterval/.test(t))
    assert.ok(monitor, r.triggers.join(' | '))
    assert.match(monitor, /-RepetitionDuration 3650\.00:00:00/)
    assert.match(monitor, /-RepetitionInterval 00:05:00/)
  })
})

test('monitor.ps1(③-A72): MAINTENANCE は 2 時間までは有効。2 時間より古い物は、消し忘れとして無視して監視する', { skip }, () => {
  withMonitorDir((dir, data) => {
    mkdirSync(data, { recursive: true })
    const flag = join(data, 'MAINTENANCE')
    writeFileSync(flag, '')
    const recent = new Date(Date.now() - 119 * 60_000)
    utimesSync(flag, recent, recent)
    assert.deepEqual(withoutGets(runMonitor(dir, { T_STATE: 'Ready', T_HEALTH: 'down' }).calls), [], '2 時間以内の MAINTENANCE を無視した')
    const old = new Date(Date.now() - 121 * 60_000)
    utimesSync(flag, old, old)
    assert.deepEqual(withoutGets(runMonitor(dir, { T_STATE: 'Ready', T_HEALTH: 'down' }).calls), [HEALTH, 'Start:QcBoard'])
    assert.match(monitorLog(join(data, 'logs')), /MAINTENANCE.*(older|stale)/i, '無視した理由をログに残す')
  })
})

test('monitor.ps1(③-A72): QC_HOST が別のアドレスなら、そのアドレスと 127.0.0.1 の両方に聞く(Host は 127.0.0.1:PORT)。どちらかが答えれば、止めも起動もしない', { skip }, () => {
  withMonitorDir((dir) => {
    writeFileSync(join(dir, '.env'), 'PORT=8123\nQC_HOST=192.168.1.5\n')
    const only = runMonitor(dir, { T_STATE: 'Running', T_HEALTH_URI: 'http://192.168.1.5:8123/api/health' })
    assert.equal(only.status, 0, only.error)
    assert.deepEqual(
      only.calls.filter((c) => c.startsWith('Health:')),
      [HEALTH, 'Health:http://192.168.1.5:8123/api/health']
    )
    assert.ok(only.calls.includes('Host:127.0.0.1:8123'), 'Host ヘッダ(ボードは Host を検査する)を付けていない')
    assert.equal(withoutGets(only.calls).some((c) => c.startsWith('Start:') || c.startsWith('Stop:')), false, '答えているボードを止めた')
    // 全部答えなければ、これまでどおり
    const none = runMonitor(dir, { T_STATE: 'Ready', T_HEALTH: 'down' })
    assert.ok(none.calls.includes('Start:QcBoard'))
  })
})

test('monitor.ps1(③-A72): QC_HOST が 0.0.0.0・:: ・127.0.0.1 なら 127.0.0.1 だけ。IPv6 は角括弧つき。環境変数の QC_HOST が .env より先', { skip }, () => {
  withMonitorDir((dir) => {
    for (const host of ['0.0.0.0', '::', '127.0.0.1']) {
      writeFileSync(join(dir, '.env'), `PORT=8123\nQC_HOST=${host}\n`)
      // 答えない・タスクは無効(何もしない)にして、聞いた先だけを見る
      const r = runMonitor(dir, { T_STATE: 'Disabled', T_HEALTH: 'down' })
      assert.deepEqual(r.calls.filter((c) => c.startsWith('Health:')), [HEALTH], host)
    }
    writeFileSync(join(dir, '.env'), 'PORT=8123\nQC_HOST=::1\n')
    assert.deepEqual(runMonitor(dir, { T_STATE: 'Disabled', T_HEALTH: 'down' }).calls.filter((c) => c.startsWith('Health:')), [HEALTH, 'Health:http://[::1]:8123/api/health'])
    writeFileSync(join(dir, '.env'), 'PORT=8123\nQC_HOST=192.168.1.5\n')
    assert.deepEqual(runMonitor(dir, { T_STATE: 'Disabled', T_HEALTH: 'down', QC_HOST: '10.0.0.7' }).calls.filter((c) => c.startsWith('Health:')), [HEALTH, 'Health:http://10.0.0.7:8123/api/health'])
  })
})

test('monitor.ps1(③-A72): 起動し直しを 3 回続けても答えなければ、30 分は試さず(理由をログに)、30 分後に試す。答えたら数え直す', { skip }, () => {
  withMonitorDir((dir, data) => {
    const down = (): ReturnType<typeof runMonitor> => runMonitor(dir, { T_STATE: 'Ready', T_HEALTH: 'down' })
    for (let i = 0; i < 3; i++) assert.deepEqual(withoutGets(down().calls), [HEALTH, 'Start:QcBoard'], `${i + 1} 回目`)
    const fourth = down()
    assert.deepEqual(withoutGets(fourth.calls), [HEALTH], '待つはずが、また起動した')
    assert.match(monitorLog(join(data, 'logs')), /backoff/i)
    assert.match(monitorLog(join(data, 'logs')), /30 minutes/)
    // 30 分より前はまだ待つ。30 分を過ぎたら、もう 1 回試す
    const stateFile = join(data, 'logs', 'monitor.state')
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { restarts: number; lastRestartEpoch: number }
    assert.equal(state.restarts, 3)
    writeFileSync(stateFile, JSON.stringify({ ...state, lastRestartEpoch: Math.floor((Date.now() - 29 * 60_000) / 1000) }))
    assert.deepEqual(withoutGets(down().calls), [HEALTH])
    writeFileSync(stateFile, JSON.stringify({ ...state, lastRestartEpoch: Math.floor((Date.now() - 31 * 60_000) / 1000) }))
    assert.deepEqual(withoutGets(down().calls), [HEALTH, 'Start:QcBoard'])
    // 答えたら数え直す: 次の停止ではすぐ起動する
    runMonitor(dir, { T_STATE: 'Ready', T_HEALTH: 'ok' })
    assert.deepEqual(withoutGets(down().calls), [HEALTH, 'Start:QcBoard'])
  })
})

// ---- ③-A72 follow-up 2: 取り替えの間は MAINTENANCE を置いて、監視が起こし直さないようにする ----
const SEE_FLAG = String.raw`
function Stop-ScheduledTask { param([string]$TaskName) [void]$global:calls.Add("Stop:$TaskName"); [void]$global:calls.Add("Flag:" + (Test-Path (Join-Path $env:QC_DATA_DIR 'MAINTENANCE'))); if ($env:T_STOP_STUCK -ne '1') { $global:states[$TaskName] = 'Ready' } }
function Unregister-ScheduledTask { param([string]$TaskName, $Confirm) [void]$global:calls.Add("Unregister:$TaskName"); [void]$global:calls.Add("Flag:" + (Test-Path (Join-Path $env:QC_DATA_DIR 'MAINTENANCE'))); $global:states[$TaskName] = 'none' }
`

test('install-task.ps1(③-A72): QcBoard を止めて取り替える間は <QC_DATA_DIR>/MAINTENANCE を置き(監視が 15 秒の待ちの間に起こし直さない)、終わったら(失敗しても)消す', { skip }, () => {
  for (const stuck of ['', '1']) {
    withDir((dir) => {
      const data = join(dir, 'data')
      const flag = join(data, 'MAINTENANCE')
      const r = runMocked(INSTALL, '-Mode LoggedOn', { T_STATE: 'Running', QC_DATA_DIR: data, ...(stuck ? { T_STOP_STUCK: '1' } : {}) }, dir, SEE_FLAG)
      assert.equal(r.status, stuck ? 1 : 0, r.error)
      const flags = r.calls.filter((c) => c.startsWith('Flag:'))
      assert.ok(flags.length >= 1 && flags.every((c) => c === 'Flag:True'), `取り替えの間に印が無い: ${r.calls.join(' ')}`)
      assert.equal(existsSync(flag), false, '終わったあとに印が残った')
    })
  }
})

test('install-task.ps1(③-A72): 既に人が置いた MAINTENANCE は消さない。既存のタスクが無ければ印は作らない', { skip }, () => {
  withDir((dir) => {
    const data = join(dir, 'data')
    mkdirSync(data, { recursive: true })
    writeFileSync(join(data, 'MAINTENANCE'), 'by hand')
    const r = runMocked(INSTALL, '-Mode LoggedOn', { T_STATE: 'Running', QC_DATA_DIR: data }, dir)
    assert.equal(r.status, 0, r.error)
    assert.equal(readFileSync(join(data, 'MAINTENANCE'), 'utf8'), 'by hand')
  })
  withDir((dir) => {
    const data = join(dir, 'data')
    const r = runMocked(INSTALL, '-Mode LoggedOn', { T_STATE: 'none', QC_DATA_DIR: data }, dir, SEE_FLAG)
    assert.equal(r.status, 0, r.error)
    assert.equal(existsSync(join(data, 'MAINTENANCE')), false)
  })
})
