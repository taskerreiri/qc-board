import { cp, mkdir, readdir, rm, stat, rename } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { retryTransient } from './atomic-write'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** 完成した世代の名前(<日時> か、同じ秒に 2 回取ったときの <日時>-<番号>)。作りかけ(.partial)は含めない */
const GENERATION = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d+)?$/
const PARTIAL_SUFFIX = '.partial'
/**
 * 取り残された作りかけは、これより古い物だけ片付ける(別のプロセスが今コピーしている物を消さない)。
 * 古さは、フォルダ自身ではなく中の一番新しい更新で見る(フォルダの更新時刻は、中の深い所に書いても動かない)。実際のコピーの時間より十分長く取る
 */
const STALE_PARTIAL_MS = 6 * 3600_000

/** 同じバックアップ先への実行を 1 つずつにする(手動と定期が、同じ名前の世代を取り合わない) */
const queues = new Map<string, Promise<unknown>>()

/** child が parent と同じか、その中にあるか(文字列の前方一致ではなく、パスの関係で見る。D:/bk に D:/bk2 は含まれない) */
function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * 保守: バックアップ(data/ の丸ごとコピー、世代管理)と履歴ログのローテーション。
 * 副作用: backups/<日時>/ を作成し、古い世代を削除する。
 *
 * まず <日時>.partial へコピーし、全部コピーできたときだけ <日時> に改名する(途中で落ちた半端なフォルダが 1 世代として数えられない)。
 * 失敗したら作りかけを消して投げる(古い世代の削除はコピーが成功したあとだけ)。keep は 1 以上の整数(0 や数でない値は、作ったばかりの世代まで消す)。
 */
export async function backup(dataDir: string, backupDir: string, keep: number): Promise<string> {
  if (!Number.isInteger(keep) || keep < 1) throw new Error('keep must be an integer >= 1')
  const key = resolve(backupDir)
  const run = (queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => backupOnce(dataDir, backupDir, keep))
  queues.set(key, run)
  try {
    return await run
  } finally {
    if (queues.get(key) === run) queues.delete(key)
  }
}

async function backupOnce(dataDir: string, backupDir: string, keep: number): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  await mkdir(backupDir, { recursive: true })
  await sweepStalePartials(backupDir)
  let dest = join(backupDir, stamp)
  for (let n = 1; existsSync(dest) || existsSync(dest + PARTIAL_SUFFIX); n++) dest = join(backupDir, `${stamp}-${n}`)
  const partial = dest + PARTIAL_SUFFIX
  const resolvedBackup = resolve(backupDir)
  const secretFile = join(resolve(dataDir), 'secret')
  try {
    await cp(dataDir, partial, {
      recursive: true,
      // Cookie の署名鍵(data/secret)は除外(戻すと全員が再ログインになるだけ)。名前の末尾が secret なだけの物(添付の id など)は入れる。
      // clientKey の鍵(client-key)は入れる(戻さないと送信待ちが二重に作られうる)。
      // バックアップ先が data/ の中にある場合は、その中身を除外(自分自身を入れない)
      filter: (src) => resolve(src) !== secretFile && !isInside(resolvedBackup, resolve(src))
    })
    // コピーの直後は、ウイルス対策などがフォルダを一瞬掴んで rename が EPERM になることがある(一時の失敗は再試行)
    await retryTransient(() => rename(partial, dest))
  } catch (err) {
    await rm(partial, { recursive: true, force: true }).catch(() => undefined)
    throw err
  }
  // 古い世代を削除(完成した世代だけを数える)
  const dirs = (await readdir(backupDir)).filter((d) => GENERATION.test(d)).sort()
  for (const d of dirs.slice(0, Math.max(0, dirs.length - keep))) {
    await rm(join(backupDir, d), { recursive: true, force: true })
  }
  return dest
}

/** 前の実行が途中で止まって取り残した作りかけ(<日時>.partial)を消す */
async function sweepStalePartials(backupDir: string): Promise<void> {
  for (const name of await readdir(backupDir)) {
    if (!name.endsWith(PARTIAL_SUFFIX)) continue
    const path = join(backupDir, name)
    try {
      if (Date.now() - (await newestMtime(path)) > STALE_PARTIAL_MS) await rm(path, { recursive: true, force: true })
    } catch {
      /* 消せなければ残す(次の実行でまた試す) */
    }
  }
}

/** フォルダの中で一番新しい更新時刻(フォルダ自身を含む) */
async function newestMtime(path: string): Promise<number> {
  const st = await stat(path)
  let newest = st.mtimeMs
  if (st.isDirectory()) {
    for (const name of await readdir(path)) newest = Math.max(newest, await newestMtime(join(path, name)))
  }
  return newest
}

/** ログが上限を超えたら .1 .2 … に繰り下げる。history() は繰り下げ後も読む */
export async function rotateLog(file: string, maxBytes: number, generations: number): Promise<boolean> {
  if (!existsSync(file)) return false
  const { size } = await stat(file)
  if (size < maxBytes) return false
  for (let g = generations - 1; g >= 1; g--) {
    const from = rotatedName(file, g)
    const to = rotatedName(file, g + 1)
    if (existsSync(from)) {
      if (g + 1 > generations) await rm(from, { force: true })
      else await rename(from, to)
    }
  }
  await rename(file, rotatedName(file, 1))
  return true
}

export function rotatedName(file: string, g: number): string {
  return file.replace(/\.jsonl$/, `.${g}.jsonl`)
}
