/**
 * clientKey の鍵(data/client-key)の試験。Cookie の鍵(data/secret)とは別のファイルで、1 回だけ作って使い続け、バックアップに入る。
 */
import { test, mock } from 'node:test'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadOrCreateSecret } from '../src/auth'
import * as Y from 'yjs'
import { CLIENT_KEY_FILE, ClientKeyError, loadClientKey } from '../src/gembase/client-key'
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
    await writeFile(join(data, 'rooms', 'b_x.yjs'), Y.encodeStateAsUpdate(new Y.Doc())) // 読める(空の)部屋の保存データ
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

// ---- ③-A126: 壊れた鍵・消えた鍵で黙って動かない ----

/** 依頼カード 1 枚だけの部屋の保存データ(.yjs)を置く */
async function putRoomWithCard(data: string, roomId: string, card: Record<string, unknown>): Promise<void> {
  const doc = new Y.Doc()
  const m = new Y.Map<unknown>()
  doc.getMap<Y.Map<unknown>>('shapes').set('s_1', m)
  m.set('type', 'request-card')
  for (const [k, v] of Object.entries(card)) m.set(k, v)
  await mkdir(join(data, 'rooms'), { recursive: true })
  await writeFile(join(data, 'rooms', `${roomId}.yjs`), Y.encodeStateAsUpdate(doc))
}

test('client-key: 空・短い・16 進でない鍵ファイルは使わず、鍵の値を出さずに止まる', async () => {
  for (const bad of ['', '   \n', 'abcd', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64)]) {
    await withDir(async (dir) => {
      const data = join(dir, 'data')
      await mkdir(data, { recursive: true })
      await writeFile(join(data, CLIENT_KEY_FILE), bad)
      await assert.rejects(loadClientKey(data), (e: unknown) => {
        assert.ok(e instanceof ClientKeyError)
        assert.ok(e.message.includes('client-key'))
        if (bad.trim()) assert.equal(e.message.includes(bad.trim()), false)
        return true
      })
      assert.equal(readFileSync(join(data, CLIENT_KEY_FILE), 'utf8'), bad, '壊れた鍵ファイルを書き換えない')
    })
  }
})

test('client-key: 64 文字の 16 進(前後の改行つきも)は受け入れる', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await mkdir(data, { recursive: true })
    await writeFile(join(data, CLIENT_KEY_FILE), `${'ab12'.repeat(16)}\n`)
    assert.equal((await loadClientKey(data)).toString('utf8'), 'ab12'.repeat(16))
  })
})

test('client-key: 鍵が無く、gembaseId の無い 送信待ち・更新待ち のカードが部屋にあれば、新しい鍵を作らず止まる', async () => {
  for (const syncState of ['送信待ち', '更新待ち']) {
    await withDir(async (dir) => {
      const data = join(dir, 'data')
      await putRoomWithCard(data, 'b_x', { gembaseId: '', syncState })
      await assert.rejects(loadClientKey(data), (e: unknown) => e instanceof ClientKeyError && e.message.includes('client-key') && e.message.includes('1 枚'))
      assert.equal(existsSync(join(data, CLIENT_KEY_FILE)), false, '新しい鍵を作らない')
    })
  }
})

test('client-key: 鍵が無くても、送れていないカードが無ければ(送信済み・エラー・下書き・gembaseId あり)新しい鍵を作って起動できる', async () => {
  for (const card of [
    { gembaseId: '', syncState: '' },
    { gembaseId: '', syncState: 'エラー' },
    { gembaseId: 'rec1', syncState: '送信待ち' },
    { gembaseId: 'rec1', syncState: '更新待ち' }
  ]) {
    await withDir(async (dir) => {
      const data = join(dir, 'data')
      await putRoomWithCard(data, 'b_x', card)
      const key = await loadClientKey(data)
      assert.match(key.toString('utf8'), /^[0-9a-f]{64}$/)
      assert.equal(readFileSync(join(data, CLIENT_KEY_FILE), 'utf8'), key.toString('utf8'))
    })
  }
})

test('client-key: .yjs が壊れていても控え(.yjs.bak)の送信待ちを見つける', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await putRoomWithCard(data, 'b_x', { gembaseId: '', syncState: '送信待ち' })
    await rename(join(data, 'rooms', 'b_x.yjs'), join(data, 'rooms', 'b_x.yjs.bak'))
    await writeFile(join(data, 'rooms', 'b_x.yjs'), Buffer.from([255, 255, 255, 255]))
    await assert.rejects(loadClientKey(data), ClientKeyError)
  })
})

test('data/secret と data/client-key の初回作成は、一時ファイルへ書いてから置く(途中で切れた鍵を正規の名前に残さない)(③-A167)', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    const written: string[] = []
    const real = fsp.writeFile
    const m = mock.method(fsp, 'writeFile', async (p: string, ...rest: unknown[]) => {
      written.push(String(p))
      return (real as (...a: unknown[]) => Promise<void>)(p, ...rest)
    })
    syncBuiltinESMExports()
    try {
      await loadOrCreateSecret(join(data, 'secret'))
      await loadClientKey(data)
    } finally {
      m.mock.restore()
      syncBuiltinESMExports()
    }
    for (const name of ['secret', CLIENT_KEY_FILE]) {
      assert.ok(!written.includes(join(data, name)), `${name} へ直接書いた: ${written.join(', ')}`)
      assert.ok(written.some((p) => p.startsWith(join(data, `${name}.tmp-`))), `${name}: ${written.join(', ')}`)
    }
    assert.deepEqual((await readdir(data)).sort(), [CLIENT_KEY_FILE, 'secret'].sort())
    if (process.platform !== 'win32') for (const n of ['secret', CLIENT_KEY_FILE]) assert.equal(statSync(join(data, n)).mode & 0o777, 0o600)
  })
})

// ---- ③-A126 follow-up: 止まったあとの抜け道(QC_ALLOW_NEW_CLIENT_KEY=1)と、文に載せる情報 ----
test('client-key: 止まる文は、送れていないカードの数と id、戻し方(バックアップ・QC_ALLOW_NEW_CLIENT_KEY・先にアーカイブ)を載せる', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await putRoomWithCard(data, 'b_x', { gembaseId: '', syncState: '送信待ち' })
    await assert.rejects(loadClientKey(data, {}), (e: unknown) => {
      assert.ok(e instanceof ClientKeyError)
      assert.ok(e.message.includes('b_x/s_1'), e.message)
      assert.ok(e.message.includes('バックアップ'), e.message)
      assert.ok(e.message.includes('QC_ALLOW_NEW_CLIENT_KEY=1'), e.message)
      assert.ok(e.message.includes('二重'), e.message)
      return true
    })
    // 壊れた鍵 + 送信待ちでも、同じ情報(消しても「鍵が無い + 送信待ち」で止まる堂々巡りにならない出口を示す)
    await mkdir(data, { recursive: true })
    await writeFile(join(data, CLIENT_KEY_FILE), 'abcd')
    await assert.rejects(loadClientKey(data, {}), (e: unknown) => e instanceof ClientKeyError && e.message.includes('b_x/s_1') && e.message.includes('QC_ALLOW_NEW_CLIENT_KEY=1'))
  })
})

test('client-key: QC_ALLOW_NEW_CLIENT_KEY=1 なら、鍵が無い・壊れていて送信待ちがあっても新しい鍵を 1 回作って進み、大きく警告する。作ったあとは普通に読む(変数が残っていても作り直さない)', async () => {
  for (const state of ['missing', 'broken'] as const) {
    await withDir(async (dir) => {
      const data = join(dir, 'data')
      await putRoomWithCard(data, 'b_x', { gembaseId: '', syncState: '送信待ち' })
      if (state === 'broken') {
        await mkdir(data, { recursive: true })
        await writeFile(join(data, CLIENT_KEY_FILE), '')
      }
      const warns: string[] = []
      const m = mock.method(console, 'warn', (...a: unknown[]) => void warns.push(a.map(String).join(' ')))
      try {
        const key = await loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' })
        assert.match(key.toString('utf8'), /^[0-9a-f]{64}$/)
        assert.equal(readFileSync(join(data, CLIENT_KEY_FILE), 'utf8'), key.toString('utf8'))
        const text = warns.join('\n')
        assert.ok(text.includes('QC_ALLOW_NEW_CLIENT_KEY') && text.includes('b_x/s_1') && text.includes('二重'), text)
        assert.equal(text.includes(key.toString('utf8')), false, '鍵を出さない')
        // 次の起動(変数が残っている)は、作った鍵をそのまま読む
        const again = await loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' })
        assert.deepEqual(again, key)
      } finally {
        m.mock.restore()
      }
    })
  }
})

test('client-key: QC_ALLOW_NEW_CLIENT_KEY は 1 のときだけ効く(true・空・0 は効かない)。正しい鍵があれば何もしない', async () => {
  for (const v of ['true', '', '0', 'yes']) {
    await withDir(async (dir) => {
      const data = join(dir, 'data')
      await putRoomWithCard(data, 'b_x', { gembaseId: '', syncState: '送信待ち' })
      await assert.rejects(loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: v }), ClientKeyError, v)
      assert.equal(existsSync(join(data, CLIENT_KEY_FILE)), false)
    })
  }
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await mkdir(data, { recursive: true })
    await writeFile(join(data, CLIENT_KEY_FILE), 'cd34'.repeat(16))
    assert.equal((await loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' })).toString('utf8'), 'cd34'.repeat(16))
  })
})

test('バックアップの世代に data/client-key が入る(data/secret だけが入らない)', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await mkdir(join(data, 'rooms'), { recursive: true })
    await writeFile(join(data, 'secret'), 'cookie')
    const key = await loadClientKey(data, {})
    const dest = await backup(data, join(dir, 'bk'), 3)
    assert.equal(readFileSync(join(dest, CLIENT_KEY_FILE), 'utf8'), key.toString('utf8'))
    assert.equal(existsSync(join(dest, 'secret')), false)
  })
})

// ---- ③-A126 follow-up 2: QC_ALLOW_NEW_CLIENT_KEY は 1 回限り ----
test('client-key: QC_ALLOW_NEW_CLIENT_KEY は 1 回限り。使うと data/client-key.minted-by-override(日時)が残り、変数が .env に残っていても、次に鍵が無いときは使わず通常の文で止まる。印を消せばもう 1 回使える', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await putRoomWithCard(data, 'b_x', { gembaseId: '', syncState: '送信待ち' })
    const m = mock.method(console, 'warn', () => undefined)
    try {
      const first = await loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' })
      const marker = join(data, 'client-key.minted-by-override')
      assert.ok(existsSync(marker), '使った印が無い')
      assert.ok(!Number.isNaN(Date.parse(readFileSync(marker, 'utf8').trim())), '印の中身が日時でない')
      // 復旧のあと、鍵だけが無くなった(変数は .env に残ったまま): 黙って新しい鍵を作らない
      await rm(join(data, CLIENT_KEY_FILE))
      await assert.rejects(loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' }), (e: unknown) => {
        assert.ok(e instanceof ClientKeyError)
        assert.ok(e.message.includes('minted-by-override'), e.message)
        assert.ok(e.message.includes('1 回'), e.message)
        assert.ok(e.message.includes('b_x/s_1'), e.message)
        return true
      })
      assert.equal(existsSync(join(data, CLIENT_KEY_FILE)), false, '鍵を作ってしまった')
      // 壊れた鍵でも同じ
      await writeFile(join(data, CLIENT_KEY_FILE), 'abcd')
      await assert.rejects(loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' }), ClientKeyError)
      assert.equal(readFileSync(join(data, CLIENT_KEY_FILE), 'utf8'), 'abcd')
      // 印を消せば、もう 1 回使える(別の鍵ができる)
      await rm(marker)
      await rm(join(data, CLIENT_KEY_FILE))
      const second = await loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' })
      assert.notDeepEqual(second, first)
      assert.ok(existsSync(marker))
    } finally {
      m.mock.restore()
    }
  })
})

test('client-key: 通常の作成(送れていないカードが無い)では、使った印を作らない。止まる文には 1 回限りの決まりを書く', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await loadClientKey(data, {})
    assert.equal(existsSync(join(data, 'client-key.minted-by-override')), false)
  })
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await putRoomWithCard(data, 'b_x', { gembaseId: '', syncState: '更新待ち' })
    await assert.rejects(loadClientKey(data, {}), (e: unknown) => e instanceof ClientKeyError && /1 回限り/.test(e.message) && e.message.includes('minted-by-override'))
  })
})

// ---- ③-A126 follow-up 3 ----
test('client-key: 壊れた鍵で送れていないカードが無いときも、QC_ALLOW_NEW_CLIENT_KEY で作れば使った印を残し(1 回限り)、次に壊れたときは使えない', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await mkdir(data, { recursive: true })
    await writeFile(join(data, CLIENT_KEY_FILE), 'abcd') // 壊れている。部屋は無い
    const marker = join(data, 'client-key.minted-by-override')
    const key = await loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' })
    assert.match(key.toString('utf8'), /^[0-9a-f]{64}$/)
    assert.ok(existsSync(marker), '壊れた鍵を作り直したのに、使った印が無い')
    // また壊れた(変数は .env に残ったまま): 2 回目は使わず止まる
    await writeFile(join(data, CLIENT_KEY_FILE), 'abcd')
    await assert.rejects(loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' }), ClientKeyError)
    assert.equal(readFileSync(join(data, CLIENT_KEY_FILE), 'utf8'), 'abcd')
    // 鍵が無いだけ(壊れていない)で送れていないカードも無ければ、印は要らない(通常の作成)
    await rm(marker)
    await rm(join(data, CLIENT_KEY_FILE))
    await loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' })
    assert.equal(existsSync(marker), false)
  })
})

test('client-key: .yjs が読めず古い控え(.yjs.bak)しか無い部屋は「分からない」として、新しい鍵を作らず止まる。QC_ALLOW_NEW_CLIENT_KEY なら作れて、印が残る', async () => {
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    // 控えには送れていないカードが無い(古い状態)。本体の .yjs は壊れていて、そのあとの状態は分からない
    await putRoomWithCard(data, 'b_x', { gembaseId: 'rec1', syncState: '' })
    await rename(join(data, 'rooms', 'b_x.yjs'), join(data, 'rooms', 'b_x.yjs.bak'))
    await writeFile(join(data, 'rooms', 'b_x.yjs'), Buffer.from([255, 255, 255, 255]))
    await assert.rejects(loadClientKey(data, {}), (e: unknown) => e instanceof ClientKeyError && e.message.includes('b_x') && /読めず|読めません/.test(e.message))
    assert.equal(existsSync(join(data, CLIENT_KEY_FILE)), false, '新しい鍵を作った')
    const warn = mock.method(console, 'warn', () => undefined)
    try {
      await loadClientKey(data, { QC_ALLOW_NEW_CLIENT_KEY: '1' })
    } finally {
      warn.mock.restore()
    }
    assert.ok(existsSync(join(data, CLIENT_KEY_FILE)))
    assert.ok(existsSync(join(data, 'client-key.minted-by-override')))
  })
  // .yjs が正しく読めるなら、控えが古くても関係ない(通常どおり作れる)
  await withDir(async (dir) => {
    const data = join(dir, 'data')
    await putRoomWithCard(data, 'b_x', { gembaseId: 'rec1', syncState: '' })
    await writeFile(join(data, 'rooms', 'b_x.yjs.bak'), Buffer.from([255, 255]))
    assert.match((await loadClientKey(data, {})).toString('utf8'), /^[0-9a-f]{64}$/)
  })
})
