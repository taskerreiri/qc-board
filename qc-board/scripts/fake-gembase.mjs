// 試験用の作り物の gembase(本物のネットワークには出ない)。E2E(scripts/e2e-sync.mjs)と server/test/fake-gembase.test.ts が使う。
// 本番の gembase のうち、図面ボードが使う分だけを 127.0.0.1 の空きポートで答える:
//   POST /k/v1/record.json    {app, record, clientKey} -> {id, revision, receiptNo}(同じ clientKey の再送は existing: true で同じ受付)
//   PUT  /k/v1/record.json    {app, id, record, revision?} -> {revision}(版が古いと 409 CONFLICT、ロック中は 403 RECORD_LOCKED)
//   GET  /k/v1/records.json?app=&query=   `$id in (...)` / `intake_id in (...)` と `limit N offset M`(それ以外の検索は 400)
// 受付番号 receipt_no は `YYYYMMDD-NNN`(日本時間の日付、日ごとの連番)。レコードは { 欄コード: { value } } で、$id・$revision を含む。
// 認証: Authorization: Bearer <JWT> は username を作成者(created_by)にし、x-cybozu-api-token は tokens の見出しを作成者にする。
//   tokens({ <トークン>: { label, apps, write } })を渡すと、知らないトークンは 401、許されていないアプリ・書込は 403(渡さなければ空でないトークンを全部受ける)。
// 使い方: const g = await startFakeGembase({ tokens }); ...g.url... ; await g.close()
//   g.setDown(true) の間は、どの呼び出しにも 503 を返す。g.calls は呼び出しの記録(誰が・何を・結果は何か)。
import { createServer } from 'node:http'

const APPS = ['intake', 'request']
const JST_OFFSET_MS = 9 * 3600_000
const pad = (n, w) => String(n).padStart(w, '0')
const clone = (v) => structuredClone(v)

/** 日本時間の日付 YYYYMMDD */
function ymdJst(ms) {
  const d = new Date(ms + JST_OFFSET_MS)
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}`
}

/** アクセストークン(JWT)の username。署名は見ない(作り物)。読めなければ null */
function usernameOf(jwt) {
  const parts = jwt.split('.')
  if (parts.length !== 3) return null
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return typeof claims.username === 'string' && claims.username !== '' ? claims.username : null
  } catch {
    return null
  }
}

/** kintone のクエリの in (...) の中の文字列リテラルを取り出す(\ の escape を戻す) */
function listedValues(inner) {
  return [...inner.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1].replace(/\\(.)/g, '$1'))
}

class Reply extends Error {
  constructor(status, code, message, errors) {
    super(message)
    this.status = status
    this.body = { code, message, ...(errors ? { errors } : {}) }
  }
}

export async function startFakeGembase({ down = false, tokens = null, now = Date.now } = {}) {
  let isDown = down
  /** 全レコード(app = intake / request)。試験が直接読んでよい */
  const records = []
  const byKey = new Map()
  const idCounter = { intake: 0, request: 0 }
  const rowCounter = { n: 0 }
  const perDay = new Map()
  /** 呼び出しの記録 */
  const calls = []
  const lockedPuts = new Set()
  /** 次の書込(POST か PUT)で応答を返さず通信を切る。切る書込の種類 */
  let loseNext = null

  const find = (app, id) => records.find((r) => r.app === app && r.id === String(id)) ?? null
  const valueOf = (rec, code) => rec?.fields[code]?.value
  const out = (rec) => ({ ...clone(rec.fields), $id: { value: rec.id }, $revision: { value: rec.revision } })

  /** 明細の行に gembase の行 id を付ける(id のある行はそのまま) */
  function withRowIds(items) {
    if (!Array.isArray(items)) return items
    return items.map((row) => {
      const o = row !== null && typeof row === 'object' ? row : {}
      return { id: o.id !== undefined && o.id !== '' ? String(o.id) : String(++rowCounter.n), value: clone(o.value ?? {}) }
    })
  }

  /** 書く欄の形を見る。{ value } でない欄は INVALID_RECORD */
  function checkRecord(record) {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) throw new Reply(400, 'INVALID_RECORD', 'record がオブジェクトではありません')
    const bad = Object.entries(record).filter(([, v]) => v === null || typeof v !== 'object' || !('value' in v)).map(([k]) => ({ field: k, message: '{ value } の形で送ってください' }))
    if (bad.length > 0) throw new Reply(400, 'INVALID_RECORD', 'record の欄の形が違います', bad)
  }

  function writeFields(rec, record) {
    for (const [code, field] of Object.entries(record)) {
      rec.fields[code] = code === 'items' ? { value: withRowIds(field.value) } : { value: clone(field.value) }
    }
  }

  /** 認証。誰が呼んだか(記録用)と、トークンの権限を返す。通らなければ Reply を投げる */
  function authenticate(req) {
    const header = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    const bearer = /^Bearer (.+)$/.exec(header)
    if (bearer) {
      const name = usernameOf(bearer[1])
      if (name === null) throw new Reply(401, 'UNAUTHORIZED', '認証できません')
      return { who: `bearer:${name}`, name, apps: APPS, write: true }
    }
    const token = req.headers['x-cybozu-api-token']
    if (typeof token === 'string' && token !== '') {
      if (tokens === null) return { who: 'token:token', name: 'token', apps: APPS, write: true }
      const def = tokens[token]
      if (!def) throw new Reply(401, 'UNAUTHORIZED', '認証できません')
      return { who: `token:${def.label}`, name: def.label, apps: def.apps ?? APPS, write: def.write !== false }
    }
    throw new Reply(401, 'UNAUTHORIZED', '認証できません')
  }

  const need = (a, app, write) => {
    if (!a.apps.includes(app)) throw new Reply(403, 'FORBIDDEN', `このトークンは ${app} を使えません`)
    if (write && !a.write) throw new Reply(403, 'FORBIDDEN', 'このトークンは書込ができません')
  }

  function create(a, body, entry) {
    const app = body?.app
    if (!APPS.includes(app)) throw new Reply(400, 'INVALID_APP', 'app が intake / request ではありません')
    need(a, app, true)
    checkRecord(body.record)
    entry.app = app
    const clientKey = typeof body.clientKey === 'string' && body.clientKey !== '' ? body.clientKey : null
    const known = clientKey === null ? null : byKey.get(`${app}\n${clientKey}`)
    if (known) {
      entry.id = known.id
      entry.existing = true
      return { id: known.id, revision: known.revision, receiptNo: known.receiptNo, existing: true }
    }
    const rec = { app, id: String(++idCounter[app]), revision: '1', clientKey, createdBy: a.name, receiptNo: '', fields: {} }
    writeFields(rec, body.record)
    if (app === 'intake') {
      const day = ymdJst(now())
      const seq = (perDay.get(day) ?? 0) + 1
      perDay.set(day, seq)
      rec.receiptNo = `${day}-${pad(seq, 3)}`
      rec.fields.receipt_no = { value: rec.receiptNo }
      if (rec.fields.intake_state === undefined) rec.fields.intake_state = { value: '要確認' }
    }
    rec.fields.created_by = { value: a.name }
    records.push(rec)
    if (clientKey !== null) byKey.set(`${app}\n${clientKey}`, rec)
    entry.id = rec.id
    return { id: rec.id, revision: rec.revision, ...(rec.receiptNo ? { receiptNo: rec.receiptNo } : {}) }
  }

  function update(a, body, entry) {
    const app = body?.app
    if (!APPS.includes(app)) throw new Reply(400, 'INVALID_APP', 'app が intake / request ではありません')
    need(a, app, true)
    checkRecord(body.record)
    entry.app = app
    entry.id = String(body.id)
    entry.codes = Object.keys(body.record)
    entry.sentRevision = body.revision === undefined ? null : String(body.revision)
    const rec = find(app, body.id)
    if (!rec) throw new Reply(404, 'RECORD_NOT_FOUND', 'レコードがありません')
    if (lockedPuts.has(`${app}\n${rec.id}`)) {
      lockedPuts.delete(`${app}\n${rec.id}`)
      throw new Reply(403, 'RECORD_LOCKED', 'この受付はロックされていて、直せません')
    }
    if (body.revision !== undefined && String(body.revision) !== rec.revision) throw new Reply(409, 'CONFLICT', '版が違います(ほかの人が先に直しました)')
    writeFields(rec, body.record)
    rec.fields.updated_by = { value: a.name }
    rec.revision = String(Number(rec.revision) + 1)
    return { revision: rec.revision }
  }

  function list(a, url, entry) {
    const app = url.searchParams.get('app')
    if (!APPS.includes(app)) throw new Reply(400, 'INVALID_APP', 'app が intake / request ではありません')
    need(a, app, false)
    entry.app = app
    const query = url.searchParams.get('query') ?? ''
    entry.query = query
    const m = /^\s*(?:(\$id|intake_id)\s+in\s*\((.*)\))?\s*(?:limit\s+(\d+))?\s*(?:offset\s+(\d+))?\s*$/.exec(query)
    if (!m) throw new Reply(400, 'INVALID_QUERY', `この作り物の gembase が読めない検索です: ${query}`)
    const [, field, inner, limitText, offsetText] = m
    if (field === 'intake_id' && app !== 'request') throw new Reply(400, 'INVALID_QUERY', 'intake_id で引けるのは request だけです')
    const limit = limitText === undefined ? 100 : Number(limitText)
    const offset = offsetText === undefined ? 0 : Number(offsetText)
    if (limit < 1 || limit > 500) throw new Reply(400, 'INVALID_QUERY', 'limit は 1〜500 です')
    let found = records.filter((r) => r.app === app)
    if (field !== undefined) {
      const wanted = new Set(listedValues(inner))
      found = found.filter((r) => wanted.has(field === '$id' ? r.id : String(valueOf(r, 'intake_id') ?? '')))
    }
    entry.returned = Math.min(Math.max(found.length - offset, 0), limit)
    return { records: found.slice(offset, offset + limit).map(out), totalCount: null }
  }

  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake-gembase.invalid')
      const entry = { method: req.method, path: url.pathname, app: '', who: '', status: 0 }
      calls.push(entry)
      const reply = (status, body) => {
        entry.status = status
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
      }
      try {
        if (isDown) throw new Reply(503, 'UNAVAILABLE', 'gembase は今つながりません')
        const a = authenticate(req)
        entry.who = a.who
        let payload
        if (req.method === 'POST' || req.method === 'PUT') {
          try {
            payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            throw new Reply(400, 'INVALID_JSON', '本体が JSON ではありません')
          }
        }
        let result
        if (req.method === 'POST' && url.pathname === '/k/v1/record.json') result = create(a, payload, entry)
        else if (req.method === 'PUT' && url.pathname === '/k/v1/record.json') result = update(a, payload, entry)
        else if (req.method === 'GET' && url.pathname === '/k/v1/records.json') result = list(a, url, entry)
        else throw new Reply(404, 'NOT_FOUND', `この作り物の gembase に ${req.method} ${url.pathname} はありません`)
        if (loseNext !== null && req.method === loseNext) {
          // 書込は済んだが、応答は届かない(通信が切れた)
          loseNext = null
          entry.status = 0
          entry.dropped = true
          req.socket.destroy()
          return
        }
        reply(200, result)
      } catch (e) {
        if (e instanceof Reply) reply(e.status, e.body)
        else reply(500, { code: 'INTERNAL', message: e instanceof Error ? e.message : String(e) })
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    records,
    calls,
    /** true の間は、どの呼び出しにも 503 を返す */
    setDown(v) {
      isDown = Boolean(v)
    },
    get isDown() {
      return isDown
    },
    /** app・id でレコードを引く(無ければ null) */
    find,
    /** レコードの欄の値(無ければ undefined) */
    valueOf,
    intakes: () => records.filter((r) => r.app === 'intake'),
    requests: () => records.filter((r) => r.app === 'request'),
    /** 仕分け済みの依頼を足す(試験の前提づくり)。status は ステータス 欄の値(割当済・保留・完了 など) */
    addRequest(intakeId, status) {
      const rec = { app: 'request', id: String(++idCounter.request), revision: '1', clientKey: null, createdBy: 'sorter', receiptNo: '', fields: { intake_id: { value: String(intakeId) }, ステータス: { value: status } } }
      records.push(rec)
      return rec
    },
    /** 依頼のステータスを動かす(朝の画面の操作の代わり) */
    setRequestStatus(requestId, status) {
      const rec = find('request', requestId)
      if (!rec) throw new Error(`依頼 ${requestId} がありません`)
      rec.fields['ステータス'] = { value: status }
      rec.revision = String(Number(rec.revision) + 1)
    },
    /** ほかの人が gembase の画面で受付を直した(版が進む) */
    changeIntake(id, fields) {
      const rec = find('intake', id)
      if (!rec) throw new Error(`受付 ${id} がありません`)
      for (const [code, value] of Object.entries(fields)) rec.fields[code] = { value: clone(value) }
      rec.revision = String(Number(rec.revision) + 1)
    },
    /** gembase の側で受付が消えた(読み戻しで見つからず、ボードのカードが エラー になる) */
    removeIntake(id) {
      const i = records.findIndex((r) => r.app === 'intake' && r.id === String(id))
      if (i < 0) throw new Error(`受付 ${id} がありません`)
      records.splice(i, 1)
    },
    /** その受付への次の PUT 1 回を 403 RECORD_LOCKED にする */
    lockNextPut(id, app = 'intake') {
      lockedPuts.add(`${app}\n${String(id)}`)
    },
    /** 次の書込(既定は POST = 作成)1 回は、書き込んだうえで応答を返さず通信を切る */
    loseNextResponse(method = 'POST') {
      loseNext = method
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}
