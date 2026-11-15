/**
 * 試験用の作り物の Cognito。本物のネットワークには出ない。
 * - RSA 鍵を試験の中で作り、RS256 のアクセストークンに自分で署名する(base64url の header.payload + crypto.sign)
 * - fetch の差し替え(fetchImpl)で、InitiateAuth の窓口と JWKS の両方に答える
 * - 時計(clock)を動かすと、これから作るトークンの exp もその時刻から数える
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'

export const REGION = 'ap-northeast-1'
export const POOL_ID = 'ap-northeast-1_TESTPOOL'
export const CLIENT_ID = 'testclientid'
export const ISSUER = `https://cognito-idp.${REGION}.amazonaws.com/${POOL_ID}`
export const DEFAULT_ENDPOINT = `https://cognito-idp.${REGION}.amazonaws.com/`
export const DEFAULT_JWKS_URI = `${ISSUER}/.well-known/jwks.json`

interface KeyPair {
  publicKey: KeyObject
  privateKey: KeyObject
}
const makeKeys = (): KeyPair => generateKeyPairSync('rsa', { modulusLength: 2048 })
/** 鍵の生成は遅いので、試験ファイルの中で 1 回だけ作って使い回す */
const SIGNING = makeKeys()
/** JWKS に載せない別の鍵(署名の偽造の試験用) */
const FOREIGN = makeKeys()
const KID = 'test-kid-1'

export interface FakeUser {
  password: string
  groups?: string[]
  /** アクセストークンの username。省略すると登録名 */
  username?: string
}

export interface InitiateCall {
  url: string
  init: RequestInit
  headers: Headers
  /** 送られた本体(JSON) */
  body: { AuthFlow?: string; ClientId?: string; AuthParameters?: Record<string, string> }
}

const b64 = (v: unknown): string => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url')

export interface MintOptions {
  /** 署名に使う鍵。'foreign' は JWKS に載っていない鍵 */
  key?: 'signing' | 'foreign'
  header?: Record<string, unknown>
  /** true なら署名の部分を空にする(alg:none の試験) */
  unsigned?: boolean
}

export function mintToken(claims: Record<string, unknown>, options: MintOptions = {}): string {
  const header = { alg: 'RS256', typ: 'JWT', kid: KID, ...options.header }
  const signingInput = `${b64(header)}.${b64(claims)}`
  if (options.unsigned) return `${signingInput}.`
  const key = options.key === 'foreign' ? FOREIGN.privateKey : SIGNING.privateKey
  const hash = { RS256: 'sha256', RS384: 'sha384', RS512: 'sha512' }[String(header.alg)] ?? 'sha256'
  return `${signingInput}.${sign(hash, Buffer.from(signingInput), key).toString('base64url')}`
}

export interface FakeCognitoOptions {
  endpoint?: string
  jwksUri?: string
  clock?: { t: number }
  accessTtlSec?: number
}

const reply = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/x-amz-json-1.1' } })

export const cognitoError = (status: number, type: string, message: string): Response => reply(status, { __type: type, message })

export function createFakeCognito(options: FakeCognitoOptions = {}) {
  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT
  const jwksUri = options.jwksUri ?? DEFAULT_JWKS_URI
  const clock = options.clock ?? { t: Date.now() }
  const accessTtlSec = options.accessTtlSec ?? 3600
  const jwk = { ...SIGNING.publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }

  const jwksBody = (withAlg: boolean): string => JSON.stringify({ keys: [withAlg ? jwk : { ...jwk, alg: undefined }] })
  const users = new Map<string, FakeUser>()
  /** 発行済みの更新トークン → 登録名 */
  const refreshTokens = new Map<string, string>()
  const initiate: InitiateCall[] = []
  const jwksFetches: string[] = []
  let issued = 0

  const state = {
    users,
    refreshTokens,
    clock,
    /** 呼び出し(InitiateAuth)の記録 */
    initiate,
    jwksFetches,
    /** 窓口へ着いた POST を横取りして答える。undefined を返すと通常どおり答える */
    override: undefined as ((call: InitiateCall, n: number) => Response | undefined) | undefined,
    /** false なら JWKS の鍵に alg を載せない(トークンの header.alg の検査を、ライブラリ任せにしないことの試験用) */
    jwksWithAlg: true,
    /** JWKS への GET を横取りして答える(取得失敗の試験用) */
    jwksOverride: undefined as (() => Response) | undefined,
    /** 窓口の応答の前に待つ(同時の取り直しの試験用) */
    delayMs: 0,
    /** アクセストークンの標準の claims を作る(試験が一部だけ書き換えて使う) */
    claimsFor(user: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
      const u = users.get(user)
      const now = Math.floor(clock.t / 1000)
      return {
        sub: `sub-${user}`,
        iss: ISSUER,
        client_id: CLIENT_ID,
        token_use: 'access',
        scope: 'aws.cognito.signin.user.admin',
        auth_time: now,
        iat: now,
        exp: now + accessTtlSec,
        jti: `jti-${++issued}`,
        username: u?.username ?? user,
        ...(u?.groups ? { 'cognito:groups': u.groups } : {}),
        ...extra
      }
    },
    fetchImpl: (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url === jwksUri) {
        jwksFetches.push(url)
        if (state.jwksOverride) return state.jwksOverride()
        return new Response(jwksBody(state.jwksWithAlg), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url !== endpoint) throw new Error(`作り物の fetch: 想定外の宛先 ${url}`)
      const call: InitiateCall = {
        url,
        init: init ?? {},
        headers: new Headers(init?.headers),
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      }
      initiate.push(call)
      if (state.delayMs > 0) await new Promise((r) => setTimeout(r, state.delayMs))
      const forced = state.override?.(call, initiate.length - 1)
      if (forced) return forced

      const params = call.body.AuthParameters ?? {}
      if (call.body.AuthFlow === 'USER_PASSWORD_AUTH') {
        const name = params['USERNAME'] ?? ''
        const u = users.get(name)
        if (!u || u.password !== params['PASSWORD']) return cognitoError(400, 'NotAuthorizedException', 'Incorrect username or password.')
        const refresh = `refresh.${name}.${++issued}.SECRET`
        refreshTokens.set(refresh, name)
        return reply(200, {
          AuthenticationResult: {
            AccessToken: mintToken(state.claimsFor(name)),
            IdToken: 'id-token.SECRET.x',
            RefreshToken: refresh,
            ExpiresIn: accessTtlSec,
            TokenType: 'Bearer'
          }
        })
      }
      if (call.body.AuthFlow === 'REFRESH_TOKEN_AUTH') {
        const name = refreshTokens.get(params['REFRESH_TOKEN'] ?? '')
        if (name === undefined) return cognitoError(400, 'NotAuthorizedException', 'Invalid Refresh Token')
        // 更新では新しい更新トークンは返らない
        return reply(200, {
          AuthenticationResult: { AccessToken: mintToken(state.claimsFor(name)), IdToken: 'id-token.SECRET.y', ExpiresIn: accessTtlSec, TokenType: 'Bearer' }
        })
      }
      return cognitoError(400, 'InvalidParameterException', 'unsupported AuthFlow')
    }) as typeof fetch
  }
  return state
}

export type FakeCognito = ReturnType<typeof createFakeCognito>

/** Cognito が NEW_PASSWORD_REQUIRED を返す応答 */
export const newPasswordRequired = (): Response =>
  reply(200, { ChallengeName: 'NEW_PASSWORD_REQUIRED', Session: 'session.SECRET.z', ChallengeParameters: { USER_ID_FOR_SRP: 'someone' } })

/** 200 で AuthenticationResult を返す応答(トークンを自由に差し込む) */
export const authResult = (accessToken: string, refreshToken = 'refresh.manual.SECRET'): Response =>
  reply(200, { AuthenticationResult: { AccessToken: accessToken, RefreshToken: refreshToken, ExpiresIn: 3600, TokenType: 'Bearer' } })

export const rawReply = reply
