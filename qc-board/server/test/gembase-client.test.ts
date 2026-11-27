import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { inspect } from 'node:util'
import { GembaseError, createGembaseClient, type Credential } from '../src/gembase/client'
import { readGembaseConfig } from '../src/gembase/config'
import type { GembaseRecord } from '../src/gembase/mapping'

const API = 'https://gembase.test/api'
const TOKEN = 'tok_SECRET_0123456789abcdef'
const BEARER = 'eyJbearer.SECRET.9876543210zyx'
const TOKEN_CRED: Credential = { token: TOKEN }
const BEARER_CRED: Credential = { bearer: BEARER }

interface Call {
  url: string
  method: string
  headers: Headers
  body: unknown
  signal: AbortSignal | null | undefined
}

/** 作り物の fetch。呼ばれた内容を calls に溜め、handler の返した Response を返す */
function fakeFetch(handler: (call: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fn = (async (input: unknown, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: String(init?.method ?? 'GET'),
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
      signal: init?.signal
    }
    calls.push(call)
    return handler(call, calls.length - 1)
  }) as typeof fetch
  return { fetchImpl: fn, calls }
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const rec = (id: number): GembaseRecord => ({ $id: { value: String(id) }, receipt_no: { value: `R-${id}` } })
const page = (from: number, n: number): GembaseRecord[] => Array.from({ length: n }, (_, i) => rec(from + i))

function offsetOf(url: string): number {
  const q = new URL(url).searchParams.get('query') ?? ''
  const m = / limit 500 offset (\d+)$/.exec(q)
  assert.ok(m, `query に limit 500 offset N が付いていない: ${q}`)
  return Number(m[1])
}

async function failure(p: Promise<unknown>): Promise<GembaseError> {
  try {
    await p
  } catch (e) {
    assert.ok(e instanceof GembaseError, `GembaseError ではない: ${String(e)}`)
    return e
  }
  assert.fail('投げられるはずだった')
}

// ---- create ---------------------------------------------------------------
test('create は { app, record, clientKey } を POST し、新規の応答を返す', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { id: '17', revision: '1', receiptNo: 'R-0017' }))
  const client = createGembaseClient({ apiBase: `${API}/`, fetchImpl })
  const record = { project: { value: '試験工事' } }
  const got = await client.create('intake', record, 'board:abc', TOKEN_CRED)
  assert.deepEqual(got, { id: '17', revision: '1', existing: false, receiptNo: 'R-0017' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, `${API}/k/v1/record.json`)
  assert.equal(calls[0]!.method, 'POST')
  assert.equal(calls[0]!.headers.get('content-type'), 'application/json')
  assert.deepEqual(calls[0]!.body, { app: 'intake', record, clientKey: 'board:abc' })
})

test('create は existing: true の応答をそのまま返す', async () => {
  const { fetchImpl } = fakeFetch(() => json(200, { id: '17', revision: '4', existing: true, receiptNo: 'R-0017' }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  assert.deepEqual(await client.create('intake', {}, 'board:abc', TOKEN_CRED), {
    id: '17',
    revision: '4',
    existing: true,
    receiptNo: 'R-0017'
  })
})

test('create は receiptNo が無い応答では receiptNo の欄を作らず、数の id・revision は文字列にする', async () => {
  const { fetchImpl } = fakeFetch(() => json(200, { id: 18, revision: 2 }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const got = await client.create('request', {}, 'k', TOKEN_CRED)
  assert.deepEqual(got, { id: '18', revision: '2', existing: false })
  assert.equal('receiptNo' in got, false)
})

// ---- update ---------------------------------------------------------------
test('update は revision を付けて PUT し、新しい revision を返す', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { revision: '5' }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const record = { note: { value: '変更' } }
  assert.deepEqual(await client.update('intake', '17', record, '4', BEARER_CRED), { revision: '5' })
  assert.equal(calls[0]!.url, `${API}/k/v1/record.json`)
  assert.equal(calls[0]!.method, 'PUT')
  assert.deepEqual(calls[0]!.body, { app: 'intake', id: '17', record, revision: '4' })
})

test('update は revision が null なら revision を付けない', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { revision: '6' }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  await client.update('intake', '17', { note: { value: 'x' } }, null, BEARER_CRED)
  assert.deepEqual(calls[0]!.body, { app: 'intake', id: '17', record: { note: { value: 'x' } } })
  assert.equal('revision' in (calls[0]!.body as object), false)
})

test('update の応答に revision が無ければ unavailable', async () => {
  const { fetchImpl } = fakeFetch(() => json(200, {}))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const e = await failure(client.update('intake', '17', {}, null, TOKEN_CRED))
  assert.equal(e.kind, 'unavailable')
})

// ---- query ----------------------------------------------------------------
test('query は 500 件の次を offset 500 で読み、499 件で止まる', async () => {
  const pages = [page(0, 500), page(500, 499)]
  const { fetchImpl, calls } = fakeFetch((_c, n) => json(200, { records: pages[n] }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const q = 'intake_state = "確定" and note like "a&b=c" order by $id asc'
  const got = await client.query('intake', q, TOKEN_CRED)
  assert.equal(got.length, 999)
  assert.equal(got[0]!['$id']!.value, '0')
  assert.equal(got[998]!['$id']!.value, '998')
  assert.deepEqual(calls.map((c) => offsetOf(c.url)), [0, 500])
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'GET'])
  for (const [i, c] of calls.entries()) {
    const u = new URL(c.url)
    assert.equal(`${u.origin}${u.pathname}`, `${API}/k/v1/records.json`)
    assert.equal(u.searchParams.get('app'), 'intake')
    assert.equal(u.searchParams.get('query'), `${q} limit 500 offset ${i * 500}`)
    assert.equal(c.body, undefined)
  }
})

test('query は 500 件ちょうどなら次の頁も読み、空で止まる', async () => {
  const pages = [page(0, 500), []]
  const { fetchImpl, calls } = fakeFetch((_c, n) => json(200, { records: pages[n] }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  assert.equal((await client.query('intake', 'x = "1"', TOKEN_CRED)).length, 500)
  assert.deepEqual(calls.map((c) => offsetOf(c.url)), [0, 500])
})

test('query は 499 件の最初の頁で止まる(1 回だけ)', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { records: page(0, 499) }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  assert.equal((await client.query('intake', 'x = "1"', TOKEN_CRED)).length, 499)
  assert.equal(calls.length, 1)
})

test('query は条件が空でも limit 500 offset 0 だけを送る', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { records: [] }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  assert.deepEqual(await client.query('intake', '', TOKEN_CRED), [])
  assert.equal(new URL(calls[0]!.url).searchParams.get('query'), 'limit 500 offset 0')
})

test('query は 200 頁(10 万件)を超えて満杯が続くなら unavailable で打ち切る', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { records: page(0, 500) }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const e = await failure(client.query('intake', 'x = "1"', TOKEN_CRED))
  assert.equal(e.kind, 'unavailable')
  assert.equal(calls.length, 200)
  assert.equal(offsetOf(calls[199]!.url), 99500)
})

test('query は 500 件を超える頁(limit を無視する応答)を unavailable にする', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { records: page(0, 501) }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const e = await failure(client.query('intake', 'x = "1"', TOKEN_CRED))
  assert.equal(e.kind, 'unavailable')
  assert.equal(calls.length, 1)
})

test('query の応答に records が無ければ unavailable', async () => {
  const { fetchImpl } = fakeFetch(() => json(200, { items: [] }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const e = await failure(client.query('intake', 'x = "1"', TOKEN_CRED))
  assert.equal(e.kind, 'unavailable')
})

test('query は途中の頁が失敗したらその失敗を投げる(集めた分は返さない)', async () => {
  const { fetchImpl } = fakeFetch((_c, n) => (n === 0 ? json(200, { records: page(0, 500) }) : json(503, { code: 'X', message: 'later' })))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const e = await failure(client.query('intake', 'x = "1"', TOKEN_CRED))
  assert.equal(e.kind, 'unavailable')
  assert.equal(e.status, 503)
})

// ---- 失敗の種類 -----------------------------------------------------------
test('409 CONFLICT は conflict', async () => {
  const { fetchImpl } = fakeFetch(() => json(409, { code: 'CONFLICT', message: 'revision mismatch' }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const e = await failure(client.update('intake', '17', {}, '1', BEARER_CRED))
  assert.equal(e.kind, 'conflict')
  assert.equal(e.status, 409)
  assert.equal(e.code, 'CONFLICT')
  assert.equal(e.message, 'revision mismatch')
  assert.equal(e.name, 'GembaseError')
  assert.deepEqual(e.errors, [])
})

test('403 FIELD_LOCKED・RECORD_LOCKED・権限なし・401 は rejected', async () => {
  const cases: Array<[number, string, string]> = [
    [403, 'FIELD_LOCKED', 'record is locked by lock_field'],
    [403, 'RECORD_LOCKED', 'record is locked by its status'],
    [403, 'FORBIDDEN', 'forbidden'],
    [401, 'UNAUTHORIZED', 'token expired'],
    [404, 'NOT_FOUND', 'not found']
  ]
  for (const [status, code, message] of cases) {
    const { fetchImpl } = fakeFetch(() => json(status, { code, message }))
    const client = createGembaseClient({ apiBase: API, fetchImpl })
    const e = await failure(client.update('intake', '17', {}, null, BEARER_CRED))
    assert.equal(e.kind, 'rejected', `${status} ${code}`)
    assert.equal(e.status, status)
    assert.equal(e.code, code)
    assert.equal(e.message, message)
  }
})

test('400 INVALID_RECORD は invalid で errors をそのまま持つ', async () => {
  const errors = [{ field: 'qty', message: 'must be a number' }, 'weld_no is required']
  const { fetchImpl } = fakeFetch(() => json(400, { code: 'INVALID_RECORD', message: 'invalid record', errors }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const e = await failure(client.create('intake', {}, 'k', TOKEN_CRED))
  assert.equal(e.kind, 'invalid')
  assert.equal(e.status, 400)
  assert.equal(e.code, 'INVALID_RECORD')
  assert.deepEqual(e.errors, errors)
})

test('503・500・429 は unavailable で status を持つ', async () => {
  for (const status of [503, 500, 429]) {
    const { fetchImpl } = fakeFetch(() => json(status, { code: 'UNAVAILABLE', message: 'try later' }))
    const client = createGembaseClient({ apiBase: API, fetchImpl })
    const e = await failure(client.create('intake', {}, 'k', TOKEN_CRED))
    assert.equal(e.kind, 'unavailable', String(status))
    assert.equal(e.status, status)
  }
})

test('ゲートウェイの HTML の 502 は JSON 解析で落ちず、status つきの unavailable になる', async () => {
  const { fetchImpl } = fakeFetch(() => new Response('<html><body>Bad Gateway</body></html>', { status: 502 }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const e = await failure(client.query('intake', 'x = "1"', TOKEN_CRED))
  assert.equal(e.kind, 'unavailable')
  assert.equal(e.status, 502)
  assert.ok(e.message.includes('502'), e.message)
  assert.equal(e.message.includes('<html'), false)
  assert.deepEqual(e.errors, [])
})

test('空の本体の 504 と、本体が JSON の配列・文字列でも unavailable', async () => {
  for (const body of ['', '[1,2]', '"gateway"']) {
    const { fetchImpl } = fakeFetch(() => new Response(body, { status: 504 }))
    const client = createGembaseClient({ apiBase: API, fetchImpl })
    const e = await failure(client.create('intake', {}, 'k', TOKEN_CRED))
    assert.equal(e.kind, 'unavailable')
    assert.equal(e.status, 504)
  }
})

test('fetch が投げたら unavailable(status 0)で、原因の符号が文に入る', async () => {
  const fetchImpl = (async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) })
  }) as typeof fetch
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  const e = await failure(client.create('intake', {}, 'k', TOKEN_CRED))
  assert.equal(e.kind, 'unavailable')
  assert.equal(e.status, 0)
  assert.equal(e.code, 'NETWORK_ERROR')
  assert.ok(e.message.includes('ECONNREFUSED'), e.message)
})

test('時間切れは unavailable(status 0、TIMEOUT)で、signal を渡して中断する', { timeout: 5000 }, async () => {
  let seen: AbortSignal | null | undefined
  const { fetchImpl } = fakeFetch(
    (c) =>
      new Promise<Response>((_res, rej) => {
        seen = c.signal
        c.signal?.addEventListener('abort', () => rej(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })))
      })
  )
  const client = createGembaseClient({ apiBase: API, fetchImpl, timeoutMs: 30 })
  const e = await failure(client.update('intake', '17', {}, null, BEARER_CRED))
  assert.equal(e.kind, 'unavailable')
  assert.equal(e.status, 0)
  assert.equal(e.code, 'TIMEOUT')
  assert.equal(seen?.aborted, true)
})

test('応答の本体の読み出しが止まっても時間切れで unavailable', { timeout: 5000 }, async () => {
  const fetchImpl = (async (_u: unknown, init?: RequestInit) => ({
    ok: true,
    status: 200,
    text: () =>
      new Promise<string>((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
  })) as unknown as typeof fetch
  const client = createGembaseClient({ apiBase: API, fetchImpl, timeoutMs: 30 })
  const e = await failure(client.query('intake', 'x = "1"', TOKEN_CRED))
  assert.equal(e.kind, 'unavailable')
  assert.equal(e.code, 'TIMEOUT')
})

test('200 でも本体が JSON でなければ unavailable、create の応答に id が無くても unavailable', async () => {
  const html = fakeFetch(() => new Response('<html>login</html>', { status: 200 }))
  const e1 = await failure(createGembaseClient({ apiBase: API, fetchImpl: html.fetchImpl }).create('intake', {}, 'k', TOKEN_CRED))
  assert.equal(e1.kind, 'unavailable')
  assert.equal(e1.status, 200)
  const noId = fakeFetch(() => json(200, { revision: '1' }))
  const e2 = await failure(createGembaseClient({ apiBase: API, fetchImpl: noId.fetchImpl }).create('intake', {}, 'k', TOKEN_CRED))
  assert.equal(e2.kind, 'unavailable')
})

test('再試行しない: 503 でも fetch は 1 回だけ', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(503, { code: 'UNAVAILABLE', message: 'x' }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  await failure(client.create('intake', {}, 'k', TOKEN_CRED))
  await failure(client.update('intake', '1', {}, null, TOKEN_CRED))
  await failure(client.query('intake', 'x = "1"', TOKEN_CRED))
  assert.equal(calls.length, 3)
})

test('成功しても失敗しても時間切れのタイマーを残さない', async () => {
  const timers = (): number => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length
  const before = timers()
  const ok = fakeFetch(() => json(200, { id: '1', revision: '1' }))
  await createGembaseClient({ apiBase: API, fetchImpl: ok.fetchImpl, timeoutMs: 60_000 }).create('intake', {}, 'k', TOKEN_CRED)
  const ng = fakeFetch(() => json(503, { code: 'X', message: 'x' }))
  await failure(createGembaseClient({ apiBase: API, fetchImpl: ng.fetchImpl, timeoutMs: 60_000 }).create('intake', {}, 'k', TOKEN_CRED))
  const thrown = (async () => {
    throw new TypeError('fetch failed')
  }) as typeof fetch
  await failure(createGembaseClient({ apiBase: API, fetchImpl: thrown, timeoutMs: 60_000 }).create('intake', {}, 'k', TOKEN_CRED))
  assert.equal(timers(), before)
})

// ---- 認証のヘッダ ---------------------------------------------------------
test('token は x-cybozu-api-token だけ、bearer は Authorization: Bearer だけを付ける(3 つの呼びとも)', async () => {
  const { fetchImpl, calls } = fakeFetch((c) => (c.method === 'GET' ? json(200, { records: [] }) : json(200, { id: '1', revision: '1' })))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  for (const cred of [TOKEN_CRED, BEARER_CRED]) {
    await client.create('intake', {}, 'k', cred)
    await client.update('intake', '1', {}, null, cred)
    await client.query('intake', 'x = "1"', cred)
  }
  assert.equal(calls.length, 6)
  for (const c of calls.slice(0, 3)) {
    assert.equal(c.headers.get('x-cybozu-api-token'), TOKEN)
    assert.equal(c.headers.get('authorization'), null)
  }
  for (const c of calls.slice(3)) {
    assert.equal(c.headers.get('authorization'), `Bearer ${BEARER}`)
    assert.equal(c.headers.get('x-cybozu-api-token'), null)
  }
})

test('空の認証情報は通信する前に投げる', async () => {
  const { fetchImpl, calls } = fakeFetch(() => json(200, { id: '1', revision: '1' }))
  const client = createGembaseClient({ apiBase: API, fetchImpl })
  await assert.rejects(client.create('intake', {}, 'k', { token: '' }), TypeError)
  await assert.rejects(client.create('intake', {}, 'k', { bearer: '' }), TypeError)
  assert.equal(calls.length, 0)
})

// ---- トークンを文・投げた物に入れない -------------------------------------
test('失敗の文・JSON・stack・inspect のどこにも token / bearer の値が入らない', { timeout: 10000 }, async () => {
  for (const [cred, secret] of [
    [TOKEN_CRED, TOKEN],
    [BEARER_CRED, BEARER]
  ] as Array<[Credential, string]>) {
    const hangs = (c: Call) =>
      new Promise<Response>((_res, rej) => {
        c.signal?.addEventListener('abort', () => rej(Object.assign(new Error(`aborted ${secret}`), { name: 'AbortError' })))
      })
    const handlers: Array<[string, (c: Call) => Response | Promise<Response>, number | undefined]> = [
      ['409', () => json(409, { code: 'CONFLICT', message: `revision mismatch for ${secret}` }), undefined],
      ['403', () => json(403, { code: 'FIELD_LOCKED', message: `locked: header ${secret}` }), undefined],
      ['400', () => json(400, { code: 'INVALID_RECORD', message: 'bad', errors: [{ message: `echo ${secret}` }] }), undefined],
      ['503', () => json(503, { code: 'UNAVAILABLE', message: `Authorization: Bearer ${secret}` }), undefined],
      ['502 html', () => new Response(`<html>${secret}</html>`, { status: 502 }), undefined],
      ['200 junk', () => new Response(`junk ${secret}`, { status: 200 }), undefined],
      [
        'network',
        () => {
          throw new TypeError(`fetch failed with ${secret}`, { cause: { code: `E_${secret}` } })
        },
        undefined
      ],
      ['timeout', hangs, 30]
    ]
    for (const [name, handler, timeoutMs] of handlers) {
      const { fetchImpl } = fakeFetch(handler)
      const client = createGembaseClient({ apiBase: API, fetchImpl, ...(timeoutMs ? { timeoutMs } : {}) })
      for (const run of [
        () => client.create('intake', {}, 'k', cred),
        () => client.update('intake', '1', {}, '1', cred),
        () => client.query('intake', 'x = "1"', cred)
      ]) {
        const e = await failure(run())
        const dump = [e.message, JSON.stringify(e), e.stack ?? '', inspect(e, { depth: 5 }), String(e)].join('\n')
        assert.equal(dump.includes(secret), false, `${name}: 値が漏れた`)
        assert.equal(dump.includes('SECRET'), false, `${name}: 値の一部が漏れた`)
      }
    }
  }
})

// ---- redirect -------------------------------------------------------------
test('転送(3xx)には従わず、api-token ヘッダーを別の宛先へ運ばない', async () => {
  const seen: string[] = []
  const target = createServer((req, res) => {
    seen.push(String(req.headers['x-cybozu-api-token'] ?? ''))
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"records":[]}')
  })
  await new Promise<void>((ok) => target.listen(0, '127.0.0.1', ok))
  const targetPort = (target.address() as AddressInfo).port
  const front = createServer((_req, res) => {
    res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/k/v1/records.json` }).end()
  })
  await new Promise<void>((ok) => front.listen(0, '127.0.0.1', ok))
  const frontPort = (front.address() as AddressInfo).port
  try {
    const client = createGembaseClient({ apiBase: `http://127.0.0.1:${frontPort}/api` })
    const e = await failure(client.query('intake', '', TOKEN_CRED))
    assert.equal(e.kind, 'unavailable')
    assert.deepEqual(seen, [], '転送先に届いてしまった')
    assert.equal([e.message, e.stack ?? '', inspect(e, { depth: 5 })].join('\n').includes(TOKEN), false)
  } finally {
    front.close()
    target.close()
  }
})

// ---- readGembaseConfig ----------------------------------------------------
const GOOD_JSON = {
  apiBase: 'https://gembase.test/api/',
  recordUrl: 'https://gembase.test/#/intake/{id}',
  publicUrl: 'http://127.0.0.1:5999/',
  cognito: { region: 'ap-northeast-1', userPoolId: 'ap-northeast-1_TESTPOOL', clientId: 'testclientid' }
}
const GOOD_ENV = { QC_GEMBASE_INTAKE_TOKEN: 'intake-token-SECRET-A', QC_GEMBASE_REQUEST_TOKEN: 'request-token-SECRET-B' }

/** 作り物の fs。files に無いパスは ENOENT */
function fakeFs(files: Record<string, string>) {
  const reads: string[] = []
  return {
    reads,
    readFileSync(path: string, _enc: 'utf8'): string {
      reads.push(path)
      const text = files[path]
      if (text === undefined) throw Object.assign(new Error(`ENOENT: no such file, open '${path}'`), { code: 'ENOENT' })
      return text
    }
  }
}

function configError(env: Record<string, string | undefined>, files: Record<string, string>): Error {
  try {
    readGembaseConfig(env, fakeFs(files))
  } catch (e) {
    assert.ok(e instanceof Error)
    return e
  }
  assert.fail('投げられるはずだった')
}

test('readGembaseConfig は config/gembase.json と環境のトークンを 1 つにまとめ、末尾の / を落とす', () => {
  const fs = fakeFs({ 'config/gembase.json': JSON.stringify(GOOD_JSON) })
  const c = readGembaseConfig(GOOD_ENV, fs)
  assert.deepEqual(fs.reads, ['config/gembase.json'])
  assert.equal(c.apiBase, 'https://gembase.test/api')
  assert.equal(c.recordUrl, 'https://gembase.test/#/intake/{id}')
  assert.equal(c.publicUrl, 'http://127.0.0.1:5999')
  assert.deepEqual(c.cognito, GOOD_JSON.cognito)
  assert.equal(c.intakeToken, 'intake-token-SECRET-A')
  assert.equal(c.requestToken, 'request-token-SECRET-B')
  assert.equal(c.cognitoEndpoint, 'https://cognito-idp.ap-northeast-1.amazonaws.com/')
  assert.equal(c.cognitoJwksUri, 'https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_TESTPOOL/.well-known/jwks.json')
})

test('readGembaseConfig は publicUrl を省略できる(QC_PUBLIC_URL・既定の決定は resolvePublicUrl の仕事)', () => {
  const { publicUrl: _drop, ...rest } = GOOD_JSON
  const c = readGembaseConfig(GOOD_ENV, fakeFs({ 'config/gembase.json': JSON.stringify(rest) }))
  assert.equal(c.publicUrl, undefined)
  assert.equal('publicUrl' in c, false)
  // 空白だけも「書いていない」と同じ
  const blank = readGembaseConfig(GOOD_ENV, fakeFs({ 'config/gembase.json': JSON.stringify({ ...rest, publicUrl: '  ' }) }))
  assert.equal(blank.publicUrl, undefined)
})

test('readGembaseConfig の JWKS の既定は窓口の差し替えとは独立に region・userPoolId から決まる', () => {
  const fs = fakeFs({ 'config/gembase.json': JSON.stringify(GOOD_JSON) })
  const c = readGembaseConfig({ ...GOOD_ENV, QC_COGNITO_ENDPOINT: 'http://127.0.0.1:7001/' }, fs)
  assert.equal(c.cognitoEndpoint, 'http://127.0.0.1:7001/')
  assert.equal(c.cognitoJwksUri, 'https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_TESTPOOL/.well-known/jwks.json')
})

test('readGembaseConfig は QC_GEMBASE_CONFIG・QC_COGNITO_ENDPOINT・QC_COGNITO_JWKS_URI で差し替えられる', () => {
  const fs = fakeFs({ 'tmp/g.json': JSON.stringify(GOOD_JSON) })
  const c = readGembaseConfig(
    { ...GOOD_ENV, QC_GEMBASE_CONFIG: 'tmp/g.json', QC_COGNITO_ENDPOINT: 'http://127.0.0.1:7001/', QC_COGNITO_JWKS_URI: 'http://127.0.0.1:7001/jwks.json' },
    fs
  )
  assert.deepEqual(fs.reads, ['tmp/g.json'])
  assert.equal(c.cognitoEndpoint, 'http://127.0.0.1:7001/')
  assert.equal(c.cognitoJwksUri, 'http://127.0.0.1:7001/jwks.json')
})

test('readGembaseConfig は https でない QC_COGNITO_ENDPOINT・QC_COGNITO_JWKS_URI を、ループバック以外では断る(パスワードを平文で送らない)', () => {
  const files = { 'config/gembase.json': JSON.stringify(GOOD_JSON) }
  for (const name of ['QC_COGNITO_ENDPOINT', 'QC_COGNITO_JWKS_URI']) {
    for (const bad of ['http://cognito.example.test/', 'http://192.168.0.5:7001/', 'http://127.0.0.1.evil.test/', 'http://localhost.evil.test/', 'ftp://127.0.0.1/', 'not a url']) {
      const e = configError({ ...GOOD_ENV, [name]: bad }, files)
      assert.ok(e.message.includes(name), `${name} ${bad}: ${e.message}`)
    }
    // https は どのホストでも、http は ループバック(127.0.0.1・::1・localhost)だけ通る
    for (const good of ['https://cognito.example.test/', 'http://127.0.0.1:7001/', 'http://[::1]:7001/', 'http://localhost:7001/x']) {
      readGembaseConfig({ ...GOOD_ENV, [name]: good }, fakeFs(files))
    }
  }
  // 設定ファイルの値ではなく、環境変数が指す先だけを見る(何も書かなければ既定の https)
  readGembaseConfig(GOOD_ENV, fakeFs(files))
})

test('readGembaseConfig はトークンが欠けたら何が欠けたかを投げ、トークンの値は文に入れない', () => {
  const files = { 'config/gembase.json': JSON.stringify(GOOD_JSON) }
  const noIntake = configError({ QC_GEMBASE_REQUEST_TOKEN: 'request-token-SECRET-B' }, files)
  assert.ok(noIntake.message.includes('QC_GEMBASE_INTAKE_TOKEN'), noIntake.message)
  assert.equal(noIntake.message.includes('QC_GEMBASE_REQUEST_TOKEN'), false)
  assert.equal(noIntake.message.includes('SECRET'), false)
  const noRequest = configError({ QC_GEMBASE_INTAKE_TOKEN: 'intake-token-SECRET-A' }, files)
  assert.ok(noRequest.message.includes('QC_GEMBASE_REQUEST_TOKEN'), noRequest.message)
  assert.equal(noRequest.message.includes('QC_GEMBASE_INTAKE_TOKEN'), false)
  assert.equal(noRequest.message.includes('SECRET'), false)
  const neither = configError({}, files)
  assert.ok(neither.message.includes('QC_GEMBASE_INTAKE_TOKEN') && neither.message.includes('QC_GEMBASE_REQUEST_TOKEN'), neither.message)
  // 空・空白だけも欠けとして扱う
  const blank = configError({ QC_GEMBASE_INTAKE_TOKEN: '   ', QC_GEMBASE_REQUEST_TOKEN: '' }, files)
  assert.ok(blank.message.includes('QC_GEMBASE_INTAKE_TOKEN') && blank.message.includes('QC_GEMBASE_REQUEST_TOKEN'), blank.message)
})

test('readGembaseConfig は config/gembase.json が無ければそのパスを投げる', () => {
  const e = configError(GOOD_ENV, {})
  assert.ok(e.message.includes('config/gembase.json'), e.message)
  assert.equal(e.message.includes('SECRET'), false)
})

test('readGembaseConfig は JSON として読めなければ投げ、中身を文に入れない', () => {
  const e = configError(GOOD_ENV, { 'config/gembase.json': '{ "apiBase": "leak-SECRET-body" ' })
  assert.ok(e.message.includes('config/gembase.json'), e.message)
  assert.equal(e.message.includes('SECRET'), false)
})

test('readGembaseConfig は欠けた欄・形の違う欄を全部並べて投げる', () => {
  const bad = {
    apiBase: '',
    recordUrl: 'https://gembase.test/#/intake/',
    publicUrl: 'ftp://127.0.0.1',
    cognito: { region: 'ap-northeast-1', clientId: 'x' }
  }
  const e = configError(GOOD_ENV, { 'config/gembase.json': JSON.stringify(bad) })
  for (const name of ['apiBase', 'recordUrl', 'publicUrl', 'cognito.userPoolId']) {
    assert.ok(e.message.includes(name), `${name} が文に無い: ${e.message}`)
  }
  assert.equal(e.message.includes('cognito.region'), false)
  assert.equal(e.message.includes('cognito.clientId'), false)
  assert.equal(e.message.includes('SECRET'), false)
})

test('③-A132: apiBase・recordUrl は https だけ(http はこの端末の 127.0.0.1・localhost・::1 だけ)。欄の名前を出し、値とトークンは出さない', () => {
  const files = (over: Record<string, string>) => ({ 'config/gembase.json': JSON.stringify({ ...GOOD_JSON, ...over }) })
  const hosts = {
    bad: ['http://gembase.example', 'HTTP://gembase.example', 'http://192.168.0.5:7001', 'http://127.0.0.2:7001', 'http://127.0.0.1.evil.test', 'http://localhost.evil.test', 'http://127.0.0.1@evil.test', 'ftp://127.0.0.1', 'not a url'],
    good: ['https://gembase.example', 'http://127.0.0.1:7001', 'http://[::1]:7001', 'http://localhost:7001']
  }
  for (const [field, tail] of [['apiBase', ''], ['recordUrl', '/app/intake/{id}']] as const) {
    for (const bad of hosts.bad) {
      const e = configError(GOOD_ENV, files({ [field]: `${bad}${tail}` }))
      assert.ok(e.message.includes(`config/gembase.json の ${field}`), `${field} ${bad}: ${e.message}`)
      assert.ok(e.message.includes(bad === 'not a url' ? 'URL として読めません' : 'https の URL にしてください'), e.message)
      for (const other of ['apiBase', 'recordUrl'].filter((n) => n !== field)) assert.equal(e.message.includes(other), false, `${bad}: ${e.message}`)
      for (const secret of ['SECRET', 'gembase.example', 'evil.test', '192.168.0.5']) assert.equal(e.message.includes(secret), false, `${bad}: ${e.message}`)
    }
    for (const good of hosts.good) readGembaseConfig(GOOD_ENV, fakeFs(files({ [field]: `${good}${tail}` })))
  }
  // {id} の無い recordUrl は、https でも断る
  const noId = configError(GOOD_ENV, files({ recordUrl: 'https://gembase.test/app/intake/' }))
  assert.ok(noId.message.includes('recordUrl') && noId.message.includes('{id}'), noId.message)
  // publicUrl はこのボード自身のアドレス(gembase の宛先ではない)。ここの規則は掛けない
  readGembaseConfig(GOOD_ENV, fakeFs(files({ publicUrl: 'http://board.example:7001' })))
})

test('readGembaseConfig は cognito の欄ごと無い設定も投げる', () => {
  const { cognito: _drop, ...rest } = GOOD_JSON
  const e = configError(GOOD_ENV, { 'config/gembase.json': JSON.stringify(rest) })
  for (const name of ['cognito.region', 'cognito.userPoolId', 'cognito.clientId']) {
    assert.ok(e.message.includes(name), `${name} が文に無い: ${e.message}`)
  }
})
