/**
 * gembase(kintone 互換 REST)の呼び口。作成・更新・検索の 3 つだけで、再試行はしない(再送は呼び出し側のループの仕事)。
 * 失敗は GembaseError の kind で 4 つに分ける: conflict(409)/ rejected(権限・ロック・見つからない)/
 * invalid(400)/ unavailable(5xx・通信失敗・時間切れ・応答が読めない)。
 * トークンと bearer は、投げる物(文・errors・stack)のどこにも入れない。
 */
import type { GembaseRecord } from './mapping'

/** 認証の 2 つの形。token は API トークン(x-cybozu-api-token)、bearer は利用者のアクセストークン */
export type Credential = { bearer: string } | { token: string }

export type GembaseErrorKind = 'conflict' | 'rejected' | 'invalid' | 'unavailable'

export class GembaseError extends Error {
  readonly status: number
  readonly code: string
  readonly kind: GembaseErrorKind
  readonly errors: unknown[]

  constructor(kind: GembaseErrorKind, status: number, code: string, message: string, errors: unknown[] = []) {
    super(message)
    this.name = 'GembaseError'
    this.kind = kind
    this.status = status
    this.code = code
    this.errors = errors
  }
}

export interface GembaseClientOptions {
  /** gembase の API の根(GEMBASE_API_URL と同じ値。例 https://<ホスト>。/api は付けない。末尾の / は落とす) */
  apiBase: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface GembaseClient {
  /** 作成。同じ clientKey の再送は existing: true で既存の id・revision が返る */
  create(app: string, record: GembaseRecord, clientKey: string, cred: Credential): Promise<{ id: string; revision: string; existing: boolean; receiptNo?: string }>
  /** 更新(欄の一部)。revision が null なら楽観ロックを掛けない */
  update(app: string, id: string, record: GembaseRecord, revision: string | null, cred: Credential): Promise<{ revision: string }>
  /** 検索。query は kintone のクエリ文字列(limit・offset は入れない)。500 件ずつ全部読む */
  query(app: string, query: string, cred: Credential): Promise<GembaseRecord[]>
}

const PAGE_SIZE = 500
/** 200 頁(10 万件)まで。応答がおかしくて満杯が続くときに無限に読まないための上限 */
const MAX_PAGES = 200
const REDACTED = '[redacted]'

/** HTTP の状態から失敗の種類を決める */
function kindFor(status: number): GembaseErrorKind {
  if (status === 409) return 'conflict'
  if (status === 400 || status === 422) return 'invalid'
  if (status >= 500 || status < 400 || status === 408 || status === 429) return 'unavailable'
  return 'rejected' // 401・403(FIELD_LOCKED / RECORD_LOCKED / 権限なし)・404 ほか
}

function authFor(cred: Credential): { name: string; value: string; secret: string } {
  if ('bearer' in cred && typeof cred.bearer === 'string' && cred.bearer !== '') {
    return { name: 'Authorization', value: `Bearer ${cred.bearer}`, secret: cred.bearer }
  }
  if ('token' in cred && typeof cred.token === 'string' && cred.token !== '') {
    return { name: 'x-cybozu-api-token', value: cred.token, secret: cred.token }
  }
  throw new TypeError('gembase の認証情報(token か bearer)が空です')
}

const asObject = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

/** id・revision・receiptNo は文字列か数で来る。空・その他は読めない(undefined) */
function textOf(v: unknown): string | undefined {
  if (typeof v === 'string') return v === '' ? undefined : v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return undefined
}

function badResponse(status: number, what: string): GembaseError {
  return new GembaseError('unavailable', status, 'BAD_RESPONSE', `gembase の応答が想定の形ではありません(${what})`)
}

export function createGembaseClient(options: GembaseClientOptions): GembaseClient {
  const base = options.apiBase.replace(/\/+$/, '')
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 15000

  /** 1 回だけ送る。fetch と本体の読み出しの両方を timeoutMs で打ち切る。成功なら JSON を返し、失敗は GembaseError で投げる */
  async function request(method: 'GET' | 'POST' | 'PUT', path: string, cred: Credential, payload?: unknown): Promise<unknown> {
    const auth = authFor(cred)
    const scrub = (text: string): string => text.split(auth.secret).join(REDACTED)
    const headers: Record<string, string> = { Accept: 'application/json', [auth.name]: auth.value }
    // redirect: 'error' — 転送には従わない。従うと api-token の入ったヘッダーが別の宛先へ運ばれうる(転送は NETWORK_ERROR=unavailable になる)
    const init: RequestInit = { method, headers, redirect: 'error' }
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(payload)
    }

    const ac = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      ac.abort()
    }, timeoutMs)
    let status: number
    let ok: boolean
    let text: string
    try {
      const res = await fetchImpl(`${base}${path}`, { ...init, signal: ac.signal })
      status = res.status
      ok = res.ok
      text = await res.text()
    } catch (e) {
      if (timedOut) {
        throw new GembaseError('unavailable', 0, 'TIMEOUT', `gembase の応答が ${timeoutMs}ms 以内に返りませんでした`)
      }
      const cause = (e as { cause?: { code?: unknown } } | null)?.cause?.code
      const detail = typeof cause === 'string' ? cause : e instanceof Error ? e.message : String(e)
      throw new GembaseError('unavailable', 0, 'NETWORK_ERROR', scrub(`gembase に接続できません(${detail})`))
    } finally {
      clearTimeout(timer)
    }

    let parsed: unknown
    let isJson = false
    if (text !== '') {
      try {
        parsed = JSON.parse(text)
        isJson = true
      } catch {
        // JSON でない本体(ゲートウェイの HTML など)。中身は文に入れない
      }
    }
    if (ok) {
      if (!isJson) throw new GembaseError('unavailable', status, 'BAD_RESPONSE', `gembase の応答が JSON ではありません(HTTP ${status})`)
      return parsed
    }
    const body = isJson ? asObject(parsed) : null
    const code = typeof body?.['code'] === 'string' && body['code'] !== '' ? body['code'] : `HTTP_${status}`
    const message = typeof body?.['message'] === 'string' && body['message'].trim() !== '' ? body['message'] : `gembase が HTTP ${status} を返しました`
    const rawErrors = Array.isArray(body?.['errors']) ? (body['errors'] as unknown[]) : []
    const errors = rawErrors.length === 0 ? rawErrors : (JSON.parse(scrub(JSON.stringify(rawErrors))) as unknown[])
    throw new GembaseError(kindFor(status), status, scrub(code), scrub(message), errors)
  }

  return {
    async create(app, record, clientKey, cred) {
      const body = asObject(await request('POST', '/k/v1/record.json', cred, { app, record, clientKey }))
      const id = textOf(body?.['id'])
      const revision = textOf(body?.['revision'])
      if (id === undefined || revision === undefined) throw badResponse(200, 'id・revision がありません')
      const out: { id: string; revision: string; existing: boolean; receiptNo?: string } = { id, revision, existing: body?.['existing'] === true }
      const receiptNo = textOf(body?.['receiptNo'])
      if (receiptNo !== undefined) out.receiptNo = receiptNo
      return out
    },

    async update(app, id, record, revision, cred) {
      const payload: Record<string, unknown> = { app, id, record }
      if (revision !== null) payload['revision'] = revision
      const body = asObject(await request('PUT', '/k/v1/record.json', cred, payload))
      const next = textOf(body?.['revision'])
      if (next === undefined) throw badResponse(200, 'revision がありません')
      return { revision: next }
    },

    async query(app, query, cred) {
      const condition = query.trim()
      const all: GembaseRecord[] = []
      for (let pageNo = 0; pageNo < MAX_PAGES; pageNo++) {
        const q = `${condition} limit ${PAGE_SIZE} offset ${pageNo * PAGE_SIZE}`.trim()
        const body = asObject(await request('GET', `/k/v1/records.json?app=${encodeURIComponent(app)}&query=${encodeURIComponent(q)}`, cred))
        const records = body?.['records']
        if (!Array.isArray(records)) throw badResponse(200, 'records がありません')
        if (records.length > PAGE_SIZE) throw badResponse(200, `1 頁が ${PAGE_SIZE} 件を超えています`)
        for (const r of records) all.push(r as GembaseRecord)
        if (records.length < PAGE_SIZE) return all
      }
      throw new GembaseError('unavailable', 200, 'TOO_MANY_RECORDS', `gembase の検索結果が ${MAX_PAGES * PAGE_SIZE} 件を超えました`)
    }
  }
}
