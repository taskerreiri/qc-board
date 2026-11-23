import { uploadFailureMessage, type AdminHealthView } from './cardView'

export interface RoomMeta {
  id: string
  name: string
  createdAt: string
}

export async function listRooms(): Promise<RoomMeta[]> {
  const r = await fetch('/api/rooms')
  if (!r.ok) throw new Error(`rooms: ${r.status}`)
  return r.json()
}

export async function createRoom(name: string): Promise<RoomMeta> {
  const r = await fetch('/api/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name })
  })
  if (!r.ok) throw new Error(`create: ${r.status}`)
  return r.json()
}

export function syncUri(roomId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${window.location.host}/api/connect/${encodeURIComponent(roomId)}`
}

// ---- 認証 ---------------------------------------------------------------
export type Role = 'admin' | 'member' | 'viewer'
export interface Me {
  name: string
  role: Role
}

/** サーバーが返した失敗。status は HTTP の状態、errors は 400 で返る入力の不足の文(あれば) */
export class ApiError extends Error {
  readonly status: number
  readonly errors: string[]
  /** 依頼フォームで、添付のファイルが失われていた物の id(400 で返る) */
  readonly missing: string[]
  constructor(status: number, message: string, errors: string[] = [], missing: string[] = []) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.errors = errors
    this.missing = missing
  }
}

async function json<T>(r: Response): Promise<T> {
  const body = await r.json().catch(() => ({}))
  if (!r.ok) {
    const b = body as { error?: unknown; errors?: unknown; missing?: unknown }
    const errors = Array.isArray(b.errors) ? b.errors.filter((e): e is string => typeof e === 'string') : []
    const missing = Array.isArray(b.missing) ? b.missing.filter((e): e is string => typeof e === 'string') : []
    throw new ApiError(r.status, typeof b.error === 'string' ? b.error : (errors[0] ?? `${r.status}`), errors, missing)
  }
  return body as T
}

/** ログイン画面へ(入り直したら今の頁へ戻る)。セッションが終わったとき・401 のときに使う */
export function loginPath(): string {
  return `/?next=${encodeURIComponent(window.location.pathname + window.location.search)}`
}

/** gembase と同じユーザー名・パスワードで入る */
export async function login(username: string, password: string): Promise<Me> {
  return json(
    await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password })
    })
  )
}

export async function logout(): Promise<void> {
  await fetch('/api/auth/logout', { method: 'POST' })
}

export async function me(): Promise<Me | null> {
  const r = await fetch('/api/auth/me')
  if (r.status === 401) return null
  return json(r)
}

// ---- 依頼フォーム・履歴 -------------------------------------------------
export interface RequestInput {
  project: string
  requester: string
  dept: string
  partNo: string
  inspMethod: string
  weldNo: string
  lot: string
  qty: string
  title: string
  dueDate: string
  priority: '通常' | '至急'
  note: string
  images: Array<{ id: string; name: string; w: number; h: number }>
  /** 提出ごとの印。応答が切れて再送されても、サーバーは同じカードを返す(newSubmissionId) */
  submissionId?: string
}

/** 依頼を出す。受付番号は gembase から付きしだいで、間に合わなければ no は空(カードの状態は fetchCardState で読む) */
export async function submitRequest(roomId: string, input: RequestInput): Promise<{ id: string; no: string; syncState: string }> {
  return json(
    await fetch(`/api/rooms/${encodeURIComponent(roomId)}/requests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input)
    })
  )
}

/** カード 1 枚の同期の状態(番号・同期の札・理由・表示の状態・受付の状態)。受付の中身は返らない */
export interface CardState {
  no: string
  syncState: string
  syncError: string
  status: string
  intakeState: string
}
export async function fetchCardState(roomId: string, shapeId: string): Promise<CardState> {
  return json(await fetch(`/api/rooms/${encodeURIComponent(roomId)}/cards/${encodeURIComponent(shapeId)}`))
}

/** 受付の操作(admin だけ)。差戻し・取消は理由が要る。結果のカードは同期で画面に届く */
export async function setIntakeState(roomId: string, shapeId: string, to: '確定' | '差戻し' | '取消', reason?: string): Promise<CardState> {
  return json(
    await fetch(`/api/rooms/${encodeURIComponent(roomId)}/cards/${encodeURIComponent(shapeId)}/intake-state`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reason === undefined ? { to } : { to, reason })
    })
  )
}

/** 「gembase へ送る」: ボードで作って止めていたカードを送る(member 以上)。足りない欄は 400 の errors で返る */
export async function sendCard(roomId: string, shapeId: string): Promise<CardState> {
  return json(await fetch(`/api/rooms/${encodeURIComponent(roomId)}/cards/${encodeURIComponent(shapeId)}/send`, { method: 'POST' }))
}

/** 管理者だけの死活監視の詳細(/api/health/detail)。管理者でない・読めなければ null(知らせを出さない) */
export async function fetchAdminHealth(): Promise<AdminHealthView | null> {
  try {
    const r = await fetch('/api/health/detail')
    if (!r.ok) return null
    const body = (await r.json()) as Partial<AdminHealthView>
    return body.roomStore && body.sync ? (body as AdminHealthView) : null
  } catch {
    return null
  }
}

/** 画面に渡す設定(秘密は入っていない)。recordUrl は gembase の画面の URL の型({id} を受付の $id に置き換える) */
export interface BoardConfig {
  recordUrl: string
}
export async function fetchBoardConfig(): Promise<BoardConfig> {
  return json(await fetch('/api/board-config'))
}

/** 1 ファイルのアップロードを待つ上限(ミリ秒)。止まった通信で、送信もファイル選びも長く止まらないようにする(③-A66 follow-up) */
export const UPLOAD_TIMEOUT_MS = 60_000

/** 呼び出し側が中止したアップロード(画面の「中止」) */
export class UploadAbortedError extends Error {
  constructor() {
    super('アップロードを中止しました')
    this.name = 'UploadAbortedError'
  }
}

/** 画像をアップロードして id を返す(依頼フォーム・キャンバス共通)。timeoutMs を超えたら失敗(ApiError)、signal が中止されたら UploadAbortedError */
export async function uploadImage(file: File, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ id: string; src: string }> {
  const timeoutMs = opts.timeoutMs ?? UPLOAD_TIMEOUT_MS
  if (opts.signal?.aborted) throw new UploadAbortedError()
  const ext = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')) : ''
  const id = `u_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}${ext}`.replace(/[^A-Za-z0-9_.-]/g, '_')
  const ctl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctl.abort()
  }, timeoutMs)
  const onAbort = () => ctl.abort()
  opts.signal?.addEventListener('abort', onAbort)
  try {
    const r = await fetch(`/api/uploads/${id}`, { method: 'PUT', body: file, signal: ctl.signal })
    if (!r.ok) {
      const body = (await r.json().catch(() => ({}))) as { error?: unknown }
      throw new ApiError(r.status, uploadFailureMessage(r.status, r.headers.get('retry-after'), typeof body.error === 'string' ? body.error : null))
    }
    return { id, src: `/api/uploads/${id}` }
  } catch (e) {
    if (e instanceof ApiError) throw e
    if (timedOut) throw new ApiError(0, `アップロードが ${Math.round(timeoutMs / 1000)} 秒以内に終わりませんでした(通信が止まっています)`)
    if (opts.signal?.aborted) throw new UploadAbortedError()
    throw e
  } finally {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

export interface HistoryEntry {
  ts: number
  user: string
  shapeId: string
  shapeType: string
  action: 'create' | 'update' | 'delete'
  fields: Record<string, unknown>
  no?: string
}

export async function fetchHistory(roomId: string, shapeId?: string): Promise<HistoryEntry[]> {
  const q = shapeId ? `?shapeId=${encodeURIComponent(shapeId)}` : ''
  return json(await fetch(`/api/rooms/${encodeURIComponent(roomId)}/history${q}`))
}

// ---- 版(スナップショット) ----------------------------------------------
export interface VersionInfo {
  id: string
  name: string
  by: string
  ts: number
  shapes: number
}
export async function listVersions(roomId: string): Promise<VersionInfo[]> {
  return json(await fetch(`/api/rooms/${encodeURIComponent(roomId)}/versions`))
}
export async function saveVersion(roomId: string, name: string): Promise<VersionInfo> {
  return json(
    await fetch(`/api/rooms/${encodeURIComponent(roomId)}/versions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name })
    })
  )
}
export async function restoreVersion(roomId: string, versionId: string): Promise<void> {
  await json(await fetch(`/api/rooms/${encodeURIComponent(roomId)}/versions/${encodeURIComponent(versionId)}/restore`, { method: 'POST' }))
}

// ---- 自作の雛形 -----------------------------------------------------------
export interface UserTemplateInfo {
  id: string
  name: string
  by: string
  ts: number
  shapes: unknown[]
}
export async function listTemplates(): Promise<UserTemplateInfo[]> {
  return json(await fetch('/api/templates'))
}
export async function saveTemplate(name: string, shapes: unknown[]): Promise<{ id: string }> {
  return json(await fetch('/api/templates', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, shapes }) }))
}
export async function deleteTemplate(id: string): Promise<void> {
  await json(await fetch(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }))
}
