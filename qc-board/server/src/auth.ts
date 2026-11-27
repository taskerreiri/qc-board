import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { atomicWrite } from './atomic-write'
import type { IncomingMessage } from 'node:http'
import type { NextFunction, Request, Response } from 'express'
import { JwtVerifier } from 'aws-jwt-verify'
import {
  FailedAssertionError,
  FetchError,
  JwtInvalidSignatureError,
  JwtParseError,
  JwtWithoutValidKidError,
  KidNotFoundInJwksError
} from 'aws-jwt-verify/error'
import { SimpleJwksCache } from 'aws-jwt-verify/jwk'
import type { JwtPayload } from 'aws-jwt-verify/jwt-model'

/**
 * 認証。gembase と同じ Cognito ユーザープールで入る(USER_PASSWORD_AUTH)。
 * - 受け取ったアクセストークンを JWKS で確かめ、`cognito:groups` から役割を決める
 * - セッションはサーバーのメモリ(sid → 利用者・アクセストークン・更新トークン)。トークンはディスクにも画面にも出さない
 * - Cookie(qc_session)は { sid, exp } を HMAC 署名しただけの物。トークンは入っていない。サーバーを落とすとセッションは消える
 * - gembase を呼ぶときは credentialFor(sid) で、その人のアクセストークンを(期限が近ければ取り直して)受け取る
 */
export type Role = 'admin' | 'member' | 'viewer'
export interface SessionUser {
  name: string
  role: Role
  sid: string
}

/**
 * gembase を呼ぶための、その人の資格(credentialFor の結果)。
 * { bearer } = 使える / null = セッションが無い(切れた・ログアウト・失効・グループ外れ) / { unavailable: true } = セッションは残っているが、今は取れない(取り直しが繋がらない・断られ方が一時的)
 */
export type GembaseCredential = { bearer: string } | { unavailable: true } | null

export type AuthFailure = 'invalid' | 'forbidden' | 'challenge' | 'unavailable'

/** ログインを断った理由。message は利用者にそのまま見せてよい固定の文(入力・Cognito の応答は入れない) */
export class AuthError extends Error {
  readonly kind: AuthFailure
  constructor(kind: AuthFailure, message: string) {
    super(message)
    this.name = 'AuthError'
    this.kind = kind
  }
}

export interface AuthInit {
  /** Cookie の署名鍵(16 文字以上) */
  secret: string
  cognito: {
    region: string
    userPoolId: string
    clientId: string
    /** Cognito の窓口。既定は https://cognito-idp.<region>.amazonaws.com/ */
    endpoint?: string
    /** JWKS の URL。既定は <issuer>/.well-known/jwks.json */
    jwksUri?: string
  }
  fetchImpl?: typeof fetch
  now?: () => number
  /** HTTPS の前段の後ろで動かすとき true。Cookie に Secure を付ける */
  secureCookie?: boolean
  /** Cognito・JWKS への 1 回の問い合わせを打ち切るまで(ミリ秒) */
  timeoutMs?: number
  /** 一時的な失敗の知らせの出し先(1 行の文。秘密は入れない)。既定は標準エラー */
  log?: (line: string) => void
}

const COOKIE = 'qc_session'
const COOKIE_RE = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`)
const SESSION_TTL_MS = 12 * 3600_000
/** アクセストークンの残りがこれを切ったら、使う前に取り直す */
const REFRESH_MARGIN_MS = 5 * 60_000
/** 取り直しが一時的に失敗したら、そのセッションではこの時間 Cognito に聞き直さない(要求のたびに応答を待たせない) */
const RETRY_BACKOFF_MS = 60_000
/** 役の見直しの巡回の間隔(startRoleSweep) */
export const ROLE_SWEEP_MS = 5 * 60_000
const DEFAULT_TIMEOUT_MS = 15_000
/** 一時的な失敗の知らせは、同じ種類なら 1 分に 1 行(窓口が落ちている間にログを埋めない) */
const LOG_INTERVAL_MS = 60_000
const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2 }
const ADMIN_GROUPS = ['inspection-admin', 'gembase-admin']
const MEMBER_GROUPS = ['requester']
/** 混雑・流量制限。入力の誤りではなく、あとでやり直せば通るもの */
const THROTTLED = new Set(['TooManyRequestsException', 'LimitExceededException', 'ThrottlingException'])
/** 本文が Cognito の形でなくても、あとでやり直せば通る HTTP の状態(ゲートウェイの 408・429) */
const TRANSIENT_STATUS = new Set([408, 429])
const isBusy = (reply: { status: number; type: string }): boolean => TRANSIENT_STATUS.has(reply.status) || THROTTLED.has(reply.type)

const MSG_EMPTY = 'ユーザー名とパスワードを入れてください'
const MSG_BAD_LOGIN = 'ユーザー名またはパスワードが違います'
const MSG_LOGIN_FAILED = 'ログインできませんでした。gembase の画面でアカウントの状態を確かめてください'
const MSG_FORBIDDEN = 'この図面ボードを使う権限がありません'
const MSG_NEW_PASSWORD = '初回のパスワード変更は gembase の画面で済ませてください'
const MSG_CHALLENGE = 'このアカウントは追加の認証が要るため、この画面ではログインできません'
const MSG_TOKEN = 'ログインを確認できませんでした(受け取ったトークンが想定と違います)'
const MSG_UNAVAILABLE = 'gembase のログイン窓口に接続できません。しばらくしてからやり直してください'
const MSG_BUSY = 'gembase のログイン窓口が混み合っています。しばらくしてからもう一度お試しください'

declare module 'express-serve-static-core' {
  interface Request {
    user?: SessionUser
  }
}

/** アクセストークンの検査で「このトークンは受け付けない」と決めたときの印(文は使わない) */
class TokenRejected extends Error {}

interface Session {
  user: SessionUser
  access: string
  refresh: string
  /** アクセストークンの exp(ミリ秒) */
  accessExp: number
  /** セッション自体の期限(ミリ秒) */
  exp: number
  /** 取り直しの最中ならその Promise。同時の呼び出しはこれを分け合う */
  refreshing?: Promise<RefreshOutcome> | undefined
  /** 直近の取り直しが一時的に失敗した時刻。取り直せたら消す */
  failedAt?: number | undefined
}

/** ok: 新しいトークンに替えた / revoked: Cognito が断った・別人・グループ外れ(セッションを消した)/ transient: 繋がらないだけ(セッションは残す) */
type RefreshOutcome = 'ok' | 'revoked' | 'transient'

interface CognitoReply {
  status: number
  body: Record<string, unknown> | null
  /** __type から名前だけを取り出した物。分類にだけ使い、文には入れない */
  type: string
}

const asObject = (v: unknown): Record<string, unknown> | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)
const nonEmptyString = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

/** `cognito:groups` から役割を決める。どれにも当たらなければ null(使わせない) */
function roleFromGroups(groups: unknown): Role | null {
  if (!Array.isArray(groups)) return null
  const names = groups.filter((g): g is string => typeof g === 'string')
  if (names.some((g) => ADMIN_GROUPS.includes(g))) return 'admin'
  if (names.some((g) => MEMBER_GROUPS.includes(g))) return 'member'
  return null
}

/** aws-jwt-verify が投げた物を、トークンの誤り(invalid)と取得側の不調(unavailable)に分ける */
function failureOf(e: unknown): AuthError {
  const tokenProblem =
    e instanceof TokenRejected ||
    e instanceof FailedAssertionError ||
    e instanceof JwtParseError ||
    e instanceof JwtInvalidSignatureError ||
    e instanceof JwtWithoutValidKidError ||
    e instanceof KidNotFoundInJwksError
  return tokenProblem ? new AuthError('invalid', MSG_TOKEN) : new AuthError('unavailable', MSG_UNAVAILABLE)
}

/** data/secret を読む。無ければ乱数で作る(0600) */
export async function loadOrCreateSecret(file: string): Promise<string> {
  if (existsSync(file)) return (await readFile(file, 'utf8')).trim()
  const secret = randomBytes(32).toString('hex')
  await mkdir(dirname(file), { recursive: true })
  await atomicWrite(file, secret, { mode: 0o600 })
  return secret
}

type HasHeaders = Pick<IncomingMessage, 'headers'>

export class Auth {
  private readonly sessions = new Map<string, Session>()
  private readonly verifier: ReturnType<typeof makeVerifier>
  private readonly endListeners = new Set<(sid: string) => void>()
  private readonly roleListeners = new Set<(sid: string, role: Role) => void>()
  /** 一時的な失敗の知らせを最後に出した時刻(種類ごと) */
  private readonly lastNotice = new Map<string, number>()
  /** 役の見直しの巡回が走っていればその Promise */
  private sweeping: Promise<void> | undefined

  private constructor(
    private readonly secret: string,
    private readonly cognito: { clientId: string; endpoint: string },
    private readonly fetchImpl: typeof fetch,
    private readonly now: () => number,
    private readonly secureCookie: boolean,
    private readonly timeoutMs: number,
    private readonly log: (line: string) => void,
    jwtOptions: { issuer: string; jwksUri: string; clientId: string }
  ) {
    this.verifier = makeVerifier(jwtOptions, (uri) => this.fetchJwks(uri))
  }

  static init(options: AuthInit): Auth {
    const { region, userPoolId, clientId } = options.cognito
    if (typeof options.secret !== 'string' || options.secret.length < 16) throw new Error('Cookie の署名鍵(secret)が短すぎます')
    if (!region || !userPoolId || !clientId) throw new Error('Cognito の設定(region・userPoolId・clientId)が足りません')
    const issuer = `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`
    return new Auth(
      options.secret,
      { clientId, endpoint: options.cognito.endpoint || `https://cognito-idp.${region}.amazonaws.com/` },
      options.fetchImpl ?? fetch,
      options.now ?? Date.now,
      options.secureCookie ?? false,
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.log ?? ((line) => console.error(line)),
      { issuer, jwksUri: options.cognito.jwksUri || `${issuer}/.well-known/jwks.json`, clientId }
    )
  }

  // ---- ログイン ---------------------------------------------------------
  async login(username: string, password: string): Promise<{ cookie: string; user: SessionUser }> {
    const name = typeof username === 'string' ? username.trim() : ''
    if (!name || typeof password !== 'string' || password === '') throw new AuthError('invalid', MSG_EMPTY)
    if (name.length > 128 || password.length > 256) throw new AuthError('invalid', MSG_BAD_LOGIN)

    const reply = await this.callCognito({
      AuthFlow: 'USER_PASSWORD_AUTH',
      ClientId: this.cognito.clientId,
      AuthParameters: { USERNAME: name, PASSWORD: password }
    })
    if (isBusy(reply)) {
      this.noteTransient('cognito', reply.status === 429 || reply.status === 408 ? `HTTP ${reply.status}` : '混雑')
      throw new AuthError('unavailable', MSG_BUSY)
    }
    if (reply.status >= 400 && reply.status < 500) {
      throw new AuthError('invalid', reply.type === 'NotAuthorizedException' || reply.type === 'UserNotFoundException' ? MSG_BAD_LOGIN : MSG_LOGIN_FAILED)
    }
    if (reply.status < 200 || reply.status >= 300) {
      this.noteTransient('cognito', `HTTP ${reply.status}`)
      throw new AuthError('unavailable', MSG_UNAVAILABLE)
    }
    const body = reply.body
    if (body && body['ChallengeName'] !== undefined) {
      throw new AuthError('challenge', body['ChallengeName'] === 'NEW_PASSWORD_REQUIRED' ? MSG_NEW_PASSWORD : MSG_CHALLENGE)
    }
    const result = asObject(body?.['AuthenticationResult'])
    const access = nonEmptyString(result?.['AccessToken'])
    const refresh = nonEmptyString(result?.['RefreshToken'])
    if (!access || !refresh) throw new AuthError('unavailable', MSG_UNAVAILABLE)

    const verified = await this.verifyAccess(access)
    if (verified.role === null) throw new AuthError('forbidden', MSG_FORBIDDEN)

    this.sweepExpired()
    const sid = randomBytes(24).toString('base64url')
    const exp = this.now() + SESSION_TTL_MS
    const user: SessionUser = { name: verified.name, role: verified.role, sid }
    this.sessions.set(sid, { user, access, refresh, accessExp: verified.expMs, exp })
    return { cookie: this.issueCookie(sid, exp), user: { ...user } }
  }

  logout(req: HasHeaders): void {
    const sid = this.sidFromCookie(req)
    if (sid) this.endSession(sid)
  }

  /** セッションが終わったとき(ログアウト・期限切れ・取り直しの拒否)に、その sid で呼ばれる。接続の切断などに使う */
  onSessionEnd(listener: (sid: string) => void): void {
    this.endListeners.add(listener)
  }

  /** 取り直しで役が変わったとき(グループが変わった)に、その sid と新しい役で呼ばれる。役が下がった人の WebSocket を閉じるのに使う */
  onRoleChange(listener: (sid: string, role: Role) => void): void {
    this.roleListeners.add(listener)
  }

  /** セッションを消し、聞き手に知らせる。もう無ければ何もしない。聞き手の失敗でセッションの削除を止めない */
  private endSession(sid: string): void {
    if (!this.sessions.delete(sid)) return
    for (const listener of this.endListeners) {
      try {
        listener(sid)
      } catch {
        /* 聞き手の失敗は、ほかの聞き手・セッションの削除には関わらせない */
      }
    }
  }

  /** 期限切れのセッションを捨てる(メモリを無制限に増やさないため・期限が切れた人の接続を切るため。ログインのたびと、定期に呼ぶ) */
  sweepExpired(): void {
    const now = this.now()
    for (const [sid, s] of [...this.sessions]) if (s.exp <= now) this.endSession(sid)
  }

  /** 試験・管理用: 生きているセッションの数 */
  activeSessions(): number {
    return this.sessions.size
  }

  // ---- gembase を呼ぶための資格 -------------------------------------------
  /**
   * その人のアクセストークン。残りが 5 分を切っていれば取り直す(同時の呼び出しは 1 回の取り直しを分け合う)。
   * セッションが無い・取り直しを Cognito に断られた(失効・グループ外れ)なら、セッションを消して null。
   * 繋がらないだけの失敗は { unavailable: true } を返し、セッションは残す。そのあと RETRY_BACKOFF_MS は聞き直さずに同じ答えを返し、
   * その先の呼び出しで取り直す。
   * 呼び手は null(セッションが無い)と unavailable(待てば取れる)を区別する。
   */
  async credentialFor(sid: string): Promise<GembaseCredential> {
    const s = this.sessions.get(sid)
    if (!s) return null
    if (s.exp <= this.now()) {
      this.endSession(sid)
      return null
    }
    if (!this.refreshDue(s)) return { bearer: s.access }
    if (!s.refreshing && s.failedAt !== undefined) {
      // 時計が戻ったとき(経過が負)は、待ち続けないように聞き直す
      const waited = this.now() - s.failedAt
      if (waited >= 0 && waited < RETRY_BACKOFF_MS) return { unavailable: true }
    }
    s.refreshing ??= this.refresh(s).finally(() => {
      s.refreshing = undefined
    })
    const outcome = await s.refreshing
    // 取り直しの最中にログアウトされたセッション(取り直しに成功していても)・失効したセッションは、無いものとして返す
    if (this.sessions.get(sid) !== s) return null
    if (outcome === 'ok') return { bearer: s.access }
    return outcome === 'transient' ? { unavailable: true } : null
  }

  // ---- 役の見直し(グループの変化・失効の反映) ---------------------------
  /**
   * その要求のセッションが取り直しの時期(アクセストークンの残りが 5 分未満)なら、その sid。require と WebSocket の upgrade は、
   * 役を見る前に credentialFor を待つ。Cookie の署名が合わない・セッションが無いときは null(Cognito への問い合わせの元にしない)
   */
  sidDueForRefresh(req: HasHeaders): string | null {
    const s = this.sessionFromRequest(req)
    return s && this.refreshDue(s) ? s.user.sid : null
  }

  /**
   * 生きている全部のセッションを credentialFor に通す(gembase を呼ぶ操作をしない人・WebSocket を開いたままの人の、役の変化・失効を拾う)。
   * 取り直すのは時期の来たセッションだけ。前の回が終わっていなければ重ねず、その回を返す。失敗は投げない
   */
  recheckAll(): Promise<void> {
    this.sweeping ??= Promise.allSettled([...this.sessions.keys()].map((sid) => this.credentialFor(sid))).then(() => {
      this.sweeping = undefined
    })
    return this.sweeping
  }

  /** recheckAll を一定の間隔で回し始める(この時計はプロセスを止めない)。返す関数で止める */
  startRoleSweep(intervalMs: number = ROLE_SWEEP_MS): () => void {
    const timer = setInterval(() => void this.recheckAll(), intervalMs)
    timer.unref()
    return () => clearInterval(timer)
  }

  private refreshDue(s: Session): boolean {
    return s.accessExp - this.now() < REFRESH_MARGIN_MS
  }

  private async refresh(s: Session): Promise<RefreshOutcome> {
    const outcome = await this.refreshOnce(s).catch((): RefreshOutcome => 'transient')
    s.failedAt = outcome === 'transient' ? this.now() : undefined
    if (outcome === 'revoked') this.endSession(s.user.sid)
    return outcome
  }

  private async refreshOnce(s: Session): Promise<RefreshOutcome> {
    let reply: CognitoReply
    try {
      reply = await this.callCognito({
        AuthFlow: 'REFRESH_TOKEN_AUTH',
        ClientId: this.cognito.clientId,
        AuthParameters: { REFRESH_TOKEN: s.refresh }
      })
    } catch {
      return 'transient'
    }
    if (reply.status >= 500 || isBusy(reply)) {
      this.noteTransient('cognito', isBusy(reply) && reply.status < 500 ? '混雑' : `HTTP ${reply.status}`)
      return 'transient'
    }
    if (reply.status >= 400) return 'revoked'
    if (reply.status < 200 || reply.status >= 300) return 'transient'
    const result = asObject(reply.body?.['AuthenticationResult'])
    const access = nonEmptyString(result?.['AccessToken'])
    if (!access) return 'transient'
    // 更新トークンを回転する設定では、応答に新しい物が入り、古い物はもう使えない。新しいアクセストークンの検査(JWKS の取得で一時的に失敗しうる)より先に受け取る
    const rotated = nonEmptyString(result?.['RefreshToken'])
    if (rotated) s.refresh = rotated

    let verified: { name: string; role: Role | null; expMs: number }
    try {
      verified = await this.verifyAccess(access)
    } catch (e) {
      return e instanceof AuthError && e.kind === 'unavailable' ? 'transient' : 'revoked'
    }
    // 別の人のトークン・グループが外れた人には、セッションを続けさせない
    if (verified.name !== s.user.name || verified.role === null) return 'revoked'
    s.access = access
    s.accessExp = verified.expMs
    const changed = s.user.role !== verified.role
    s.user = { ...s.user, role: verified.role }
    if (changed) {
      for (const listener of this.roleListeners) {
        try {
          listener(s.user.sid, verified.role)
        } catch {
          /* 聞き手の失敗で、取り直しの結果を変えない */
        }
      }
    }
    return 'ok'
  }

  // ---- Cognito への問い合わせ・トークンの検査 -----------------------------
  /** 1 回だけ送る。繋がらない・時間切れ・読めない応答は unavailable。入力・応答の中身は文にも例外にも入れない */
  private async callCognito(payload: Record<string, unknown>): Promise<CognitoReply> {
    let status: number
    let text: string
    try {
      const res = await this.fetchImpl(this.cognito.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-amz-json-1.1',
          'X-Amz-Target': 'AWSCognitoIdentityProviderService.InitiateAuth'
        },
        body: JSON.stringify(payload),
        // 転送には従わない(従うと、パスワードを入れた本体が別の宛先へ再送されうる)
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs)
      })
      status = res.status
      text = await res.text()
    } catch (e) {
      this.noteTransient('cognito', e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? '時間切れ' : '接続できない')
      throw new AuthError('unavailable', MSG_UNAVAILABLE)
    }
    let body: Record<string, unknown> | null = null
    try {
      body = asObject(JSON.parse(text))
    } catch {
      /* JSON でない本体(ゲートウェイの HTML など)は読まない */
    }
    const rawType = typeof body?.['__type'] === 'string' ? (body['__type'] as string) : ''
    const type = rawType.split('#').pop()!.split(':')[0]!.trim()
    if (status >= 200 && status < 300 && body === null) {
      this.noteTransient('cognito', '応答を読めない')
      throw new AuthError('unavailable', MSG_UNAVAILABLE)
    }
    return { status, body, type }
  }

  /** 一時的な失敗(あとでやり直せば通る物)を 1 行だけ知らせる。種類ごとに 1 分に 1 回。文には種類の名前だけを入れ、応答・入力は入れない */
  private noteTransient(topic: 'cognito' | 'jwks', detail: string): void {
    const now = this.now()
    const last = this.lastNotice.get(topic)
    if (last !== undefined && now - last < LOG_INTERVAL_MS) return
    this.lastNotice.set(topic, now)
    const what = topic === 'cognito' ? 'Cognito の窓口' : 'Cognito の JWKS'
    this.log(`[auth] ${what}が一時的に使えません(${detail})。ログインや gembase への送信は、戻れば自動で続きます`)
  }

  private async fetchJwks(uri: string): Promise<ArrayBuffer> {
    try {
      const res = await this.fetchImpl(uri, { redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs) })
      if (!res.ok) throw new Error('status')
      return await res.arrayBuffer()
    } catch {
      this.noteTransient('jwks', '取得できない')
      throw new FetchError(uri, 'JWKS を取得できません')
    }
  }

  /** 署名・発行者・期限・種類・クライアントを確かめ、名前と役割と期限を取り出す。失敗の文にトークンの中身は入れない */
  private async verifyAccess(token: string): Promise<{ name: string; role: Role | null; expMs: number }> {
    let payload: JwtPayload
    try {
      payload = await this.verifier.verify(token)
    } catch (e) {
      throw failureOf(e)
    }
    const exp = payload['exp']
    return {
      name: payload['username'] as string,
      role: roleFromGroups(payload['cognito:groups']),
      expMs: (exp as number) * 1000
    }
  }

  // ---- セッション Cookie ---------------------------------------------------
  private sign(payload: string): string {
    return createHmac('sha256', this.secret).update(payload).digest('base64url')
  }

  private issueCookie(sid: string, exp: number): string {
    const payload = Buffer.from(JSON.stringify({ sid, exp })).toString('base64url')
    const maxAge = SESSION_TTL_MS / 1000
    return `${COOKIE}=${payload}.${this.sign(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${this.secureCookie ? '; Secure' : ''}`
  }

  clearCookie(): string {
    return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${this.secureCookie ? '; Secure' : ''}`
  }

  /** Cookie の署名と期限を確かめて sid を取り出す。セッションが生きているかは見ない */
  private sidFromCookie(req: HasHeaders): string | null {
    const raw = req.headers.cookie
    if (typeof raw !== 'string') return null
    const m = raw.match(COOKIE_RE)
    if (!m) return null
    const parts = m[1]!.split('.')
    if (parts.length !== 2) return null
    const [payload, sig] = parts as [string, string]
    if (!payload || !sig) return null
    const expect = Buffer.from(this.sign(payload))
    const given = Buffer.from(sig)
    // 長さが違うと timingSafeEqual は例外を投げるので、先に長さで落とす(署名の長さは固定で秘密ではない)
    if (expect.length !== given.length || !timingSafeEqual(expect, given)) return null
    try {
      const data = asObject(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
      const sid = nonEmptyString(data?.['sid'])
      if (!sid || sid.length > 64) return null
      if (typeof data?.['exp'] !== 'number' || data['exp'] < this.now()) return null
      return sid
    } catch {
      return null
    }
  }

  private sessionFromRequest(req: HasHeaders): Session | null {
    const sid = this.sidFromCookie(req)
    if (!sid) return null
    const s = this.sessions.get(sid)
    if (!s) return null
    if (s.exp <= this.now()) {
      this.endSession(sid)
      return null
    }
    return s
  }

  userFromRequest(req: HasHeaders): SessionUser | null {
    const s = this.sessionFromRequest(req)
    return s ? { ...s.user } : null
  }

  /** express ミドルウェア: 指定ロール以上を要求。取り直しの時期なら、取り直してから(グループの変化・失効を反映してから)役を見る */
  require(minRole: Role = 'viewer') {
    return (req: Request, res: Response, next: NextFunction): void => {
      const judge = (): void => {
        const user = this.userFromRequest(req)
        if (!user) {
          res.status(401).json({ error: 'ログインが必要です' })
          return
        }
        if (ROLE_RANK[user.role] < ROLE_RANK[minRole]) {
          res.status(403).json({ error: 'この操作の権限がありません' })
          return
        }
        req.user = user
        next()
      }
      const due = this.sidDueForRefresh(req)
      if (due === null) judge()
      else void this.credentialFor(due).then(judge).catch(next)
    }
  }
}

function makeVerifier(opts: { issuer: string; jwksUri: string; clientId: string }, fetchJwks: (uri: string) => Promise<ArrayBuffer>) {
  return JwtVerifier.create(
    {
      issuer: opts.issuer,
      jwksUri: opts.jwksUri,
      // aud は無い(アクセストークンは client_id で見る)
      audience: null,
      customJwtCheck: ({ header, payload }) => {
        if (header.alg !== 'RS256') throw new TokenRejected()
        if (payload['token_use'] !== 'access') throw new TokenRejected()
        if (payload['client_id'] !== opts.clientId) throw new TokenRejected()
        if (typeof payload.exp !== 'number') throw new TokenRejected()
        const username = payload['username']
        if (typeof username !== 'string' || username === '' || username.length > 200) throw new TokenRejected()
      }
    },
    { jwksCache: new SimpleJwksCache({ fetcher: { fetch: (uri) => fetchJwks(uri) } }) }
  )
}

/**
 * 部屋(キャンバス)を開ける人。管理者(統括)だけ。依頼者(requester = member)は依頼フォームだけを使う(論点 B2)。
 * カードは Yjs で部屋の全員に配られ、gembase の行の絞りを通らないので、入口(一覧・カード・履歴・版・雛形・WebSocket)で断る。
 */
export function canOpenRooms(user: SessionUser): boolean {
  return user.role === 'admin'
}

export function canWrite(user: SessionUser): boolean {
  return ROLE_RANK[user.role] >= ROLE_RANK.member
}
