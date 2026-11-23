/**
 * clientKey(受付の作成を送り直しても二重にしない鍵)の HMAC の鍵。data/client-key に 32 バイトの乱数(16 進 64 文字)を置く。
 * 初めての起動で作り(mode 0600・書き切ってから置く)、変えない。Cookie の署名鍵 data/secret とは別の物で、data/secret と違ってバックアップに入る。
 * 失う・作り直すと clientKey が変わり、送信待ちのカードが gembase に二重に作られうる(バックアップから data/ ごと戻す)。
 *
 * 起動を止める場合(黙って新しい鍵を作らない):
 * - 鍵ファイルがあるが 64 文字の 16 進でない(空・短い・手で編集した)。短い鍵は推測できる値になる
 * - 鍵ファイルが無く、部屋に gembaseId の無い 送信待ち・更新待ち のカードがある(消した・data/ を一部だけ戻した)
 *
 * 抜け道(最後の手段): 環境変数 QC_ALLOW_NEW_CLIENT_KEY=1 で起動すると、上の 2 つのときも新しい鍵を 1 回だけ作って進む(大きく警告する)。
 * 送れていないカードは同じ受付が gembase に二重にできうるので、起動後に gembase で確かめる。鍵ができたあとは変数が残っていても作り直さない(変数は外す)。
 * バックアップの世代には data/client-key が入る(除外するのは data/secret だけ)ので、まず世代から戻す。
 */
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import * as Y from 'yjs'
import { atomicWrite, readFileIfExists } from '../atomic-write'

export const CLIENT_KEY_FILE = 'client-key'
const KEY_FORMAT = /^[0-9a-f]{64}$/

/** 鍵のことで起動を止める理由。文には鍵の値を入れない */
export class ClientKeyError extends Error {}

/** 止める文の、戻し方。順に試す。鍵の値は入れない */
const WAYS_OUT =
  '戻し方: (1) バックアップの世代にある data/client-key を戻す(世代には data/client-key が入る。data/ ごと戻すのが確実)。' +
  '(2) 世代が無い・古くて鍵が無いときの最後の手段: 先に上のカードをボードでアーカイブする(または gembase に受付ができていないことを確かめて消す)と、鍵を消して新しく作らせられる。' +
  'それをしないで進むなら、.env に QC_ALLOW_NEW_CLIENT_KEY=1 を書いて起動する(新しい鍵を作る。上のカードは同じ受付が gembase に二重にできうるので、起動後に gembase で確かめて消す)。これは 1 回限りで、使うと data/client-key.minted-by-override に日時が残り、以後は変数が残っていても使えない(もう 1 回使うには、その印のファイルを自分で消す)。起動したら QC_ALLOW_NEW_CLIENT_KEY を .env から外す'

const MAX_LISTED = 20
function describePending(pending: PendingCard[], unknown: string[] = []): string {
  if (pending.length === 0 && unknown.length === 0) return 'gembase へまだ送れていないカードは無い'
  const parts: string[] = []
  if (pending.length > 0) {
    const ids = pending.slice(0, MAX_LISTED).map((p) => `${p.room}/${p.card}`)
    const more = pending.length > MAX_LISTED ? ` ほか ${pending.length - MAX_LISTED} 枚` : ''
    parts.push(`gembase へまだ送れていないカード(送信待ち・更新待ち)が ${pending.length} 枚ある(部屋/カード: ${ids.join(', ')}${more})`)
  }
  if (unknown.length > 0) {
    parts.push(`部屋の保存データ(.yjs)が読めず、古い控えしか無いので、送れていないカードが無いか分からない部屋が ${unknown.length} つある(${unknown.slice(0, MAX_LISTED).join(', ')})`)
  }
  return parts.join('。また、')
}

/** QC_ALLOW_NEW_CLIENT_KEY を使った印(日時)。あるあいだ、変数が .env に残っていても 2 回目は使わせない。消せるのは人だけ */
export const MINTED_MARKER_FILE = 'client-key.minted-by-override'

/** 新しい鍵を作って置く(書き切ってから置く) */
async function mint(file: string): Promise<Buffer> {
  const key = randomBytes(32).toString('hex')
  await mkdir(dirname(file), { recursive: true })
  await atomicWrite(file, key, { mode: 0o600 })
  return Buffer.from(key, 'utf8')
}

export async function loadClientKey(dataDir: string, env: Record<string, string | undefined> = process.env): Promise<Buffer> {
  const file = join(dataDir, CLIENT_KEY_FILE)
  const marker = join(dataDir, MINTED_MARKER_FILE)
  const overrideUsed = existsSync(marker)
  const allowNew = env['QC_ALLOW_NEW_CLIENT_KEY'] === '1' && !overrideUsed
  let broken = false
  if (existsSync(file)) {
    const key = (await readFile(file, 'utf8')).trim()
    if (KEY_FORMAT.test(key)) return Buffer.from(key, 'utf8')
    broken = true
  }
  // 鍵が無い・壊れている。送信待ちのカードがあるなら、新しい鍵では同じ依頼を gembase に二重に作りうる
  const { pending, unknown } = await listPendingUnlinked(join(dataDir, 'rooms'))
  const risky = pending.length > 0 || unknown.length > 0
  const what = broken ? 'data/client-key が 64 文字の 16 進ではありません(空・短い・編集された)' : 'data/client-key がありません'
  if (risky || (broken && !allowNew)) {
    if (risky && allowNew) {
      // 1 回限り: 先に印を置いてから鍵を作る(途中で止まっても、印が残る側に倒す)
      await mkdir(dirname(marker), { recursive: true })
      await atomicWrite(marker, `${new Date().toISOString()}\n`)
      const key = await mint(file)
      console.warn(
        `[qc-board] 警告: QC_ALLOW_NEW_CLIENT_KEY=1 により、${what}ので新しい clientKey の鍵を作りました(1 回限り。${MINTED_MARKER_FILE} に日時を残しました)。${describePending(pending, unknown)}。これらは同じ受付が gembase に二重にできうるので、起動後に gembase で確かめてください。QC_ALLOW_NEW_CLIENT_KEY を .env から外してください。残っていても、もう使えません`
      )
      return key
    }
    if (risky) {
      const used =
        env['QC_ALLOW_NEW_CLIENT_KEY'] === '1' && overrideUsed
          ? ` QC_ALLOW_NEW_CLIENT_KEY=1 は 1 回限りで、すでに使われています(${MINTED_MARKER_FILE}: ${(await readFile(marker, 'utf8').catch(() => '')).trim() || '日時不明'})。もう 1 回使うなら、そのファイルを自分で消してください。`
          : ''
      throw new ClientKeyError(`${what}が、${describePending(pending, unknown)}。新しい鍵を作ると同じ受付が二重にできるため、起動を止めました。${used}${WAYS_OUT}`)
    }
    // 壊れた鍵で、送れていないカードは無い: 鍵を消せば新しく作る(「無い + 送信待ち無し」)。急ぐなら環境変数でもよい
    throw new ClientKeyError(`${what}。${describePending(pending)}ので、data/client-key を消せば新しい鍵を作ります。バックアップに正しい鍵があれば、それを戻す方がよいです(QC_ALLOW_NEW_CLIENT_KEY=1 でも 1 回だけ新しく作れます)`)
  }
  // 壊れた鍵を、送れていないカードが無いまま環境変数で作り直す場合も、1 回限り(印を先に置く)
  if (broken && allowNew) {
    await mkdir(dirname(marker), { recursive: true })
    await atomicWrite(marker, `${new Date().toISOString()}\n`)
    const key = await mint(file)
    console.warn(`[qc-board] 警告: QC_ALLOW_NEW_CLIENT_KEY=1 により、${what}ので新しい clientKey の鍵を作りました(1 回限り。${MINTED_MARKER_FILE} に日時を残しました)。QC_ALLOW_NEW_CLIENT_KEY を .env から外してください。残っていても、もう使えません`)
    return key
  }
  return mint(file)
}

interface PendingCard {
  room: string
  card: string
}

/** 全部屋の保存データ(.yjs。読めなければ控えの .yjs.bak)から、gembaseId が空の 送信待ち・更新待ち の依頼カード(部屋 id・カード id)を挙げる。どちらも読めない部屋は挙げない */
async function listPendingUnlinked(roomsDir: string): Promise<{ pending: PendingCard[]; unknown: string[] }> {
  let names: string[]
  try {
    names = (await readdir(roomsDir)).filter((f) => f.endsWith('.yjs'))
  } catch {
    return { pending: [], unknown: [] }
  }
  const out: PendingCard[] = []
  // .yjs が在るのに読めない部屋(古い控えしか読めない・どちらも読めない)。そのあとの状態が分からないので、鍵を作らない側に倒す
  const unknown: string[] = []
  for (const name of names) {
    for (const candidate of [join(roomsDir, name), join(roomsDir, `${name}.bak`)]) {
      const primary = candidate === join(roomsDir, name)
      let bytes: Uint8Array | null
      try {
        bytes = await readFileIfExists(candidate)
      } catch {
        if (primary) unknown.push(name.replace(/\.yjs$/, ''))
        continue
      }
      if (bytes === null) continue
      const doc = new Y.Doc()
      try {
        Y.applyUpdate(doc, bytes)
      } catch {
        doc.destroy()
        if (primary) unknown.push(name.replace(/\.yjs$/, ''))
        continue
      }
      doc.getMap<Y.Map<unknown>>('shapes').forEach((m, id) => {
        if (m.get('type') !== 'request-card' || m.get('gembaseId')) return
        const state = m.get('syncState')
        if (state === '送信待ち' || state === '更新待ち') out.push({ room: name.replace(/\.yjs$/, ''), card: id })
      })
      doc.destroy()
      break
    }
  }
  return { pending: out, unknown }
}
