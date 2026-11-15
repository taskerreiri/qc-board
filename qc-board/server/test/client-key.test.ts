/**
 * clientKey の鍵(data/client-key)の試験。Cookie の鍵(data/secret)とは別のファイルで、1 回だけ作って使い続け、バックアップに入る。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadOrCreateSecret } from '../src/auth'
import { CLIENT_KEY_FILE, loadClientKey } from '../src/gembase/client-key'
import { clientKeyFor } from '../src/gembase/mapping'
import { backup } from '../src/maintenance'

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qc-client-key-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('client-key: 初めての起動で data/client-key(32 バイトの 16 進)を作り、次からは同じ鍵を読む(作り直さない)', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    const first = await loadClientKey(data)
    const file = join(data, CLIENT_KEY_FILE)
    assert.ok(existsSync(file))
    assert.match(readFileSync(file, 'utf8'), /^[0-9a-f]{64}$/)
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    const again = await loadClientKey(data) // 再起動
    assert.deepEqual(again, first)
    assert.equal(readFileSync(file, 'utf8'), first.toString('utf8'))
  })
})

test('client-key: Cookie の鍵(data/secret)とは別の鍵。clientKey は client-key の鍵で決まり、secret を変えても変わらない', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    const secret = await loadOrCreateSecret(join(data, 'secret'))
    const key = await loadClientKey(data)
    assert.notEqual(key.toString('utf8'), secret)
    const k1 = clientKeyFor(key, 'b_room', 's_card')
    await rm(join(data, 'secret')) // Cookie の鍵を作り直しても(全員の再ログイン)
    await loadOrCreateSecret(join(data, 'secret'))
    assert.equal(clientKeyFor(await loadClientKey(data), 'b_room', 's_card'), k1)
    assert.notEqual(clientKeyFor(Buffer.from(secret, 'utf8'), 'b_room', 's_card'), k1)
  })
})

test('client-key: index.ts は clientKey の HMAC に data/client-key を渡す(data/secret を渡さない)', () => {
  const src = readFileSync(resolve(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8')
  assert.match(src, /const clientKey = await loadClientKey\(DATA_DIR\)/)
  assert.match(src, /^\s+clientKey,$/m)
  assert.equal(/secret: Buffer\.from\(secret/.test(src), false)
})

test('バックアップ: data/client-key は入り、data/secret は入らない。戻したあとの clientKey は同じ', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await mkdir(join(data, 'rooms'), { recursive: true })
    await writeFile(join(data, 'rooms', 'b_x.yjs'), 'room')
    await loadOrCreateSecret(join(data, 'secret'))
    const key = await loadClientKey(data)
    const dest = await backup(data, join(dir, 'backups'), 14)
    const names = await readdir(dest)
    assert.ok(names.includes(CLIENT_KEY_FILE), names.join(','))
    assert.ok(!names.includes('secret'), names.join(','))
    // 新しい場所に戻す(data/ をバックアップの中身で置き換えた)と、同じ鍵で同じ clientKey になる
    assert.equal(clientKeyFor(await loadClientKey(dest), 'b_room', 's_card'), clientKeyFor(key, 'b_room', 's_card'))
  })
})
