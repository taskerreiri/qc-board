/**
 * clientKey(受付の作成を送り直しても二重にしない鍵)の HMAC の鍵。data/client-key に 32 バイトの乱数(16 進 64 文字)を置く。
 * 初めての起動で作り(mode 0600・書き切ってから置く)、変えない。Cookie の署名鍵 data/secret とは別の物で、data/secret と違ってバックアップに入る。
 * 失う・作り直すと clientKey が変わり、送信待ちのカードが gembase に二重に作られうる(バックアップから data/ ごと戻す)。
 *
 * 起動を止める場合(黙って新しい鍵を作らない):
 * - 鍵ファイルがあるが 64 文字の 16 進でない(空・短い・手で編集した)。短い鍵は推測できる値になる
 * - 鍵ファイルが無く、部屋に gembaseId の無い 送信待ち・更新待ち のカードがある(消した・data/ を一部だけ戻した)
 */
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import * as Y from 'yjs'
import { readFileIfExists, retryTransient } from '../atomic-write'

export const CLIENT_KEY_FILE = 'client-key'
const KEY_FORMAT = /^[0-9a-f]{64}$/

/** 鍵のことで起動を止める理由。文には鍵の値を入れない */
export class ClientKeyError extends Error {}

export async function loadClientKey(dataDir: string): Promise<Buffer> {
  const file = join(dataDir, CLIENT_KEY_FILE)
  if (existsSync(file)) {
    const key = (await readFile(file, 'utf8')).trim()
    if (!KEY_FORMAT.test(key)) {
      throw new ClientKeyError(
        'data/client-key が 64 文字の 16 進ではありません(空・短い・編集された)。バックアップの data/client-key を戻してください。送信待ちのカードが無いと確かめたうえでファイルを消せば、新しい鍵を作ります'
      )
    }
    return Buffer.from(key, 'utf8')
  }
  // 鍵が無い。送信待ちのカードがあるなら、新しい鍵では同じ依頼を gembase に二重に作りうる
  const pending = await countPendingUnlinked(join(dataDir, 'rooms'))
  if (pending > 0) {
    throw new ClientKeyError(
      `data/client-key がありませんが、gembase へまだ送れていないカード(送信待ち・更新待ち)が ${pending} 枚あります。新しい鍵を作ると同じ受付が二重にできるため、起動を止めました。バックアップの data/client-key を data/ と一緒に戻してください`
    )
  }
  const key = randomBytes(32).toString('hex')
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  try {
    await writeFile(tmp, key, { mode: 0o600 })
    await retryTransient(() => rename(tmp, file))
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
  return Buffer.from(key, 'utf8')
}

/** 全部屋の保存データ(.yjs。読めなければ控えの .yjs.bak)から、gembaseId が空の 送信待ち・更新待ち の依頼カードを数える。どちらも読めない部屋は数えない */
async function countPendingUnlinked(roomsDir: string): Promise<number> {
  let names: string[]
  try {
    names = (await readdir(roomsDir)).filter((f) => f.endsWith('.yjs'))
  } catch {
    return 0
  }
  let n = 0
  for (const name of names) {
    for (const candidate of [join(roomsDir, name), join(roomsDir, `${name}.bak`)]) {
      let bytes: Uint8Array | null
      try {
        bytes = await readFileIfExists(candidate)
      } catch {
        continue
      }
      if (bytes === null) continue
      const doc = new Y.Doc()
      try {
        Y.applyUpdate(doc, bytes)
      } catch {
        doc.destroy()
        continue
      }
      doc.getMap<Y.Map<unknown>>('shapes').forEach((m) => {
        if (m.get('type') !== 'request-card' || m.get('gembaseId')) return
        const state = m.get('syncState')
        if (state === '送信待ち' || state === '更新待ち') n++
      })
      doc.destroy()
      break
    }
  }
  return n
}
