/**
 * scripts/fake-gembase.mjs(E2E の作り物の gembase)が、本物の呼び口(createGembaseClient)から見て gembase の約束どおりに答えること。
 * E2E は作り物を「正しい物」として使うので、作り物の側のずれをここで押さえる。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { GembaseError, createGembaseClient, type Credential } from '../src/gembase/client'
import { startFakeGembase, type FakeGembase } from '../../scripts/fake-gembase.mjs'

const BOARD = 'tok_BOARD_0123456789'
const VIEW = 'tok_VIEW_0123456789'
const tokens = { [BOARD]: { label: 'board', apps: ['intake' as const] }, [VIEW]: { label: 'view', apps: ['request' as const], write: false } }
const boardCred: Credential = { token: BOARD }
const viewCred: Credential = { token: VIEW }

/** 利用者のアクセストークンの形(署名は作り物は見ない)。username だけ読まれる */
const bearerFor = (username: string): Credential => ({ bearer: `h.${Buffer.from(JSON.stringify({ username })).toString('base64url')}.s` })

const rec = (over: Record<string, unknown> = {}) => ({
  project: { value: '試験工事' },
  items: { value: [{ value: { target_id: { value: 'Z9-M0001' }, qty: { value: '3' } } }] },
  ...Object.fromEntries(Object.entries(over).map(([k, v]) => [k, { value: v }]))
})

async function withFake(fn: (g: FakeGembase, api: ReturnType<typeof createGembaseClient>) => Promise<void>, now?: () => number): Promise<void> {
  const g = await startFakeGembase({ tokens, ...(now ? { now } : {}) })
  try {
    await fn(g, createGembaseClient({ apiBase: g.url }))
  } finally {
    await g.close()
  }
}

const rejects = (p: Promise<unknown>, kind: string, status: number, code: string) =>
  assert.rejects(p, (e: unknown) => e instanceof GembaseError && e.kind === kind && e.status === status && e.code === code)

test('作成: 受付番号は YYYYMMDD-NNN(日本時間の日付・日ごとの連番)で、clientKey の再送は同じ受付(existing)を返す', async () => {
  // 2026-11-15 23:30 UTC = 日本時間では 2026-11-16 08:30、2026-11-16 15:30 UTC = 日本時間では 11-17 00:30
  let t = Date.UTC(2026, 10, 15, 23, 30)
  await withFake(async (g, api) => {
    const a = await api.create('intake', rec(), 'key-a', boardCred)
    assert.deepEqual({ ...a }, { id: '1', revision: '1', existing: false, receiptNo: '20261116-001' })
    const b = await api.create('intake', rec(), 'key-b', boardCred)
    assert.equal(b.receiptNo, '20261116-002')
    const again = await api.create('intake', rec({ project: '別の中身' }), 'key-a', boardCred)
    assert.deepEqual({ ...again }, { id: '1', revision: '1', existing: true, receiptNo: '20261116-001' })
    assert.equal(g.intakes().length, 2)
    t = Date.UTC(2026, 10, 16, 15, 30)
    const c = await api.create('intake', rec(), 'key-c', boardCred)
    assert.equal(c.receiptNo, '20261117-001', '日が変わると連番は 001 から')
  }, () => t)
})

test('作成: 作成者は、Bearer なら username、API トークンなら見出し。受付の状態の既定は 要確認、明細の行には id が付く', async () => {
  await withFake(async (g, api) => {
    const a = await api.create('intake', rec(), 'k1', bearerFor('requester1'))
    const b = await api.create('intake', rec({ intake_state: '確定' }), 'k2', boardCred)
    assert.equal(g.valueOf(g.find('intake', a.id), 'created_by'), 'requester1')
    assert.equal(g.valueOf(g.find('intake', b.id), 'created_by'), 'board')
    assert.equal(g.valueOf(g.find('intake', a.id), 'intake_state'), '要確認')
    assert.equal(g.valueOf(g.find('intake', b.id), 'intake_state'), '確定')
    const rows = g.valueOf(g.find('intake', a.id), 'items') as Array<{ id: string }>
    assert.match(rows[0]!.id, /^\d+$/)
    assert.deepEqual(g.calls.map((c) => c.who), ['bearer:requester1', 'token:board'])
  })
})

test('更新: 欄の一部を書き、版が進む。古い版は 409 CONFLICT、版を付けなければ楽観ロックなし、無い受付は 404', async () => {
  await withFake(async (g, api) => {
    const { id } = await api.create('intake', rec(), 'k1', boardCred)
    assert.deepEqual(await api.update('intake', id, { note: { value: 'メモ' } }, '1', bearerFor('requester1')), { revision: '2' })
    assert.equal(g.valueOf(g.find('intake', id), 'note'), 'メモ')
    assert.equal(g.valueOf(g.find('intake', id), 'project'), '試験工事', '書かなかった欄は残る')
    await rejects(api.update('intake', id, { note: { value: 'また' } }, '1', boardCred), 'conflict', 409, 'CONFLICT')
    assert.equal(g.valueOf(g.find('intake', id), 'note'), 'メモ', '断った書込は効かない')
    assert.deepEqual(await api.update('intake', id, { note: { value: '版なし' } }, null, boardCred), { revision: '3' })
    await rejects(api.update('intake', '999', { note: { value: 'x' } }, null, boardCred), 'rejected', 404, 'RECORD_NOT_FOUND')
  })
})

test('更新: 明細の行 id は残り、id の無い行には新しい id が付く', async () => {
  await withFake(async (g, api) => {
    const { id } = await api.create('intake', rec(), 'k1', boardCred)
    const first = (g.valueOf(g.find('intake', id), 'items') as Array<{ id: string }>)[0]!.id
    await api.update('intake', id, { items: { value: [{ id: first, value: { target_id: { value: 'Z9-M0002' } } }, { value: { target_id: { value: 'Z9-M0003' } } }] } }, null, boardCred)
    const rows = g.valueOf(g.find('intake', id), 'items') as Array<{ id: string; value: { target_id: { value: string } } }>
    assert.equal(rows.length, 2)
    assert.equal(rows[0]!.id, first)
    assert.equal(rows[0]!.value.target_id.value, 'Z9-M0002')
    assert.notEqual(rows[1]!.id, first)
  })
})

test('lockNextPut: 次の PUT 1 回だけ 403 RECORD_LOCKED で、受付は変わらない', async () => {
  await withFake(async (g, api) => {
    const { id } = await api.create('intake', rec(), 'k1', boardCred)
    g.lockNextPut(id)
    await rejects(api.update('intake', id, { note: { value: 'a' } }, null, boardCred), 'rejected', 403, 'RECORD_LOCKED')
    assert.equal(g.valueOf(g.find('intake', id), 'note'), undefined)
    assert.equal(g.find('intake', id)!.revision, '1')
    assert.deepEqual(await api.update('intake', id, { note: { value: 'b' } }, null, boardCred), { revision: '2' }, '2 回目は通る')
  })
})

test('検索: $id in と intake_id in(escape した値も)と limit/offset。ほかの検索は 400 INVALID_QUERY', async () => {
  await withFake(async (g, api) => {
    const ids: string[] = []
    for (let i = 0; i < 4; i++) ids.push((await api.create('intake', rec({ note: `n${i}` }), `k${i}`, boardCred)).id)
    g.addRequest(ids[1]!, '割当済')
    g.addRequest(ids[1]!, '保留')
    g.addRequest(ids[2]!, '完了')

    const got = await api.query('intake', `$id in ("${ids[0]}","${ids[2]}")`, boardCred)
    assert.deepEqual(got.map((r) => r['$id']!.value), [ids[0], ids[2]])
    assert.equal(got[0]!['$revision']!.value, '1')
    assert.equal(got[0]!['receipt_no']!.value, g.find('intake', ids[0]!)!.receiptNo)

    const reqs = await api.query('request', `intake_id in ("${ids[1]}")`, viewCred)
    assert.deepEqual(reqs.map((r) => r['ステータス']!.value), ['割当済', '保留'])
    assert.deepEqual((await api.query('request', 'intake_id in ("999")', viewCred)).length, 0)

    // 条件なしの全件(client.query が付ける limit/offset で頁になる)。値の escape(" と \)も戻す
    assert.equal((await api.query('intake', '', boardCred)).length, 4)
    assert.equal((await api.query('intake', `$id in ("a\\"b","${ids[3]}")`, boardCred)).length, 1)

    const raw = (q: string, cred: Record<string, string>) => fetch(`${g.url}/k/v1/records.json?app=intake&query=${encodeURIComponent(q)}`, { headers: cred })
    const page = (await (await raw('limit 2 offset 3', { 'x-cybozu-api-token': BOARD })).json()) as { records: unknown[] }
    assert.equal(page.records.length, 1, 'offset 3 から limit 2 → 残り 1 件')
    const bad = await raw('note = "x"', { 'x-cybozu-api-token': BOARD })
    assert.equal(bad.status, 400)
    assert.equal(((await bad.json()) as { code: string }).code, 'INVALID_QUERY')
    assert.equal((await raw('limit 501', { 'x-cybozu-api-token': BOARD })).status, 400)
    assert.equal((await fetch(`${g.url}/k/v1/records.json?app=request&query=${encodeURIComponent('$id in ("1")')}`, { headers: { 'x-cybozu-api-token': VIEW } })).status, 200)
    assert.equal((await fetch(`${g.url}/k/v1/records.json?app=intake&query=${encodeURIComponent('intake_id in ("1")')}`, { headers: { 'x-cybozu-api-token': BOARD } })).status, 400, 'intake を intake_id では引けない')
  })
})

test('認証: 知らないトークン・壊れた Bearer は 401、許されないアプリ・書込は 403', async () => {
  await withFake(async (g, api) => {
    const { id } = await api.create('intake', rec(), 'k1', boardCred)
    await rejects(api.query('intake', '', { token: 'unknown_token' }), 'rejected', 401, 'UNAUTHORIZED')
    await rejects(api.query('intake', '', { bearer: 'not-a-jwt' }), 'rejected', 401, 'UNAUTHORIZED')
    await rejects(api.query('request', '', boardCred), 'rejected', 403, 'FORBIDDEN') // ボード用トークンは request を使えない
    await rejects(api.query('intake', '', viewCred), 'rejected', 403, 'FORBIDDEN') // 依頼用トークンは intake を使えない
    await rejects(api.update('request', '1', { x: { value: 1 } }, null, viewCred), 'rejected', 403, 'FORBIDDEN') // 読むだけのトークンは書けない
    assert.equal(g.find('intake', id)!.revision, '1')
    const raw = await fetch(`${g.url}/k/v1/record.json`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(raw.status, 401, '認証なし')
  })
})

test('INVALID_RECORD: { value } でない欄は 400。壊れた JSON も 400', async () => {
  await withFake(async (g, api) => {
    await assert.rejects(
      api.create('intake', { project: '直に文字列' } as never, 'k1', boardCred),
      (e: unknown) => e instanceof GembaseError && e.kind === 'invalid' && e.code === 'INVALID_RECORD' && e.errors.length === 1
    )
    assert.equal(g.intakes().length, 0)
    const bad = await fetch(`${g.url}/k/v1/record.json`, { method: 'POST', headers: { 'x-cybozu-api-token': BOARD, 'content-type': 'application/json' }, body: '{' })
    assert.equal(bad.status, 400)
  })
})

test('setDown: どの呼び出しにも 503(unavailable)。戻すと通る。loseNextResponse: 書込は済むが応答は届かず、再送は existing', async () => {
  await withFake(async (g, api) => {
    g.setDown(true)
    await rejects(api.create('intake', rec(), 'k1', boardCred), 'unavailable', 503, 'UNAVAILABLE')
    await rejects(api.query('intake', '', boardCred), 'unavailable', 503, 'UNAVAILABLE')
    assert.equal(g.intakes().length, 0, '止まっている間は何も作られない')
    g.setDown(false)
    g.loseNextResponse()
    await assert.rejects(api.create('intake', rec(), 'k1', boardCred), (e: unknown) => e instanceof GembaseError && e.kind === 'unavailable')
    assert.equal(g.intakes().length, 1, '応答が届かなくても受付はできている')
    const again = await api.create('intake', rec(), 'k1', boardCred)
    assert.equal(again.existing, true)
    assert.equal(again.receiptNo, g.intakes()[0]!.receiptNo)
    assert.equal(g.intakes().length, 1)
    assert.equal(g.calls.filter((c) => c.dropped).length, 1)
  })
})

test('changeIntake / setRequestStatus: 画面での直しの代わり。版が進む', async () => {
  await withFake(async (g, api) => {
    const { id } = await api.create('intake', rec(), 'k1', boardCred)
    g.changeIntake(id, { note: 'ほかの人' })
    assert.equal(g.find('intake', id)!.revision, '2')
    await rejects(api.update('intake', id, { note: { value: 'x' } }, '1', boardCred), 'conflict', 409, 'CONFLICT')
    const r = g.addRequest(id, '割当済')
    g.setRequestStatus(r.id, '保留')
    const got = await api.query('request', `intake_id in ("${id}")`, viewCred)
    assert.equal(got[0]!['ステータス']!.value, '保留')
  })
})
