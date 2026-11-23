/**
 * どのボードにも結びつかない添付(孤児)の掃除(③-A51)。依頼者が上げたまま、依頼を出さなかった・途中でやめたファイルは、
 * 何にも参照されないままディスクに残る。一定時間(既定 1 日)を過ぎた物だけ、消す。
 *
 * 「結びついている」は、ボードの保存ファイル(部屋の .yjs と控え・版・壊れた物の写し)と雛形に、`/api/uploads/<id>` の文字列が
 * 入っているかで見る(Yjs の図形の src はそのままの文字列で入る)。ボードの画像を管理者が削除しても、版・控えに残っている間は消さない。
 * 読めないファイルが 1 つでもあれば、参照を見落とすおそれがあるので、何も消さずに投げる。
 */
import { readFile, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'

export interface SweepDirs {
  uploadDir: string
  ownerDir: string
  /** ボードの保存の置き場(data/rooms)。中の版のフォルダ(*.versions)も読む */
  roomsDir: string
  /** 雛形(data/templates.json)。無ければ無し */
  templatesFile: string
}

async function filesUnder(dir: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const out: string[] = []
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...(await filesUnder(p)))
    else if (!/\.log(\.\d+)?\.jsonl$/.test(e.name) && !e.name.endsWith('.meta.json')) out.push(p)
  }
  return out
}

/** 消した件数を返す。minAgeMs より新しい添付(上げたばかりで、まだカードに載せていない物)は消さない */
export async function sweepOrphanUploads(dirs: SweepDirs, minAgeMs: number, now: number = Date.now()): Promise<number> {
  let names: string[]
  try {
    names = await readdir(dirs.uploadDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw err
  }
  const candidates: string[] = []
  for (const name of names) {
    let st
    try {
      st = await stat(join(dirs.uploadDir, name))
    } catch (err) {
      // readdir のあとに rename で消えた(書込中の一時ファイルが置き換わった)物は飛ばす。1 つで 1 時間ごとの掃除全体を止めない
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    if (st.isFile() && now - st.mtimeMs >= minAgeMs) candidates.push(name)
  }
  if (candidates.length === 0) return 0

  // 参照の元を 1 ファイルずつ読み、参照されていた候補を外していく(全部を一度にメモリへ載せない)。
  // 1 つでも読めなければ投げる(見落として消さない。消すのは全部読み終えたあと)
  const needles = new Map(candidates.map((id) => [id, Buffer.from(`/api/uploads/${id}`)]))
  const scan = (data: Buffer): void => {
    // 前方一致(別の id の頭)で「結びついている」と見るのは、消さない側に倒れるので許す
    for (const [id, needle] of needles) if (data.includes(needle)) needles.delete(id)
  }
  for (const f of await filesUnder(dirs.roomsDir)) {
    if (needles.size === 0) break
    scan(await readFile(f))
  }
  if (needles.size > 0) {
    try {
      scan(await readFile(dirs.templatesFile))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }

  let removed = 0
  for (const id of needles.keys()) {
    await rm(join(dirs.uploadDir, id), { force: true })
    await rm(join(dirs.ownerDir, id), { force: true })
    removed++
  }
  return removed
}
