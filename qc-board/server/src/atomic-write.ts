import { copyFile, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

let seq = 0

/**
 * 一時の失敗の待ち(ミリ秒)。Windows ではウイルス対策・バックアップ・エクスプローラが一瞬ファイルを掴み、
 * rename・読込が EBUSY / EPERM / EACCES で失敗することがある。この間隔で順に再試行する(試験は短くする)
 */
export const transient = { delaysMs: [20, 50, 100, 200, 400] }

/** 待てば直ることがある失敗(使用中・権限の一時の拒否) */
export function isTransientFsError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | null)?.code
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
}

/** fn を、一時の失敗(isTransientFsError)のときだけ短い待ちを置いて再試行する。ほかの失敗・再試行を使い切った失敗はそのまま投げる */
export async function retryTransient<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (err) {
      const wait = transient.delaysMs[i]
      if (wait === undefined || !isTransientFsError(err)) throw err
      await new Promise((r) => setTimeout(r, wait))
    }
  }
}

/**
 * ファイルの中身を読む(一時の失敗は再試行)。ファイルが無い(ENOENT)ときだけ null。
 * 存在確認(existsSync)は使わない: EPERM・EACCES などの stat の失敗でも false を返すので、「無い」と取り違えてしまう
 */
export async function readFileIfExists(file: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await retryTransient(() => readFile(file)))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** 書き終えた一時ファイルの中身をディスクへ押し出す(電源断のあと、0 バイトのファイルが rename されて残らないように)。Windows の FlushFileBuffers は書込権限が要るので r+ で開く */
async function fsyncFile(file: string): Promise<void> {
  const fh = await retryTransient(() => open(file, 'r+'))
  try {
    await fh.sync()
  } finally {
    await fh.close()
  }
}

/**
 * ファイルを「書いている途中の姿」を誰にも見せずに置き換える。同じフォルダの一時ファイルへ書き切り、fsync してから rename する。
 * 途中で止まっても(電源断・強制終了)、元のファイルは無傷のまま残る(一時ファイルが取り残されるだけ。sweepTemp が起動時に片付ける)。
 * 一時ファイルの名前は `<file>.tmp-…` で、`.meta.json`・`.json`・`.yjs` で終わらない(一覧の絞り込みに混ざらない)。
 * rename の一時の失敗(EBUSY・EPERM・EACCES)は再試行する
 */
export async function atomicWrite(file: string, data: string | Uint8Array, opts: { mode?: number } = {}): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${++seq}`
  try {
    await writeFile(tmp, data, opts.mode === undefined ? undefined : { mode: opts.mode })
    await fsyncFile(tmp)
    await retryTransient(() => rename(tmp, file))
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

/** コピーも同じく、書き切ってから置き換える(コピーの途中で止まっても、前のコピーが残る) */
export async function atomicCopy(from: string, to: string): Promise<void> {
  const tmp = `${to}.tmp-${process.pid}-${++seq}`
  try {
    await copyFile(from, tmp)
    await fsyncFile(tmp)
    await retryTransient(() => rename(tmp, to))
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

const TMP_LEFTOVER = /\.tmp-\d+-\d+$/

/** 前の起動が書込の途中で止まって取り残した一時ファイルを消す。dir の直下と、dir の中の `*.versions` フォルダの直下だけを見る。返り値は消した数 */
export async function sweepTemp(dir: string): Promise<number> {
  let n = 0
  const sweep = async (d: string, subdirs: boolean): Promise<void> => {
    let entries
    try {
      entries = await readdir(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isFile() && TMP_LEFTOVER.test(e.name)) {
        await rm(join(d, e.name), { force: true }).then(() => void n++, () => undefined)
      } else if (subdirs && e.isDirectory() && e.name.endsWith('.versions')) {
        await sweep(join(d, e.name), false)
      }
    }
  }
  await sweep(dir, true)
  return n
}
