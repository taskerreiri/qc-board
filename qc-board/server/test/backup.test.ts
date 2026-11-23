/**
 * バックアップ(maintenance.ts の backup・backup-status.ts)の試験(③-A56・③-A127・③-A128)。
 * 途中で失敗しても半端な世代が残らない・数えられないこと、失敗が health に出ること、
 * secret の除外・バックアップ先の除外が名前・文字列の前方一致に頼らないこと、世代数の検査。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BackupStatus, errorName } from '../src/backup-status'
import { detailHealth, publicHealth } from '../src/health'
import { backup } from '../src/maintenance'

async function withDirs(fn: (f: { data: string; bk: string; dir: string }) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-bk-'))
  const data = join(dir, 'data')
  const bk = join(dir, 'bk')
  await mkdir(join(data, 'rooms'), { recursive: true })
  await mkdir(join(data, 'uploads'), { recursive: true })
  await writeFile(join(data, 'rooms', 'b_x.yjs'), 'room')
  await writeFile(join(data, 'secret'), 'COOKIE-SECRET')
  try {
    await fn({ data, bk, dir })
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: C:/SECRET-PATH/x`), { code })

/** cp を、コピー先に半端なファイルを作ってから落ちる物に差し替える(ディスクが途中で満杯になった状況) */
function failingCp(): () => void {
  const realCp = fsp.cp
  const m = mock.method(fsp, 'cp', async (src: string, dest: string, opts: never) => {
    await realCp(src, dest, opts)
    await rm(join(dest, 'rooms', 'b_x.yjs'), { force: true })
    throw errno('ENOSPC')
  })
  syncBuiltinESMExports()
  return () => {
    m.mock.restore()
    syncBuiltinESMExports()
  }
}

const generations = async (bk: string): Promise<string[]> => (await readdir(bk)).sort()

test('バックアップ: コピーが途中で失敗したら、半端な世代フォルダ(.partial も)を残さず、古い世代も消さない', async () => {
  await withDirs(async ({ data, bk }) => {
    // 先に取れていた世代
    await mkdir(join(bk, '2020-01-01T00-00-00'), { recursive: true })
    const restore = failingCp()
    try {
      await assert.rejects(backup(data, bk, 1), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOSPC')
    } finally {
      restore()
    }
    assert.deepEqual(await generations(bk), ['2020-01-01T00-00-00'], '半端なフォルダが残った、または成功していないのに古い世代が消えた')
  })
})

test('バックアップ: 成功すると <日時> だけが残る(.partial は残らない)。中身は丸ごと入っている', async () => {
  await withDirs(async ({ data, bk }) => {
    const dest = await backup(data, bk, 14)
    const names = await generations(bk)
    assert.equal(names.length, 1)
    assert.match(names[0]!, /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/)
    assert.equal(await readFile(join(dest, 'rooms', 'b_x.yjs'), 'utf8'), 'room')
    // 同じ秒にもう一度取っても、別の世代になる(上書き・混ざりが無い)
    const again = await backup(data, bk, 14)
    assert.notEqual(again, dest)
    assert.equal((await generations(bk)).length, 2)
  })
})

test('バックアップ: 世代を数えるのは完成した物だけ。作りかけ(.partial)は数えず、古い取り残しは片付ける', async () => {
  await withDirs(async ({ data, bk }) => {
    await mkdir(join(bk, '2020-01-01T00-00-00'), { recursive: true })
    await mkdir(join(bk, '2020-01-02T00-00-00'), { recursive: true })
    // 新しい名前の作りかけ(別のプロセスが今コピー中かもしれない)と、1 日前に取り残された作りかけ
    await mkdir(join(bk, '2099-01-01T00-00-00.partial'), { recursive: true })
    await mkdir(join(bk, '2020-01-03T00-00-00.partial'), { recursive: true })
    const day = new Date(Date.now() - 24 * 3600_000)
    await utimes(join(bk, '2020-01-03T00-00-00.partial'), day, day)
    const dest = await backup(data, bk, 2)
    const names = await generations(bk)
    // 完成した世代は 2(1 つ前と、いま作った物)。新しい作りかけはそのまま、古い取り残しは消える
    assert.deepEqual(names.filter((n) => !n.endsWith('.partial')), ['2020-01-02T00-00-00', dest.slice(bk.length + 1).replace(/\\/g, '/')])
    assert.ok(names.includes('2099-01-01T00-00-00.partial'), '別のプロセスの作りかけを消した')
    assert.ok(!names.includes('2020-01-03T00-00-00.partial'), '古い取り残しが残った')
  })
})

test('バックアップ: 同時に 2 回呼ばれても(手動と定期)、別々の世代になり、どちらも成功する', async () => {
  await withDirs(async ({ data, bk }) => {
    const [a, b, c] = await Promise.all([backup(data, bk, 14), backup(data, bk, 14), backup(data, bk, 14)])
    assert.equal(new Set([a, b, c]).size, 3)
    const names = await generations(bk)
    assert.equal(names.length, 3, names.join(','))
    for (const d of [a, b, c]) assert.equal(await readFile(join(d, 'rooms', 'b_x.yjs'), 'utf8'), 'room')
  })
})

test('バックアップ: 作りかけの古さは、フォルダ自身でなく中の一番新しいファイルで見る(コピー中の大きなフォルダを消さない)', async () => {
  await withDirs(async ({ data, bk }) => {
    const day = new Date(Date.now() - 24 * 3600_000)
    const live = join(bk, '2020-01-01T00-00-00.partial')
    await mkdir(join(live, 'rooms'), { recursive: true })
    await writeFile(join(live, 'rooms', 'now.yjs'), 'copying') // 新しいファイル
    await utimes(live, day, day) // フォルダ自身は古い
    const dead = join(bk, '2020-01-02T00-00-00.partial')
    await mkdir(join(dead, 'rooms'), { recursive: true })
    await writeFile(join(dead, 'rooms', 'old.yjs'), 'dead')
    for (const p of [join(dead, 'rooms', 'old.yjs'), join(dead, 'rooms'), dead]) await utimes(p, day, day)
    await backup(data, bk, 14)
    const names = await generations(bk)
    assert.ok(names.includes('2020-01-01T00-00-00.partial'), 'コピー中の作りかけを消した')
    assert.ok(!names.includes('2020-01-02T00-00-00.partial'), '本当に古い作りかけが残った')
  })
})

test('バックアップ: 世代数 keep は 1 以上の整数。0・負・数でない値は、何も作らず何も消さずに断る', async () => {
  await withDirs(async ({ data, bk }) => {
    await mkdir(join(bk, '2020-01-01T00-00-00'), { recursive: true })
    for (const keep of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      await assert.rejects(backup(data, bk, keep), /keep/, String(keep))
    }
    assert.deepEqual(await generations(bk), ['2020-01-01T00-00-00'])
    // keep 1 でも、作ったばかりの世代は残る
    const dest = await backup(data, bk, 1)
    assert.deepEqual(await generations(bk), [dest.slice(bk.length + 1)])
  })
})

test('バックアップ: 除外するのは data/secret だけ。名前の末尾が secret なだけの添付・部屋は入る', async () => {
  await withDirs(async ({ data, bk }) => {
    await writeFile(join(data, 'uploads', 'xsecret'), 'upload-xsecret')
    await writeFile(join(data, 'uploads', 'secret'), 'upload-secret')
    await writeFile(join(data, 'rooms', 'b_mysecret.yjs.secret'), 'room-secret')
    const dest = await backup(data, bk, 14)
    assert.equal(existsSync(join(dest, 'secret')), false, 'Cookie の署名鍵が入った')
    assert.equal(await readFile(join(dest, 'uploads', 'xsecret'), 'utf8'), 'upload-xsecret')
    assert.equal(await readFile(join(dest, 'uploads', 'secret'), 'utf8'), 'upload-secret')
    assert.equal(await readFile(join(dest, 'rooms', 'b_mysecret.yjs.secret'), 'utf8'), 'room-secret')
  })
})

test('バックアップ: バックアップ先と名前が前方一致するだけの別のフォルダ(bk と bk2)を取り違えない', async () => {
  await withDirs(async ({ dir }) => {
    // データの置き場が <dir>/bk2、バックアップ先が <dir>/bk(文字列の前方一致だと、データ自身が「バックアップ先の中」とみなされて空になる)
    const data = join(dir, 'bk2')
    await mkdir(join(data, 'rooms'), { recursive: true })
    await writeFile(join(data, 'rooms', 'b_x.yjs'), 'room-bk2')
    const dest = await backup(data, join(dir, 'bk'), 14)
    assert.equal(await readFile(join(dest, 'rooms', 'b_x.yjs'), 'utf8'), 'room-bk2')
  })
})

// ---- 状態(health) ---------------------------------------------------------------
const H = 3600_000

test('BackupStatus: 失敗は種類(errno の名前)だけ覚える。例外の文(絶対パス入り)は持たない。成功で ok になり、最後の成功が進む', () => {
  let t = Date.parse('2026-11-23T00:00:00Z')
  const s = new BackupStatus({ enabled: true, intervalHours: 24, now: () => t })
  assert.deepEqual(s.health(), { enabled: true, lastBackup: null, lastOkAt: null, degraded: false })
  t += 1 * H
  s.recordFailure(errno('ENOSPC'))
  let h = s.health()
  assert.deepEqual(h.lastBackup, { at: new Date(t).toISOString(), ok: false, errorName: 'ENOSPC' })
  assert.equal(h.lastOkAt, null)
  assert.ok(!JSON.stringify(h).includes('SECRET-PATH'))
  t += 1 * H
  s.recordSuccess()
  h = s.health()
  assert.deepEqual(h.lastBackup, { at: new Date(t).toISOString(), ok: true, errorName: null })
  assert.equal(h.lastOkAt, new Date(t).toISOString())
  assert.equal(errorName(new TypeError('x')), 'TypeError')
  assert.equal(errorName('str'), 'string')
})

test('BackupStatus: 有効なのに成功が 24 時間(間隔が長ければ 間隔 + 1 時間)無ければ degraded。無効なら何があっても degraded にしない', () => {
  let t = 0
  const s = new BackupStatus({ enabled: true, intervalHours: 24, now: () => t })
  t = 20 * H
  assert.equal(s.health().degraded, false)
  s.recordFailure(errno('EBUSY'))
  assert.equal(s.health().degraded, false, '失敗が 1 回あっても、24 時間以内なら degraded にしない')
  t = 25 * H + 1
  assert.equal(s.health().degraded, true, '起動から成功が一度も無いまま 24 時間を超えた')
  s.recordSuccess()
  assert.equal(s.health().degraded, false)
  t += 24 * H
  assert.equal(s.health().degraded, false, '定期の間隔(24 時間)ちょうど空いただけでは degraded にしない')
  t += 2 * H
  assert.equal(s.health().degraded, true)
  const off = new BackupStatus({ enabled: false, intervalHours: 24, now: () => t })
  t += 1000 * H
  assert.equal(off.health().degraded, false)
  const weekly = new BackupStatus({ enabled: true, intervalHours: 168, now: () => t })
  t += 100 * H
  assert.equal(weekly.health().degraded, false, '週 1 回なら 100 時間は普通')
  t += 70 * H
  assert.equal(weekly.health().degraded, true)
})

test('health: バックアップの詳細は管理者の詳細だけ。認証なしの応答は degraded に畳むだけで、部屋・バックアップの中身を出さない', () => {
  let t = 0
  const status = new BackupStatus({ enabled: true, intervalHours: 24, now: () => t })
  const src = {
    rooms: { health: () => ({ failed: [], recovered: [], persistFailures: 0, persistFailing: false }), openCount: () => 1 },
    sync: {
      health: () => ({ ok: true, lastPullOkAt: null, pullFailing: false, pullFailKind: null, pullFailingSince: null, requestFailing: false, requestFailKind: null, requestFailingSince: null })
    },
    backup: status,
    version: 'test'
  }
  assert.equal(publicHealth(src).degraded, false)
  status.recordFailure(errno('ENOSPC'))
  t = 30 * H
  const pub = publicHealth(src)
  assert.equal(pub.degraded, true)
  assert.equal(pub.ok, true)
  assert.deepEqual(Object.keys(pub).sort(), ['degraded', 'ok', 'persistFailures', 'roomFailures', 'roomRecovered', 'rooms', 'version'])
  assert.ok(!JSON.stringify(pub).includes('ENOSPC'))
  const detail = detailHealth(src)
  assert.equal(detail.backup.degraded, true)
  assert.equal(detail.backup.lastBackup?.errorName, 'ENOSPC')
  assert.equal(detail.backup.lastBackup?.ok, false)
})
