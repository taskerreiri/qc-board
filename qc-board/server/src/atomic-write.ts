import { copyFile, rename, rm, writeFile } from 'node:fs/promises'

let seq = 0

/**
 * ファイルを「書いている途中の姿」を誰にも見せずに置き換える。同じフォルダの一時ファイルへ書き切ってから rename する。
 * 途中で止まっても(電源断・強制終了)、元のファイルは無傷のまま残る(一時ファイルが取り残されるだけ)。
 * 一時ファイルの名前は `<file>.tmp-…` で、`.meta.json`・`.json`・`.yjs` で終わらない(一覧の絞り込みに混ざらない)
 */
export async function atomicWrite(file: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${++seq}`
  try {
    await writeFile(tmp, data)
    await rename(tmp, file)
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
    await rename(tmp, to)
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}
