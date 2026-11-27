import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { inspect } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as encoding from 'lib0/encoding'
import { Auth, AuthError, ROLE_SWEEP_MS, canWrite, type SessionUser } from '../src/auth'
import { originGuard } from '../src/origin'
import { authRoutes } from '../src/routes/auth'
import { roomRoutes } from '../src/routes/rooms'
import { RoomManager, type Room } from '../src/rooms'
import { attachWebSocket } from '../src/ws'
import {
  CLIENT_ID,
  DEFAULT_ENDPOINT,
  DEFAULT_JWKS_URI,
  ISSUER,
  POOL_ID,
  REGION,
  authResult,
  cognitoError,
  createFakeCognito,
  mintToken,
  newPasswordRequired,
  rawReply
} from './cognito-fake'
import { call, close, listen, wsAttempt } from './http-helper'
import { LOGIN_LIMITS } from '../src/routes/auth'
import { AttemptLimiter, trustFrontProxy } from '../src/ratelimit'

const SECRET = 'test-secret-0123456789abcdef'
/** 漏れてはいけない値(パスワード)。文・ログ・応答のどこにも出ないことを確かめる */
const PW = 'Pw-SECRET-do-not-leak-1'

const MSG_BAD_LOGIN = 'ユーザー名またはパスワードが違います'
const MSG_FORBIDDEN = 'この図面ボードを使う権限がありません'
const MSG_NEW_PASSWORD = '初回のパスワード変更は gembase の画面で済ませてください'

function setup(opts: { secureCookie?: boolean; timeoutMs?: number; endpoint?: string; jwksUri?: string } = {}) {
  const clock = { t: Date.now() }
  const logs: string[] = []
  const cognito = createFakeCognito({ clock, ...(opts.endpoint ? { endpoint: opts.endpoint } : {}), ...(opts.jwksUri ? { jwksUri: opts.jwksUri } : {}) })
  cognito.users.set('alice', { password: PW, groups: ['inspection-admin'] })
  cognito.users.set('bob', { password: PW, groups: ['requester'] })
  // 2 人目の管理者(WebSocket の試験で「ほかの人」に使う。依頼者の bob は部屋に繋げない: 論点 B2)
  cognito.users.set('carol', { password: PW, groups: ['inspection-admin'] })
  const auth = Auth.init({
    secret: SECRET,
    cognito: {
      region: REGION,
      userPoolId: POOL_ID,
      clientId: CLIENT_ID,
      ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
      ...(opts.jwksUri ? { jwksUri: opts.jwksUri } : {})
    },
    fetchImpl: cognito.fetchImpl,
    now: () => clock.t,
    log: (line) => logs.push(line),
    ...(opts.secureCookie ? { secureCookie: true } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {})
  })
  return { auth, cognito, clock, logs }
}

type Setup = ReturnType<typeof setup>

const reqWith = (cookie: string | undefined): IncomingMessage => ({ headers: cookie === undefined ? {} : { cookie } }) as unknown as IncomingMessage
/** Set-Cookie の値から、リクエストの Cookie ヘッダーに載せる先頭の `名前=値` だけを取る */
const cookieOf = (setCookie: string): string => setCookie.split(';')[0]!
const MIN = 60_000

async function rejection(p: Promise<unknown>): Promise<AuthError> {
  try {
    await p
  } catch (e) {
    assert.ok(e instanceof AuthError, `AuthError ではない: ${String(e)}`)
    return e
  }
  assert.fail('断られるはずだった')
}

/** 失敗から取り出せる全部の文字列(message・stack・JSON・inspect)。ここに値が無いことを確かめる */
function dumpOf(e: unknown): string {
  const err = e as Error
  return [err.message, err.stack ?? '', safeJson(e), inspect(e, { depth: 6 }), String(e)].join('\n')
}
const safeJson = (v: unknown): string => {
  try {
    return JSON.stringify(v)
  } catch {
    return ''
  }
}

async function loginAs(s: Setup, name: string): Promise<{ cookie: string; user: SessionUser }> {
  const r = await s.auth.login(name, PW)
  return { cookie: cookieOf(r.cookie), user: r.user }
}

// ---- login: 通常の流れ・役割の写し -----------------------------------------
test('login: Cognito に USER_PASSWORD_AUTH で問い合わせ、inspection-admin は admin になる', async () => {
  const s = setup()
  const { cookie, user } = await s.auth.login('alice', PW)
  assert.equal(user.name, 'alice')
  assert.equal(user.role, 'admin')
  assert.equal(typeof user.sid, 'string')
  assert.ok(user.sid.length >= 16)

  assert.equal(s.cognito.initiate.length, 1)
  const c = s.cognito.initiate[0]!
  assert.equal(c.url, DEFAULT_ENDPOINT)
  assert.equal(c.init.method, 'POST')
  assert.equal(c.init.redirect, 'error', '転送に従うと、パスワードを入れた本体が別の宛先へ再送されうる')
  assert.equal(c.headers.get('content-type'), 'application/x-amz-json-1.1')
  assert.equal(c.headers.get('x-amz-target'), 'AWSCognitoIdentityProviderService.InitiateAuth')
  assert.deepEqual(c.body, { AuthFlow: 'USER_PASSWORD_AUTH', ClientId: CLIENT_ID, AuthParameters: { USERNAME: 'alice', PASSWORD: PW } })

  assert.deepEqual(s.cognito.jwksFetches, [DEFAULT_JWKS_URI])
  await s.auth.login('bob', PW)
  assert.equal(s.cognito.jwksFetches.length, 1, 'JWKS は鍵の入れ替わりが無い限り取り直さない')

  assert.match(cookieOf(cookie), /^qc_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  assert.deepEqual(s.auth.userFromRequest(reqWith(cookie)), user)
})

test('login: 窓口と JWKS の差し替え(QC_COGNITO_ENDPOINT・QC_COGNITO_JWKS_URI)がそのまま使われる', async () => {
  const s = setup({ endpoint: 'http://127.0.0.1:7001/', jwksUri: 'http://127.0.0.1:7001/jwks.json' })
  await s.auth.login('alice', PW)
  assert.equal(s.cognito.initiate[0]!.url, 'http://127.0.0.1:7001/')
  assert.deepEqual(s.cognito.jwksFetches, ['http://127.0.0.1:7001/jwks.json'])
})

test('login: gembase-admin も admin、requester は member、両方持てば admin', async () => {
  const s = setup()
  s.cognito.users.set('carol', { password: PW, groups: ['gembase-admin'] })
  s.cognito.users.set('dave', { password: PW, groups: ['requester', 'inspection-admin'] })
  s.cognito.users.set('erin', { password: PW, groups: ['other-group', 'requester'] })
  assert.equal((await s.auth.login('carol', PW)).user.role, 'admin')
  assert.equal((await s.auth.login('bob', PW)).user.role, 'member')
  assert.equal((await s.auth.login('dave', PW)).user.role, 'admin')
  assert.equal((await s.auth.login('erin', PW)).user.role, 'member')
})

test('login: SessionUser.name はアクセストークンの username(ログインに打った名前ではない)', async () => {
  const s = setup()
  s.cognito.users.set('login-alias', { password: PW, groups: ['requester'], username: 'canonical-name' })
  assert.equal((await s.auth.login('login-alias', PW)).user.name, 'canonical-name')
})

test('login: グループが無い・関係ないグループだけ・形が違うなら断り、セッションを作らない', async () => {
  const s = setup()
  s.cognito.users.set('nogroup', { password: PW })
  s.cognito.users.set('stranger', { password: PW, groups: ['someone-else', 'viewer', 'Requester', 'inspection-admin2'] })
  s.cognito.users.set('empty', { password: PW, groups: [] })
  for (const name of ['nogroup', 'stranger', 'empty']) {
    const e = await rejection(s.auth.login(name, PW))
    assert.equal(e.kind, 'forbidden', name)
    assert.equal(e.message, MSG_FORBIDDEN, name)
  }
  // cognito:groups が配列でない(文字列)ものも、グループ無しと同じ
  s.cognito.override = (c) => (c.body.AuthFlow === 'USER_PASSWORD_AUTH' ? authResult(mintToken(s.cognito.claimsFor('bob', { 'cognito:groups': 'inspection-admin' }))) : undefined)
  assert.equal((await rejection(s.auth.login('bob', PW))).kind, 'forbidden')
  assert.equal(s.auth.activeSessions(), 0)
})

// ---- login: トークンの検査 ------------------------------------------------
test('login: 受け取ったアクセストークンが想定と違えば全部断る(種類・クライアント・期限・署名・発行者・形)', async () => {
  const s = setup()
  const now = Math.floor(Date.now() / 1000)
  const base = (extra: Record<string, unknown>) => s.cognito.claimsFor('alice', extra)
  const cases: Array<[string, string]> = [
    ['token_use = id', mintToken(base({ token_use: 'id' }))],
    ['token_use が無い', mintToken(base({ token_use: undefined }))],
    ['別の client_id', mintToken(base({ client_id: 'another-client' }))],
    ['client_id が無い', mintToken(base({ client_id: undefined }))],
    ['期限切れ', mintToken(base({ iat: now - 7200, exp: now - 3600 }))],
    ['exp が無い', mintToken(base({ exp: undefined }))],
    ['別の発行者', mintToken(base({ iss: 'https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_OTHERPOOL' }))],
    ['JWKS に無い鍵での署名', mintToken(base({}), { key: 'foreign' })],
    ['署名なし(alg: none)', mintToken(base({}), { header: { alg: 'none' }, unsigned: true })],
    ['署名の欠け', mintToken(base({}), { unsigned: true })],
    ['alg が RS256 でない', mintToken(base({}), { header: { alg: 'HS256' } })],
    ['kid が JWKS に無い', mintToken(base({}), { header: { kid: 'unknown-kid' } })],
    ['username が無い', mintToken(base({ username: undefined }))],
    ['username が空', mintToken(base({ username: '' }))],
    ['username が文字列でない', mintToken(base({ username: 42 }))],
    ['JWT の形でない', 'not-a-jwt']
  ]
  for (const [label, token] of cases) {
    s.cognito.override = (c) => (c.body.AuthFlow === 'USER_PASSWORD_AUTH' ? authResult(token) : undefined)
    let e: AuthError
    try {
      e = await rejection(s.auth.login('alice', PW))
    } catch (err) {
      throw new Error(`${label}: 断られなかった(${String(err)})`)
    }
    assert.ok(e.kind === 'invalid' || e.kind === 'forbidden', `${label}: kind=${e.kind}`)
    // 断る文にトークンの中身を入れない
    for (const part of token.split('.')) {
      if (part.length > 8) assert.equal(dumpOf(e).includes(part), false, `${label}: トークンの一部が文に入った`)
    }
  }
  assert.equal(s.auth.activeSessions(), 0, '断ったログインでセッションができた')
})

test('login: JWKS の鍵に alg が書かれていなくても、RS256 以外で署名されたトークンは断る', async () => {
  const s = setup()
  s.cognito.jwksWithAlg = false
  // 対照: alg の無い鍵でも、RS256 のトークンは通る
  assert.equal((await s.auth.login('alice', PW)).user.role, 'admin')
  s.cognito.override = (c) =>
    c.body.AuthFlow === 'USER_PASSWORD_AUTH' ? authResult(mintToken(s.cognito.claimsFor('alice'), { header: { alg: 'RS384' } })) : undefined
  const e = await rejection(s.auth.login('alice', PW))
  assert.equal(e.kind, 'invalid')
})

test('login: AuthenticationResult にアクセストークンか更新トークンが無ければ断る', async () => {
  const s = setup()
  for (const body of [{}, { AuthenticationResult: {} }, { AuthenticationResult: { AccessToken: mintToken(s.cognito.claimsFor('alice')) } }, { AuthenticationResult: { RefreshToken: 'r' } }, []]) {
    s.cognito.override = () => rawReply(200, body)
    const e = await rejection(s.auth.login('alice', PW))
    assert.equal(e.kind, 'unavailable', safeJson(body))
  }
  assert.equal(s.auth.activeSessions(), 0)
})

// ---- login: Cognito の答え ------------------------------------------------
test('login: NEW_PASSWORD_REQUIRED は「初回のパスワード変更は gembase の画面で」で断る', async () => {
  const s = setup()
  s.cognito.override = () => newPasswordRequired()
  const e = await rejection(s.auth.login('alice', PW))
  assert.equal(e.kind, 'challenge')
  assert.equal(e.message, MSG_NEW_PASSWORD)
  assert.equal(s.auth.activeSessions(), 0)
})

test('login: 別のチャレンジ(MFA など)は、パスワード変更とは別の文で断る', async () => {
  const s = setup()
  s.cognito.override = () => rawReply(200, { ChallengeName: 'SMS_MFA', Session: 'x', ChallengeParameters: {} })
  const e = await rejection(s.auth.login('alice', PW))
  assert.equal(e.kind, 'challenge')
  assert.notEqual(e.message, MSG_NEW_PASSWORD)
  assert.ok(e.message.length > 0)
})

test('login: パスワード違い・ユーザー無しは同じ文(ユーザーの有無を教えない)', async () => {
  const s = setup()
  const wrongPw = await rejection(s.auth.login('alice', 'wrong'))
  const noUser = await rejection(s.auth.login('nobody', 'wrong'))
  assert.equal(wrongPw.kind, 'invalid')
  assert.equal(wrongPw.message, MSG_BAD_LOGIN)
  assert.equal(noUser.message, MSG_BAD_LOGIN)
  s.cognito.override = () => cognitoError(400, 'UserNotFoundException', 'User does not exist.')
  assert.equal((await rejection(s.auth.login('nobody', 'wrong'))).message, MSG_BAD_LOGIN)
})

test('login: 空の入力・長すぎる入力は Cognito に送らず断る', async () => {
  const s = setup()
  for (const [u, p] of [['', PW], ['alice', ''], ['  ', PW], ['a'.repeat(129), PW], ['alice', 'p'.repeat(257)]] as const) {
    const e = await rejection(s.auth.login(u, p))
    assert.equal(e.kind, 'invalid')
  }
  assert.equal(s.cognito.initiate.length, 0)
})

test('login: 窓口に届かない・5xx・混雑・読めない応答は unavailable で、その旨の文になる', async () => {
  const s = setup()
  const cases: Array<[string, () => Response]> = [
    ['503', () => rawReply(503, { message: 'down' })],
    ['500 の本文が HTML', () => new Response('<html>bad gateway</html>', { status: 502 })],
    ['TooManyRequests', () => cognitoError(400, 'TooManyRequestsException', 'Rate exceeded')],
    ['429(Cognito の形でない本文)', () => new Response('slow down', { status: 429 })],
    ['408', () => rawReply(408, {})],
    ['LimitExceeded', () => cognitoError(400, 'LimitExceededException', 'Limit')],
    ['200 だが JSON でない', () => new Response('ok but not json', { status: 200 })]
  ]
  for (const [label, make] of cases) {
    s.cognito.override = make
    const e = await rejection(s.auth.login('alice', PW))
    assert.equal(e.kind, 'unavailable', label)
    assert.ok(e.message.includes('gembase'), label)
  }
  s.cognito.override = () => {
    throw new TypeError('fetch failed')
  }
  assert.equal((await rejection(s.auth.login('alice', PW))).kind, 'unavailable')
})

test('login: 窓口が応えなければ timeoutMs で打ち切って unavailable', async () => {
  const hang = (async (_input: unknown, init?: RequestInit) =>
    new Promise<Response>((_ok, fail) => {
      init?.signal?.addEventListener('abort', () => fail(new DOMException('aborted', 'AbortError')))
    })) as typeof fetch
  const auth = Auth.init({ secret: SECRET, cognito: { region: REGION, userPoolId: POOL_ID, clientId: CLIENT_ID }, fetchImpl: hang, timeoutMs: 40, log: () => undefined })
  const t0 = Date.now()
  const e = await rejection(auth.login('alice', PW))
  assert.equal(e.kind, 'unavailable')
  assert.ok(Date.now() - t0 < 2000)
})

test('login: JWKS が取れない・読めないときは、トークンが偽物とは言わず unavailable', async () => {
  const s = setup()
  for (const make of [() => rawReply(500, {}), () => rawReply(200, { keys: 'not-an-array' }), () => new Response('<html>', { status: 200 })]) {
    s.cognito.jwksOverride = make
    const e = await rejection(s.auth.login('alice', PW))
    assert.equal(e.kind, 'unavailable', e.message)
  }
  s.cognito.jwksOverride = () => {
    throw new TypeError('fetch failed')
  }
  assert.equal((await rejection(s.auth.login('alice', PW))).kind, 'unavailable')
  assert.equal(s.auth.activeSessions(), 0)
})

// ---- 値が漏れない -------------------------------------------------------
test('パスワード・トークン・本文の中身は、失敗の文にも stack にも inspect にも入らない', async () => {
  const s = setup()
  const echo = `ECHO-${PW}`
  const goodToken = mintToken(s.cognito.claimsFor('alice'))
  const leaky: Array<[string, () => Response | never]> = [
    ['400 で入力を写す本文', () => cognitoError(400, 'NotAuthorizedException', `Incorrect password ${echo}`)],
    ['400 で __type に入力を写す', () => rawReply(400, { __type: `NotAuthorizedException ${echo}`, message: echo })],
    ['500 で入力を写す本文', () => rawReply(500, { message: echo })],
    ['200 で JSON でない本文に入力', () => new Response(`garbage ${echo} ${goodToken}`, { status: 200 })],
    ['200 でチャレンジに入力', () => rawReply(200, { ChallengeName: `NEW_PASSWORD_REQUIRED ${echo}`, Session: echo })],
    ['fetch が入力入りの例外', () => {
      throw Object.assign(new TypeError(`fetch failed ${echo}`), { cause: new Error(`inner ${echo} ${goodToken}`) })
    }],
    ['不正トークン(中身にパスワード)', () => authResult(mintToken(s.cognito.claimsFor('alice', { token_use: 'id', note: echo })))]
  ]
  for (const [label, make] of leaky) {
    s.cognito.override = make
    const e = await rejection(s.auth.login('alice', PW))
    const dump = dumpOf(e)
    assert.equal(dump.includes(PW), false, `${label}: パスワードが漏れた`)
    assert.equal(dump.includes('ECHO'), false, `${label}: 応答の本文が漏れた`)
    assert.equal(dump.includes(goodToken), false, `${label}: トークンが漏れた`)
    assert.equal(dump.includes('eyJ'), false, `${label}: JWT が漏れた`)
  }
})

test('ログイン・取り直し・失敗のどれも、パスワードとトークンをログに出さない', async () => {
  const s = setup()
  const logged: string[] = []
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug }
  for (const k of Object.keys(saved) as Array<keyof typeof saved>) console[k] = (...args: unknown[]) => void logged.push(args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 6 }))).join(' '))
  try {
    const { user } = await loginAs(s, 'alice')
    await s.auth.credentialFor(user.sid)
    s.clock.t += 56 * MIN
    await s.auth.credentialFor(user.sid)
    s.cognito.override = () => cognitoError(400, 'NotAuthorizedException', `Incorrect ${PW}`)
    await rejection(s.auth.login('alice', PW))
    s.clock.t += 56 * MIN
    await s.auth.credentialFor(user.sid)
    s.cognito.override = () => rawReply(503, { message: PW })
    await rejection(s.auth.login('alice', PW))
  } finally {
    Object.assign(console, saved)
  }
  const all = logged.join('\n')
  assert.equal(all.includes(PW), false)
  assert.equal(all.includes('eyJ'), false)
  assert.equal(all.includes('refresh.'), false)
  assert.equal(all.includes('SECRET'), false)
})

// ---- Cookie ---------------------------------------------------------------
test('Cookie: HttpOnly・SameSite=Lax・Path=/・Max-Age=43200。Secure は secureCookie のときだけ', async () => {
  const plain = await setup().auth.login('alice', PW)
  assert.match(plain.cookie, /; Path=\/(;|$)/)
  assert.match(plain.cookie, /; HttpOnly(;|$)/)
  assert.match(plain.cookie, /; SameSite=Lax(;|$)/)
  assert.match(plain.cookie, /; Max-Age=43200(;|$)/)
  assert.doesNotMatch(plain.cookie, /Secure/)
  const secure = await setup({ secureCookie: true }).auth.login('alice', PW)
  assert.match(secure.cookie, /; Secure(;|$)/)
  assert.match(secure.cookie, /; Max-Age=43200(;|$)/)
  const s = setup({ secureCookie: true })
  assert.match(s.auth.clearCookie(), /^qc_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0; Secure$/)
  assert.match(setup().auth.clearCookie(), /^qc_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/)
})

const hmac = (payload: string, secret = SECRET): string => createHmac('sha256', secret).update(payload).digest('base64url')
const payloadOf = (cookie: string): string => cookie.slice('qc_session='.length).split('.')[0]!
const sigOf = (cookie: string): string => cookie.slice('qc_session='.length).split('.')[1]!
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url')
const parse = (payload: string): { sid: string; exp: number } => JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))

test('Cookie: 署名の無い・壊れた・改ざんされた Cookie は null(例外も投げない)', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  const b = await loginAs(s, 'bob')
  const { sid: aliceSid, exp } = parse(payloadOf(a.cookie))
  assert.equal(aliceSid, a.user.sid)

  const flip = (str: string): string => str.slice(0, -1) + (str.endsWith('A') ? 'B' : 'A')
  const tampered: Array<[string, string | undefined]> = [
    ['Cookie 無し', undefined],
    ['別の名前の Cookie', 'other=abc'],
    ['値が空', 'qc_session='],
    ['区切りが無い', `qc_session=${payloadOf(a.cookie)}`],
    ['署名が空', `qc_session=${payloadOf(a.cookie)}.`],
    ['payload が空', `qc_session=.${sigOf(a.cookie)}`],
    ['署名の最後の 1 字を変える', `qc_session=${payloadOf(a.cookie)}.${flip(sigOf(a.cookie))}`],
    ['署名が短い', `qc_session=${payloadOf(a.cookie)}.${sigOf(a.cookie).slice(0, 10)}`],
    ['署名が長い', `qc_session=${payloadOf(a.cookie)}.${sigOf(a.cookie)}AAAA`],
    ['署名の後ろに余計な欄', `qc_session=${a.cookie.slice('qc_session='.length)}.junk`],
    ['bob の署名に alice の sid', `qc_session=${payloadOf(a.cookie)}.${sigOf(b.cookie)}`],
    ['alice の署名に bob の sid', `qc_session=${payloadOf(b.cookie)}.${sigOf(a.cookie)}`],
    ['exp を延ばす(署名はそのまま)', `qc_session=${b64({ sid: aliceSid, exp: exp + 1e9 })}.${sigOf(a.cookie)}`],
    ['payload が base64url でない', 'qc_session=!!!.???']
  ]
  for (const [label, header] of tampered) {
    assert.equal(s.auth.userFromRequest(reqWith(header)), null, label)
  }
  // 元の Cookie は影響を受けず通る
  assert.equal(s.auth.userFromRequest(reqWith(a.cookie))?.name, 'alice')
  assert.equal(s.auth.userFromRequest(reqWith(`other=1; ${b.cookie}; x=y`))?.name, 'bob')
})

test('Cookie: 正しく署名されていても、sid が無い・形が違う・期限切れ・別の鍵で署名なら null', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  const sid = a.user.sid
  const exp = Date.now() + 3600_000
  const signed = (obj: unknown, secret = SECRET): string => {
    const p = b64(obj)
    return `qc_session=${p}.${hmac(p, secret)}`
  }
  assert.deepEqual(s.auth.userFromRequest(reqWith(signed({ sid, exp }))), a.user, '対照: 正しい署名・生きている sid は通る')
  assert.equal(s.auth.userFromRequest(reqWith(signed({ sid: 'no-such-session-0123456789', exp }))), null, '存在しない sid')
  assert.equal(s.auth.userFromRequest(reqWith(signed({ sid, exp: s.clock.t - 1 }))), null, '期限切れの Cookie')
  assert.equal(s.auth.userFromRequest(reqWith(signed({ sid }))), null, 'exp が無い')
  assert.equal(s.auth.userFromRequest(reqWith(signed({ sid, exp: 'tomorrow' }))), null, 'exp が数でない')
  assert.equal(s.auth.userFromRequest(reqWith(signed({ exp }))), null, 'sid が無い')
  assert.equal(s.auth.userFromRequest(reqWith(signed({ sid: 7, exp }))), null, 'sid が文字列でない')
  assert.equal(s.auth.userFromRequest(reqWith(signed([sid, exp]))), null, 'オブジェクトでない')
  assert.equal(s.auth.userFromRequest(reqWith(signed('text'))), null, 'JSON が文字列')
  assert.equal(s.auth.userFromRequest(reqWith(signed({ sid, exp }, 'another-secret-0123456789abcdef'))), null, '別の鍵での署名')
  // 同じ鍵を持つ別のサーバー(再起動後など)は、セッションを持たないので通さない
  const restarted = setup().auth
  assert.equal(restarted.userFromRequest(reqWith(a.cookie)), null)
})

test('Cookie: 発行から 12 時間でセッションごと切れる', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  s.clock.t += 12 * 60 * MIN - 1
  assert.equal(s.auth.userFromRequest(reqWith(a.cookie))?.name, 'alice')
  s.clock.t += 2
  assert.equal(s.auth.userFromRequest(reqWith(a.cookie)), null)
  // Cookie 側の期限を延ばして署名し直しても(鍵を持つ側が作った物でも)、セッション自身の期限で断る
  const p = b64({ sid: a.user.sid, exp: s.clock.t + 1e9 })
  assert.equal(s.auth.userFromRequest(reqWith(`qc_session=${p}.${hmac(p)}`)), null)
  assert.equal(await s.auth.credentialFor(a.user.sid), null)
  assert.equal(s.auth.activeSessions(), 0, '切れたセッションがメモリに残った')
})

test('ログインのたびに期限切れのセッションを掃除する', async () => {
  const s = setup()
  await loginAs(s, 'alice')
  await loginAs(s, 'bob')
  assert.equal(s.auth.activeSessions(), 2)
  s.clock.t += 13 * 60 * MIN
  await loginAs(s, 'alice')
  assert.equal(s.auth.activeSessions(), 1)
})

// ---- logout ---------------------------------------------------------------
test('logout: そのセッションを消す。同じ Cookie はもう通らず、ほかの人のセッションは残る', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  const b = await loginAs(s, 'bob')
  const a2 = await loginAs(s, 'alice')
  assert.notEqual(a.user.sid, a2.user.sid)
  s.auth.logout(reqWith(a.cookie))
  assert.equal(s.auth.userFromRequest(reqWith(a.cookie)), null)
  assert.equal(await s.auth.credentialFor(a.user.sid), null)
  assert.equal(s.auth.userFromRequest(reqWith(b.cookie))?.name, 'bob')
  assert.equal(s.auth.userFromRequest(reqWith(a2.cookie))?.name, 'alice')
  assert.equal(s.auth.activeSessions(), 2)
})

test('logout: 署名の合わない Cookie では何も消せない(他人の sid を指しても)', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  const forged = `qc_session=${payloadOf(a.cookie)}.${hmac(payloadOf(a.cookie), 'another-secret-0123456789abcdef')}`
  s.auth.logout(reqWith(forged))
  s.auth.logout(reqWith(undefined))
  s.auth.logout(reqWith('qc_session=garbage'))
  assert.equal(s.auth.activeSessions(), 1)
  assert.equal(s.auth.userFromRequest(reqWith(a.cookie))?.name, 'alice')
})

// ---- credentialFor ---------------------------------------------------------
/** credentialFor の結果が bearer か null のとき(unavailable でないとき)だけ返す */
async function credential(s: Setup, sid: string): Promise<{ bearer: string } | null> {
  const c = await s.auth.credentialFor(sid)
  assert.ok(c === null || 'bearer' in c, 'unavailable が返った')
  return c
}

function bearerClaims(bearer: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(bearer.split('.')[1]!, 'base64url').toString('utf8'))
}

test('credentialFor: 残りが十分なら今のアクセストークンを返し、Cognito には聞かない', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  const first = await credential(s, a.user.sid)
  assert.ok(first && first.bearer.split('.').length === 3)
  assert.equal(bearerClaims(first.bearer)['username'], 'alice')
  s.clock.t += 54 * MIN // 残り 6 分
  assert.deepEqual(await s.auth.credentialFor(a.user.sid), first)
  assert.equal(s.cognito.initiate.length, 1, '要らない取り直しをした')
})

test('credentialFor: 期限の 4 分前に REFRESH_TOKEN_AUTH で取り直し、以後は新しいトークンを返す', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  const first = (await credential(s, a.user.sid))!
  const refreshToken = [...s.cognito.refreshTokens.keys()][0]!

  s.clock.t += 56 * MIN // 残り 4 分
  const second = await credential(s, a.user.sid)
  assert.ok(second)
  assert.notEqual(second.bearer, first.bearer)
  assert.equal(s.cognito.initiate.length, 2)
  const c = s.cognito.initiate[1]!
  assert.equal(c.url, DEFAULT_ENDPOINT)
  assert.equal(c.init.redirect, 'error')
  assert.equal(c.headers.get('x-amz-target'), 'AWSCognitoIdentityProviderService.InitiateAuth')
  assert.equal(c.headers.get('content-type'), 'application/x-amz-json-1.1')
  assert.deepEqual(c.body, { AuthFlow: 'REFRESH_TOKEN_AUTH', ClientId: CLIENT_ID, AuthParameters: { REFRESH_TOKEN: refreshToken } })
  // 新しいトークンは、新しい時刻から 1 時間もつ。すぐ呼んでも取り直さない
  assert.deepEqual(await s.auth.credentialFor(a.user.sid), second)
  assert.equal(s.cognito.initiate.length, 2)
  // 更新では更新トークンは返らないので、次の取り直しも同じ更新トークンで行う
  s.clock.t += 56 * MIN
  const third = await credential(s, a.user.sid)
  assert.ok(third && third.bearer !== second.bearer)
  assert.equal(s.cognito.initiate[2]!.body.AuthParameters?.['REFRESH_TOKEN'], refreshToken)
  // セッション(Cookie)はそのまま使える
  assert.equal(s.auth.userFromRequest(reqWith(a.cookie))?.name, 'alice')
})

test('credentialFor: 取り直しを断られたら null を返し、セッションを消す(Cookie も通らなくなる)', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  s.clock.t += 56 * MIN
  s.cognito.refreshTokens.clear() // 更新トークンが失効した
  assert.equal(await s.auth.credentialFor(a.user.sid), null)
  assert.equal(s.auth.userFromRequest(reqWith(a.cookie)), null)
  assert.equal(s.auth.activeSessions(), 0)
  assert.equal(await s.auth.credentialFor(a.user.sid), null)
})

test('credentialFor: Cognito に繋がらないだけなら { unavailable: true } を返す(null = セッションが無い、とは区別する)。セッションは残して次に取り直す', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  s.clock.t += 56 * MIN
  for (const make of [() => rawReply(503, {}), () => cognitoError(400, 'TooManyRequestsException', 'x'), () => new Response('nope', { status: 200 }), () => rawReply(200, { AuthenticationResult: {} })]) {
    s.cognito.override = make
    assert.deepEqual(await s.auth.credentialFor(a.user.sid), { unavailable: true })
    assert.equal(s.auth.userFromRequest(reqWith(a.cookie))?.name, 'alice', '一時の失敗でログアウトさせた')
    s.clock.t += 61_000 // 一時の失敗のあと 60 秒は聞き直さない(③-A09)
  }
  s.cognito.override = () => {
    throw new TypeError('fetch failed')
  }
  assert.deepEqual(await s.auth.credentialFor(a.user.sid), { unavailable: true })
  assert.equal(s.auth.activeSessions(), 1)
  s.clock.t += 61_000
  s.cognito.override = undefined
  const back = await credential(s, a.user.sid)
  assert.equal(s.cognito.initiate.length, 7, '失敗の種類ごとに 1 回ずつ聞き直している')
  assert.ok(back && bearerClaims(back.bearer)['username'] === 'alice')
})

test('credentialFor: 取り直し中の同時の呼び出しは 1 回の取り直しを分け合う', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  s.clock.t += 56 * MIN
  s.cognito.delayMs = 30
  const got = await Promise.all(Array.from({ length: 8 }, () => s.auth.credentialFor(a.user.sid)))
  assert.equal(s.cognito.initiate.filter((c) => c.body.AuthFlow === 'REFRESH_TOKEN_AUTH').length, 1, '取り直しが重なった')
  assert.ok(got[0])
  for (const g of got) assert.deepEqual(g, got[0])
  // 取り直し中に失敗したときも、全員が同じ結果(null)を受け取り、取り直しは 1 回
  s.clock.t += 56 * MIN
  s.cognito.refreshTokens.clear()
  const failed = await Promise.all(Array.from({ length: 8 }, () => s.auth.credentialFor(a.user.sid)))
  assert.deepEqual(failed, Array(8).fill(null))
  assert.equal(s.cognito.initiate.filter((c) => c.body.AuthFlow === 'REFRESH_TOKEN_AUTH').length, 2)
})

test('credentialFor: 取り直し中の一時の失敗も全員が { unavailable: true } を受け取り、取り直しは 1 回。その最中にログアウトされたら null', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  s.clock.t += 56 * MIN
  s.cognito.delayMs = 30
  s.cognito.override = (c) => (c.body.AuthFlow === 'REFRESH_TOKEN_AUTH' ? rawReply(503, {}) : undefined)
  const got = await Promise.all(Array.from({ length: 8 }, () => s.auth.credentialFor(a.user.sid)))
  assert.deepEqual(got, Array(8).fill({ unavailable: true }))
  assert.equal(s.cognito.initiate.filter((c) => c.body.AuthFlow === 'REFRESH_TOKEN_AUTH').length, 1)
  s.clock.t += 61_000 // 一時の失敗のあと 60 秒は聞き直さない(③-A09)
  const pending = s.auth.credentialFor(a.user.sid)
  s.auth.logout(reqWith(a.cookie))
  assert.equal(await pending, null)
  assert.equal(s.cognito.initiate.filter((c) => c.body.AuthFlow === 'REFRESH_TOKEN_AUTH').length, 2)
})

test('credentialFor: 取り直しの最中にログアウトされたら、セッションを生き返らせない', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  s.clock.t += 56 * MIN
  s.cognito.delayMs = 30
  const pending = s.auth.credentialFor(a.user.sid)
  s.auth.logout(reqWith(a.cookie))
  assert.equal(await pending, null)
  assert.equal(s.auth.activeSessions(), 0)
  assert.equal(s.auth.userFromRequest(reqWith(a.cookie)), null)
})

test('credentialFor: 取り直したトークンでグループが外れていたらセッションを消し、増えていれば役割を更新する', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  const b = await loginAs(s, 'bob')
  s.clock.t += 56 * MIN
  s.cognito.users.get('alice')!.groups = []
  s.cognito.users.get('bob')!.groups = ['requester', 'gembase-admin']
  assert.equal(await s.auth.credentialFor(a.user.sid), null)
  assert.equal(s.auth.userFromRequest(reqWith(a.cookie)), null, 'グループを外された人が使い続けられる')
  assert.ok(await s.auth.credentialFor(b.user.sid))
  assert.equal(s.auth.userFromRequest(reqWith(b.cookie))?.role, 'admin')
})

test('credentialFor: 取り直しで別の人・不正なトークンが返ってきたらセッションを消す', async () => {
  for (const make of [
    (s: Setup) => authResult(mintToken(s.cognito.claimsFor('bob'))),
    (s: Setup) => authResult(mintToken(s.cognito.claimsFor('alice', { token_use: 'id' }))),
    (s: Setup) => authResult(mintToken(s.cognito.claimsFor('alice', { client_id: 'another-client' }))),
    (s: Setup) => authResult(mintToken(s.cognito.claimsFor('alice'), { key: 'foreign' }))
  ]) {
    const s = setup()
    const a = await loginAs(s, 'alice')
    s.clock.t += 56 * MIN
    s.cognito.override = (c) => (c.body.AuthFlow === 'REFRESH_TOKEN_AUTH' ? make(s) : undefined)
    assert.equal(await s.auth.credentialFor(a.user.sid), null)
    assert.equal(s.auth.activeSessions(), 0)
  }
})

test('credentialFor: 知らない sid・空の sid は null', async () => {
  const s = setup()
  await loginAs(s, 'alice')
  assert.equal(await s.auth.credentialFor('nope'), null)
  assert.equal(await s.auth.credentialFor(''), null)
  assert.equal(s.cognito.initiate.length, 1)
})

// ---- require / canWrite ------------------------------------------------------
test('canWrite: viewer だけが書けない', () => {
  assert.equal(canWrite({ name: 'x', role: 'viewer', sid: 's' }), false)
  assert.equal(canWrite({ name: 'x', role: 'member', sid: 's' }), true)
  assert.equal(canWrite({ name: 'x', role: 'admin', sid: 's' }), true)
})

interface Fixture {
  server: Server
  port: number
  publicUrl: string
}

async function appFixture(auth: Auth, opts: { behindProxy?: boolean; peer?: string } = {}): Promise<Fixture> {
  const server = createServer()
  const port = await listen(server)
  const publicUrl = `http://127.0.0.1:${port}`
  const app = express()
  // 前段あり: index.ts と同じ配線(直前の相手が端末内・LAN のときだけ X-Forwarded-For を読み、IP も鍵にする)
  if (opts.behindProxy) app.set('trust proxy', trustFrontProxy)
  // 直前の相手(ソケットの相手の IP)の差し替え。試験は 127.0.0.1 からしか繋げないので、外からの直の要求はこれで作る
  const peer = opts.peer
  if (peer) {
    app.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true })
      next()
    })
  }
  app.use(originGuard(publicUrl, port))
  app.use(authRoutes(auth, { ipKey: opts.behindProxy === true }))
  app.get('/any', auth.require('viewer'), (req, res) => void res.json({ name: req.user?.name }))
  app.get('/member', auth.require('member'), (req, res) => void res.json({ name: req.user?.name }))
  app.get('/admin', auth.require('admin'), (req, res) => void res.json({ name: req.user?.name }))
  server.on('request', app)
  return { server, port, publicUrl }
}

const postJson = (f: Fixture, path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(f.port, { method: 'POST', path, body, headers: { origin: f.publicUrl, ...headers } })

test('require: Cookie が無ければ 401、役割が足りなければ 403、足りれば req.user が入る', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    const a = await loginAs(s, 'alice')
    const b = await loginAs(s, 'bob')
    assert.equal((await call(f.port, { path: '/any' })).status, 401)
    assert.deepEqual((await call(f.port, { path: '/any' })).json(), { error: 'ログインが必要です' })
    assert.equal((await call(f.port, { path: '/any', headers: { cookie: 'qc_session=garbage.sig' } })).status, 401)

    assert.equal((await call(f.port, { path: '/admin', headers: { cookie: b.cookie } })).status, 403)
    assert.deepEqual((await call(f.port, { path: '/admin', headers: { cookie: b.cookie } })).json(), { error: 'この操作の権限がありません' })
    for (const path of ['/any', '/member']) {
      const r = await call(f.port, { path, headers: { cookie: b.cookie } })
      assert.equal(r.status, 200, path)
      assert.deepEqual(r.json(), { name: 'bob' })
    }
    for (const path of ['/any', '/member', '/admin']) {
      assert.deepEqual((await call(f.port, { path, headers: { cookie: a.cookie } })).json(), { name: 'alice' }, path)
    }
  } finally {
    await close(f.server)
  }
})

// ---- ログインの口(routes/auth.ts)-----------------------------------------
test('POST /api/auth/login: 成功すると名前と役割だけを返し、Cookie が付く。トークン・sid は返さない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    const r = await postJson(f, '/api/auth/login', { username: 'alice', password: PW })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json(), { name: 'alice', role: 'admin' })
    for (const secret of [PW, 'eyJ', 'refresh.', 'id-token', 'sid']) assert.equal(r.text.includes(secret), false, `応答に ${secret} が入った`)
    const setCookie = r.headers['set-cookie']
    assert.equal(setCookie?.length, 1)
    const cookie = cookieOf(setCookie![0]!)
    assert.match(setCookie![0]!, /HttpOnly/)

    const me = await call(f.port, { path: '/api/auth/me', headers: { cookie } })
    assert.equal(me.status, 200)
    assert.deepEqual(me.json(), { name: 'alice', role: 'admin' })
    assert.equal(me.text.includes('sid'), false)

    const out = await postJson(f, '/api/auth/logout', {}, { cookie })
    assert.equal(out.status, 200)
    assert.match(out.headers['set-cookie']![0]!, /Max-Age=0/)
    assert.equal((await call(f.port, { path: '/api/auth/me', headers: { cookie } })).status, 401)
  } finally {
    await close(f.server)
  }
})

test('POST /api/auth/login: 失敗の種類ごとに 401・403・503 で、文にパスワードを入れない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    const bad = await postJson(f, '/api/auth/login', { username: 'alice', password: 'wrong' })
    assert.equal(bad.status, 401)
    assert.deepEqual(bad.json(), { error: MSG_BAD_LOGIN })

    s.cognito.users.set('nogroup', { password: PW })
    const forbidden = await postJson(f, '/api/auth/login', { username: 'nogroup', password: PW })
    assert.equal(forbidden.status, 403)
    assert.deepEqual(forbidden.json(), { error: MSG_FORBIDDEN })

    s.cognito.override = () => newPasswordRequired()
    const challenge = await postJson(f, '/api/auth/login', { username: 'alice', password: PW })
    assert.equal(challenge.status, 403)
    assert.deepEqual(challenge.json(), { error: MSG_NEW_PASSWORD })

    s.cognito.override = () => rawReply(503, { message: `echo ${PW}` })
    const down = await postJson(f, '/api/auth/login', { username: 'alice', password: PW })
    assert.equal(down.status, 503)
    for (const r of [bad, forbidden, challenge, down]) assert.equal(r.text.includes(PW), false)
    assert.equal(down.text.includes('echo'), false)

    for (const body of [{}, { username: 'alice' }, { password: PW }, { username: 5, password: PW }, []]) {
      const r = await postJson(f, '/api/auth/login', body)
      assert.equal(r.status, 401, safeJson(body))
    }
  } finally {
    await close(f.server)
  }
})

test('POST /api/auth/login: 壊れた・大きすぎる本体は固定の文で 400。打ちかけのパスワードは応答にも標準エラーにも出ない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  const errors: string[] = []
  const saved = console.error
  console.error = (...args: unknown[]) => void errors.push(args.map((a) => (a instanceof Error ? `${a.stack}` : String(a))).join(' '))
  try {
    // 引用符の無い値: 既定の処理だと「Unexpected token ... "<本体の一部>" is not valid JSON」が標準エラーに出る
    const broken = await call(f.port, { method: 'POST', path: '/api/auth/login', rawJson: `{"username":"alice","password":${PW}}`, headers: { origin: f.publicUrl } })
    assert.equal(broken.status, 400)
    assert.deepEqual(broken.json(), { error: 'リクエストの形が正しくありません' })
    const big = await call(f.port, { method: 'POST', path: '/api/auth/login', body: { username: 'alice', password: 'x'.repeat(10_000) }, headers: { origin: f.publicUrl } })
    assert.equal(big.status, 400)
    assert.equal(broken.text.includes(PW), false)
    assert.equal(errors.join('\n').includes(PW), false, '標準エラーに打ちかけのパスワードが出た')
    assert.equal(s.cognito.initiate.length, 0)
  } finally {
    console.error = saved
    await close(f.server)
  }
})

test('POST /api/auth/login: 失敗が続くと 429 で止め、止めている間は正しいパスワードも受けない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    for (let i = 0; i < 8; i++) {
      assert.equal((await postJson(f, '/api/auth/login', { username: 'alice', password: `wrong-${i}` })).status, 401, `${i} 回目`)
    }
    const callsBefore = s.cognito.initiate.length
    const locked = await postJson(f, '/api/auth/login', { username: 'alice', password: PW })
    assert.equal(locked.status, 429)
    assert.ok(Number(locked.headers['retry-after']) > 0)
    assert.equal(s.cognito.initiate.length, callsBefore, '止めている間に Cognito へ問い合わせた')
    assert.equal(locked.text.includes(PW), false)
  } finally {
    await close(f.server)
  }
})

test('POST /api/auth/login: 成功すれば数え直し、窓口の不調は失敗に数えない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    for (let i = 0; i < 7; i++) await postJson(f, '/api/auth/login', { username: 'bob', password: `wrong-${i}` })
    assert.equal((await postJson(f, '/api/auth/login', { username: 'bob', password: PW })).status, 200)
    for (let i = 0; i < 7; i++) assert.equal((await postJson(f, '/api/auth/login', { username: 'bob', password: `again-${i}` })).status, 401, `${i} 回目`)
    // 窓口が落ちている間の試行は数えない(利用者のせいではない)
    s.cognito.override = () => rawReply(503, {})
    for (let i = 0; i < 12; i++) assert.equal((await postJson(f, '/api/auth/login', { username: 'carol', password: PW })).status, 503, `${i} 回目`)
    s.cognito.override = undefined
    s.cognito.users.set('carol', { password: PW, groups: ['requester'] })
    assert.equal((await postJson(f, '/api/auth/login', { username: 'carol', password: PW })).status, 200)
  } finally {
    await close(f.server)
  }
})

test('Origin の無いログイン・ログアウトは 403 で、Cognito には問い合わせない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    const noOrigin = await call(f.port, { method: 'POST', path: '/api/auth/login', body: { username: 'alice', password: PW } })
    assert.equal(noOrigin.status, 403)
    const other = await call(f.port, { method: 'POST', path: '/api/auth/login', body: { username: 'alice', password: PW }, headers: { origin: 'http://evil.test' } })
    assert.equal(other.status, 403)
    const logout = await call(f.port, { method: 'POST', path: '/api/auth/logout', body: {} })
    assert.equal(logout.status, 403)
    assert.equal(s.cognito.initiate.length, 0)
  } finally {
    await close(f.server)
  }
})

test('/api/auth/mode・/api/auth/embed・/api/auth/token は無い(オープンモードも代理ログインも無い)', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    assert.equal((await call(f.port, { path: '/api/auth/mode' })).status, 404)
    assert.equal((await postJson(f, '/api/auth/embed', { key: 'k', name: 'x', role: 'admin' })).status, 404)
    assert.equal((await postJson(f, '/api/auth/token', { token: 't' })).status, 404)
    // Cookie が無ければ、どの口も入れない
    assert.equal((await call(f.port, { path: '/api/auth/me' })).status, 401)
  } finally {
    await close(f.server)
  }
})

// ---- 追加(計画 11 の Task 6): 更新トークンの回転・混雑・再ログイン・WebSocket の切断・ログ ----------------
test('credentialFor: 取り直しの応答に新しい更新トークンがあれば、以後の取り直しはそれで行う(回転する設定でも失効させない)', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  const first = [...s.cognito.refreshTokens.keys()][0]!
  const rotated = 'refresh.rotated.SECRET'
  s.clock.t += 56 * MIN
  s.cognito.override = (c) => {
    if (c.body.AuthFlow !== 'REFRESH_TOKEN_AUTH') return undefined
    s.cognito.refreshTokens.delete(first) // 回転: 古い更新トークンはここで使えなくなる
    s.cognito.refreshTokens.set(rotated, 'alice')
    return rawReply(200, { AuthenticationResult: { AccessToken: mintToken(s.cognito.claimsFor('alice')), RefreshToken: rotated, ExpiresIn: 3600, TokenType: 'Bearer' } })
  }
  assert.ok(await credential(s, a.user.sid))
  s.cognito.override = undefined
  s.clock.t += 56 * MIN
  const next = await credential(s, a.user.sid)
  assert.ok(next, '回転した更新トークンを使わず、古い物で取り直して断られた')
  assert.equal(s.cognito.initiate.at(-1)!.body.AuthParameters?.['REFRESH_TOKEN'], rotated)
  assert.equal(s.auth.activeSessions(), 1)
})

test('login: HTTP 408・429(本文が Cognito の形でなくても)は混雑として unavailable。入力の誤りとは言わない', async () => {
  const s = setup()
  for (const [label, make] of [
    ['429 の本文が HTML', () => new Response('<html>slow down</html>', { status: 429 })],
    ['429 の JSON', () => rawReply(429, { message: 'Too Many Requests' })],
    ['408', () => rawReply(408, {})]
  ] as Array<[string, () => Response]>) {
    s.cognito.override = make
    const e = await rejection(s.auth.login('alice', PW))
    assert.equal(e.kind, 'unavailable', label)
    assert.ok(e.message.includes('もう一度'), `${label}: ${e.message}`)
    assert.equal(e.message.includes(MSG_BAD_LOGIN), false, label)
  }
  assert.equal(s.auth.activeSessions(), 0)
})

test('credentialFor: 取り直しが HTTP 408・429 なら { unavailable: true }。失効とは見なさず、セッションを残す', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  s.clock.t += 56 * MIN
  for (const make of [() => new Response('<html>slow down</html>', { status: 429 }), () => rawReply(429, { message: 'x' }), () => rawReply(408, {})]) {
    s.cognito.override = make
    assert.deepEqual(await s.auth.credentialFor(a.user.sid), { unavailable: true })
    assert.equal(s.auth.userFromRequest(reqWith(a.cookie))?.name, 'alice')
    s.clock.t += 61_000 // 一時の失敗のあと 60 秒は聞き直さない(③-A09)
  }
  s.cognito.override = undefined
  assert.ok(await credential(s, a.user.sid))
})

test('POST /api/auth/login: 混雑(429)は 503 で、失敗回数に数えない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    s.cognito.override = () => rawReply(429, {})
    for (let i = 0; i < 12; i++) {
      const r = await postJson(f, '/api/auth/login', { username: 'alice', password: PW })
      assert.equal(r.status, 503, `${i} 回目`)
    }
    s.cognito.override = undefined
    assert.equal((await postJson(f, '/api/auth/login', { username: 'alice', password: PW })).status, 200)
  } finally {
    await close(f.server)
  }
})

test('POST /api/auth/login: 有効な Cookie を持ったままログインし直すと、古いセッションは消える', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    const first = await postJson(f, '/api/auth/login', { username: 'alice', password: PW })
    const oldCookie = cookieOf(first.headers['set-cookie']![0]!)
    const second = await postJson(f, '/api/auth/login', { username: 'bob', password: PW }, { cookie: oldCookie })
    assert.equal(second.status, 200)
    const newCookie = cookieOf(second.headers['set-cookie']![0]!)
    assert.equal((await call(f.port, { path: '/api/auth/me', headers: { cookie: oldCookie } })).status, 401, '古いセッションが生きている')
    assert.deepEqual((await call(f.port, { path: '/api/auth/me', headers: { cookie: newCookie } })).json(), { name: 'bob', role: 'member' })
    assert.equal(s.auth.activeSessions(), 1)
  } finally {
    await close(f.server)
  }
})

test('POST /api/auth/login: 失敗したログイン(打ち間違い・権限なし・窓口の不調・想定外)では、Cookie を持った今のセッションを終わらせない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    s.cognito.users.set('nogroup', { password: PW })
    const first = await postJson(f, '/api/auth/login', { username: 'alice', password: PW })
    const cookie = cookieOf(first.headers['set-cookie']![0]!)
    const alive = async (): Promise<boolean> => (await call(f.port, { path: '/api/auth/me', headers: { cookie } })).status === 200
    assert.ok(await alive())

    const wrong = await postJson(f, '/api/auth/login', { username: 'alice', password: 'wrong-password' }, { cookie })
    assert.equal(wrong.status, 401)
    assert.ok(await alive(), '打ち間違いで今のセッションが終わった')

    const denied = await postJson(f, '/api/auth/login', { username: 'nogroup', password: PW }, { cookie })
    assert.equal(denied.status, 403)
    assert.ok(await alive(), '権限なしのログインで今のセッションが終わった')

    const empty = await postJson(f, '/api/auth/login', { username: '', password: '' }, { cookie })
    assert.equal(empty.status, 401)
    assert.ok(await alive(), '空の入力で今のセッションが終わった')

    s.cognito.override = () => rawReply(503, {})
    const down = await postJson(f, '/api/auth/login', { username: 'bob', password: PW }, { cookie })
    assert.equal(down.status, 503)
    assert.ok(await alive(), '窓口の不調で今のセッションが終わった')
    s.cognito.override = undefined

    // 失敗したログインは新しい Cookie も出さない
    assert.equal(wrong.headers['set-cookie'], undefined)
    assert.equal(down.headers['set-cookie'], undefined)
    assert.equal(s.auth.activeSessions(), 1)
  } finally {
    await close(f.server)
  }
})

test('POST /api/auth/login: 成功したあとに古いセッションを終わらせる(終わった接続の通知は 1 回、新しいセッションは残る)', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    const ended: string[] = []
    s.auth.onSessionEnd((sid) => ended.push(sid))
    const first = await postJson(f, '/api/auth/login', { username: 'alice', password: PW })
    const oldCookie = cookieOf(first.headers['set-cookie']![0]!)
    const oldSid = s.auth.userFromRequest(reqWith(oldCookie))!.sid
    const second = await postJson(f, '/api/auth/login', { username: 'alice', password: PW }, { cookie: oldCookie })
    assert.equal(second.status, 200)
    assert.deepEqual(ended, [oldSid])
    assert.equal((await call(f.port, { path: '/api/auth/me', headers: { cookie: cookieOf(second.headers['set-cookie']![0]!) } })).status, 200)
  } finally {
    await close(f.server)
  }
})

test('credentialFor: 回転した更新トークンは、新しいアクセストークンの検査より先に受け取る(JWKS が一時的に取れなくても失わない)', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  const first = [...s.cognito.refreshTokens.keys()][0]!
  const rotated = 'refresh.rotated-before-verify.SECRET'
  s.clock.t += 56 * MIN
  s.cognito.override = (c) => {
    if (c.body.AuthFlow !== 'REFRESH_TOKEN_AUTH') return undefined
    s.cognito.refreshTokens.delete(first) // 回転: 古い更新トークンはここで使えなくなる
    s.cognito.refreshTokens.set(rotated, 'alice')
    // 鍵の入れ替わり(JWKS に無い kid)で JWKS を取り直しに行き、その取得が失敗する
    return rawReply(200, {
      AuthenticationResult: { AccessToken: mintToken(s.cognito.claimsFor('alice'), { header: { kid: 'rotated-kid' } }), RefreshToken: rotated, ExpiresIn: 3600, TokenType: 'Bearer' }
    })
  }
  s.cognito.jwksOverride = () => rawReply(500, {})
  assert.deepEqual(await s.auth.credentialFor(a.user.sid), { unavailable: true })
  assert.equal(s.auth.userFromRequest(reqWith(a.cookie))?.name, 'alice', '一時の失敗でセッションが消えた')

  // JWKS が戻れば、回転した更新トークンで取り直せる(古い物で取り直して断られない)。聞き直すのは 60 秒のあと(③-A09)
  s.clock.t += 61_000
  s.cognito.override = undefined
  s.cognito.jwksOverride = undefined
  const next = await credential(s, a.user.sid)
  assert.ok(next, '回転した更新トークンを失い、取り直しを断られた')
  assert.equal(s.cognito.initiate.at(-1)!.body.AuthParameters?.['REFRESH_TOKEN'], rotated)
  assert.equal(s.auth.activeSessions(), 1)
})

test('onSessionEnd: ログアウト・期限切れ(掃除・使われたとき)・取り直しの拒否のどれでも、そのセッションの sid で 1 回だけ呼ばれる', async () => {
  const s = setup()
  const ended: string[] = []
  s.auth.onSessionEnd((sid) => ended.push(sid))
  const a = await loginAs(s, 'alice')
  const b = await loginAs(s, 'bob')
  const c = await loginAs(s, 'alice')
  const d = await loginAs(s, 'bob')

  s.auth.logout(reqWith(a.cookie))
  s.auth.logout(reqWith(a.cookie)) // 2 回目は消す物が無い
  assert.deepEqual(ended, [a.user.sid])

  s.clock.t += 56 * MIN
  s.cognito.refreshTokens.clear()
  assert.equal(await s.auth.credentialFor(b.user.sid), null) // 取り直しを断られた
  assert.deepEqual(ended, [a.user.sid, b.user.sid])

  s.clock.t += 13 * 60 * MIN
  s.auth.sweepExpired() // 切れた物をまとめて掃除(c・d)
  assert.deepEqual([...ended.slice(2)].sort(), [c.user.sid, d.user.sid].sort())
  assert.equal(s.auth.activeSessions(), 0)
  s.auth.sweepExpired()
  assert.equal(ended.length, 4)

  const g = await loginAs(s, 'alice')
  s.clock.t += 13 * 60 * MIN
  assert.equal(await s.auth.credentialFor(g.user.sid), null) // 掃除より先に使われて、切れていたと分かった
  assert.deepEqual(ended.slice(4), [g.user.sid])
})

test('onSessionEnd: 聞き手が例外を投げても、セッションは消え、ほかの聞き手にも届く', async () => {
  const s = setup()
  const seen: string[] = []
  s.auth.onSessionEnd(() => {
    throw new Error('聞き手の失敗')
  })
  s.auth.onSessionEnd((sid) => seen.push(sid))
  const a = await loginAs(s, 'alice')
  s.auth.logout(reqWith(a.cookie))
  assert.equal(s.auth.activeSessions(), 0)
  assert.deepEqual(seen, [a.user.sid])
})

test('ログ: 一時的な Cognito の失敗は、秘密を含まない 1 行だけ(同じ種類は 1 分に 1 回)', async () => {
  const s = setup()
  s.cognito.override = () => rawReply(503, { message: `echo ${PW}` })
  await rejection(s.auth.login('alice', PW))
  assert.equal(s.logs.length, 1)
  assert.match(s.logs[0]!, /^\[auth\] .*Cognito/)
  await rejection(s.auth.login('alice', PW))
  await rejection(s.auth.login('bob', PW))
  assert.equal(s.logs.length, 1, '同じ失敗を続けて出した')
  s.clock.t += 61_000
  await rejection(s.auth.login('alice', PW))
  assert.equal(s.logs.length, 2)

  // 混雑・通信失敗・時間切れも同じ(1 分たてば 1 行)
  s.clock.t += 61_000
  s.cognito.override = () => rawReply(429, {})
  await rejection(s.auth.login('alice', PW))
  assert.equal(s.logs.length, 3)
  s.clock.t += 61_000
  s.cognito.override = () => {
    throw Object.assign(new TypeError(`fetch failed ${PW}`), { cause: new Error(`inner ${PW}`) })
  }
  await rejection(s.auth.login('alice', PW))
  assert.equal(s.logs.length, 4)

  // 取り直しの失敗も
  s.cognito.override = undefined
  const a = await loginAs(s, 'alice')
  s.clock.t += 61_000
  s.clock.t += 56 * MIN
  s.cognito.override = () => rawReply(503, {})
  assert.deepEqual(await s.auth.credentialFor(a.user.sid), { unavailable: true })
  assert.equal(s.logs.length, 5)

  const all = s.logs.join('\n')
  for (const secret of [PW, 'eyJ', 'refresh.', 'SECRET', 'echo']) assert.equal(all.includes(secret), false, `ログに ${secret} が出た`)
})

test('ログ: 利用者の誤り(パスワード違い・権限なし・不正なトークン)は、一時的な失敗ではないのでログに出さない', async () => {
  const s = setup()
  await rejection(s.auth.login('alice', 'wrong'))
  s.cognito.users.set('nogroup', { password: PW })
  await rejection(s.auth.login('nogroup', PW))
  assert.deepEqual(s.logs, [])
})

test('ログ: JWKS が取れない失敗も 1 行(Cognito の窓口とは別の種類)', async () => {
  const s = setup()
  s.cognito.jwksOverride = () => rawReply(500, {})
  await rejection(s.auth.login('alice', PW))
  assert.equal(s.logs.length, 1)
  assert.match(s.logs[0]!, /^\[auth\] .*JWKS/)
  await rejection(s.auth.login('alice', PW))
  assert.equal(s.logs.length, 1, '同じ失敗を続けて出した')
  assert.equal(s.logs[0]!.includes('eyJ'), false)
})

// ---- WebSocket: セッションが終わったら切る ------------------------------------
interface WsFixture {
  server: Server
  port: number
  publicUrl: string
  connects: string[]
  /** rooms.get をここで止める(upgrade のあと、部屋が開くまでの間を作る) */
  gate: { wait: Promise<void> | null }
}

async function wsSessionFixture(auth: Auth, opts: { heartbeatMs?: number } = {}): Promise<WsFixture> {
  const connects: string[] = []
  const gate: WsFixture['gate'] = { wait: null }
  const rooms = {
    async get(roomId: string) {
      if (gate.wait) await gate.wait
      return {
        connect(_ws: unknown, user: { name: string }) {
          connects.push(`${roomId}:${user.name}`) // 開いたまま。閉じるのはサーバー側の終了処理
        }
      }
    }
  } as unknown as RoomManager
  const server = createServer()
  const port = await listen(server)
  const publicUrl = `http://127.0.0.1:${port}`
  attachWebSocket(server, auth, rooms, { port, publicUrl }, opts)
  return { server, port, publicUrl, connects, gate }
}

async function openSocket(f: WsFixture, cookie: string, roomId = 'r1'): Promise<{ ws: WebSocket; closed: Promise<number> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${f.port}/api/connect/${roomId}`, { headers: { Cookie: cookie }, origin: f.publicUrl })
  const closed = new Promise<number>((resolve) => ws.once('close', (code: number) => resolve(code)))
  await once(ws, 'open')
  return { ws, closed }
}

const stillOpen = async (p: Promise<number>): Promise<boolean> => (await Promise.race([p, new Promise((r) => setTimeout(() => r('open'), 150))])) === 'open'

// ---- WebSocket: 生存確認と受信の上限(③-A138) ----
test('WebSocket: ping に答えない接続(電源を落とした・スリープした端末)は、2 回返らなければ切る。答える接続は残る', async () => {
  const s = setup()
  const f = await wsSessionFixture(s.auth, { heartbeatMs: 40 })
  try {
    const a = await loginAs(s, 'alice')
    const alive = await openSocket(f, a.cookie)
    // 答えない端末: ping を受けても pong を返さない
    const mute = new WebSocket(`ws://127.0.0.1:${f.port}/api/connect/r1`, { headers: { Cookie: a.cookie }, origin: f.publicUrl, autoPong: false })
    const muteClosed = new Promise<number>((resolve) => mute.once('close', (code: number) => resolve(code)))
    await once(mute, 'open')
    const t0 = Date.now()
    const code = await Promise.race([muteClosed, new Promise<string>((r) => setTimeout(() => r('still open'), 3000))])
    assert.notEqual(code, 'still open', 'ping に答えない接続が切れない')
    const took = Date.now() - t0
    assert.ok(took >= 40, `2 回返らないうちに切れた(${took}ms)`)
    assert.equal(await stillOpen(alive.closed), true, '答える接続まで切れた')
    await new Promise((r) => setTimeout(r, 40 * 8)) // 何回も ping が来ても答えていれば残る
    assert.equal(await stillOpen(alive.closed), true)
    alive.ws.close()
  } finally {
    await close(f.server)
  }
})

test('WebSocket: 受信の上限は 16MiB。1MiB の更新は通り、17MiB の 1 通は 1009 で切れる', async () => {
  const s = setup()
  const f = await wsSessionFixture(s.auth)
  try {
    const a = await loginAs(s, 'alice')
    const ok = await openSocket(f, a.cookie)
    ok.ws.send(Buffer.alloc(1024 * 1024))
    assert.equal(await stillOpen(ok.closed), true, '1MiB で切れた')
    ok.ws.close()
    const big = await openSocket(f, a.cookie)
    big.ws.send(Buffer.alloc(17 * 1024 * 1024))
    assert.equal(await Promise.race([big.closed, new Promise<string>((r) => setTimeout(() => r('still open'), 3000))]), 1009)
  } finally {
    await close(f.server)
  }
})

test('WebSocket: ログアウトすると、そのセッションの接続だけが切れる(ほかの人・別のセッションは残る)', async () => {
  const s = setup()
  const f = await wsSessionFixture(s.auth)
  try {
    const a = await loginAs(s, 'alice')
    const a2 = await loginAs(s, 'alice')
    const b = await loginAs(s, 'carol')
    const s1 = await openSocket(f, a.cookie)
    const s2 = await openSocket(f, a.cookie, 'r2') // 同じセッションの 2 本目
    const s3 = await openSocket(f, a2.cookie)
    const s4 = await openSocket(f, b.cookie)
    s.auth.logout(reqWith(a.cookie))
    assert.equal(await s1.closed, 4001)
    assert.equal(await s2.closed, 4001)
    assert.equal(await stillOpen(s3.closed), true, '別のセッションまで切れた')
    assert.equal(await stillOpen(s4.closed), true, 'ほかの人まで切れた')
    for (const x of [s3, s4]) x.ws.close()
  } finally {
    await close(f.server)
  }
})

test('WebSocket: セッションの期限が切れたら(掃除で)、取り直しを断られたら、接続が切れる', async () => {
  const s = setup()
  const f = await wsSessionFixture(s.auth)
  try {
    const a = await loginAs(s, 'alice')
    const b = await loginAs(s, 'carol')
    const sa = await openSocket(f, a.cookie)
    const sb = await openSocket(f, b.cookie)
    // 取り直しを断られた(失効)
    s.clock.t += 56 * MIN
    s.cognito.refreshTokens.clear()
    assert.equal(await s.auth.credentialFor(b.user.sid), null)
    assert.equal(await sb.closed, 4001)
    // 期限切れ: 誰も API を呼ばなくても、掃除が切る
    assert.equal(await stillOpen(sa.closed), true)
    s.clock.t += 13 * 60 * MIN
    s.auth.sweepExpired()
    assert.equal(await sa.closed, 4001)
  } finally {
    await close(f.server)
  }
})

test('WebSocket: 部屋が開くのを待つ間にセッションが終わったら、その接続を部屋に渡さない', async () => {
  const s = setup()
  const f = await wsSessionFixture(s.auth)
  let release!: () => void
  f.gate.wait = new Promise<void>((resolve) => (release = resolve))
  try {
    const a = await loginAs(s, 'alice')
    const sa = await openSocket(f, a.cookie)
    s.auth.logout(reqWith(a.cookie))
    assert.equal(await sa.closed, 4001)
    release()
    await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(f.connects, [], '終わったセッションの接続が部屋に渡った')
  } finally {
    release()
    await close(f.server)
  }
})

test('WebSocket: 自分で閉じた接続は名簿から外れる(セッション終了で閉じ直そうとして落ちない)', async () => {
  const s = setup()
  const f = await wsSessionFixture(s.auth)
  try {
    const a = await loginAs(s, 'alice')
    const sa = await openSocket(f, a.cookie)
    sa.ws.close(1000)
    await sa.closed
    s.auth.logout(reqWith(a.cookie))
    const again = await loginAs(s, 'alice')
    const sb = await openSocket(f, again.cookie)
    assert.equal(await stillOpen(sb.closed), true)
    sb.ws.close()
  } finally {
    await close(f.server)
  }
})

// ---- 初期化 -----------------------------------------------------------------
test('Auth.init: 秘密が短い・設定が欠けていれば作れない', () => {
  const ok = { region: REGION, userPoolId: POOL_ID, clientId: CLIENT_ID }
  assert.throws(() => Auth.init({ secret: 'short', cognito: ok }))
  assert.throws(() => Auth.init({ secret: '', cognito: ok }))
  for (const key of ['region', 'userPoolId', 'clientId'] as const) {
    assert.throws(() => Auth.init({ secret: SECRET, cognito: { ...ok, [key]: '' } }), Error, key)
  }
  assert.ok(Auth.init({ secret: SECRET, cognito: ok }))
  assert.equal(ISSUER, `https://cognito-idp.${REGION}.amazonaws.com/${POOL_ID}`)
})

test('WebSocket: 役が管理者でなくなったら(取り直しでグループが変わった)、その人の接続だけが閉じる。役が変わらない人・管理者のまま・昇格した人は閉じない(論点 B2)', async () => {
  const s = setup()
  const f = await wsSessionFixture(s.auth)
  const opened: Array<{ ws: WebSocket }> = []
  // 閉じるのを待つ所には時間の上限を付ける(閉じない不具合のとき、試験が止まらず、落ちて知らせる)
  const closedWithin = async (p: Promise<number>, ms = 3000): Promise<number | 'timeout'> => Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))])
  const open = async (cookie: string, room = 'r1') => {
    const x = await openSocket(f, cookie, room)
    opened.push(x)
    return x
  }
  try {
    const a = await loginAs(s, 'alice')
    const c = await loginAs(s, 'carol')
    const sa1 = await open(a.cookie)
    const sa2 = await open(a.cookie, 'r2')
    const sc = await open(c.cookie)
    // carol は、グループが別の管理者グループに替わるだけ(管理者のまま): 閉じない
    s.cognito.users.set('carol', { password: PW, groups: ['gembase-admin'] })
    // 昇格(依頼者 -> 管理者)の知らせが来ても、その sid の接続は閉じない(聞き手の判断は「新しい役で部屋を開けるか」だけ)
    for (const listener of (s.auth as unknown as { roleListeners: Set<(sid: string, role: string) => void> }).roleListeners) listener(c.user.sid, 'admin')
    // alice のグループから管理者が外れ、依頼者だけになる。アクセストークンの更新の時に Cognito が新しいグループを返す
    s.cognito.users.set('alice', { password: PW, groups: ['requester'] })
    s.clock.t += 56 * MIN
    assert.ok(await s.auth.credentialFor(a.user.sid), '取り直しは通る(セッションは残る)')
    assert.equal(await closedWithin(sa1.closed), 4001)
    assert.equal(await closedWithin(sa2.closed), 4001)
    assert.equal(await stillOpen(sc.closed), true, '役が変わらない人・昇格の知らせの人まで切れた')
    assert.equal(s.auth.userFromRequest(reqWith(a.cookie))?.role, 'member', '役は新しい値に変わっている')
    assert.ok(await s.auth.credentialFor(c.user.sid), 'carol の取り直しも通る')
    assert.equal(await stillOpen(sc.closed), true, '管理者のままの人が、取り直しで切れた')
  } finally {
    // 開いたままの接続を待たない(待つと、サーバーを閉じる所で止まる)
    for (const x of opened) x.ws.terminate()
    await close(f.server)
  }
})

// ---- 役の見直し(③-A09): グループの変更は、取り直しの時期の要求・upgrade・巡回で反映する ----
/** 部屋の一覧(REST)と WebSocket を、同じサーバーに載せる */
async function boardFixture(auth: Auth): Promise<WsFixture> {
  const connects: string[] = []
  const rooms = {
    async list() {
      return []
    },
    async get(roomId: string) {
      return {
        connect(_ws: unknown, user: { name: string }) {
          connects.push(`${roomId}:${user.name}`)
        }
      }
    }
  } as unknown as RoomManager
  const server = createServer()
  const port = await listen(server)
  const publicUrl = `http://127.0.0.1:${port}`
  const app = express()
  app.use(originGuard(publicUrl, port))
  app.use(authRoutes(auth))
  app.use(roomRoutes(auth, rooms, { sync: { kick: async () => undefined }, recordUrl: '' }))
  server.on('request', app)
  attachWebSocket(server, auth, rooms, { port, publicUrl })
  return { server, port, publicUrl, connects, gate: { wait: null } }
}

const refreshCalls = (s: Setup): number => s.cognito.initiate.filter((c) => c.body.AuthFlow === 'REFRESH_TOKEN_AUTH').length
const roomsStatus = async (f: WsFixture, cookie: string): Promise<number> => (await call(f.port, { path: '/api/rooms', headers: { cookie } })).status
const upgrade = (f: WsFixture, cookie: string | undefined, origin = f.publicUrl) => wsAttempt(f.port, { origin, ...(cookie === undefined ? {} : { cookie }) })
const closeCode = (p: Promise<number>, ms = 3000): Promise<number | 'timeout'> => Promise.race([p, new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms))])
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const setGroups = (s: Setup, name: string, groups: string[]): void => void s.cognito.users.set(name, { password: PW, groups })

test('③-A09: 管理者から依頼者に外された人は、gembase を呼ぶ操作をしなくても、取り直しの時期の次の要求で 403 になり、開いていた WebSocket が閉じる', async () => {
  const s = setup()
  const f = await boardFixture(s.auth)
  const opened: WebSocket[] = []
  try {
    const a = await loginAs(s, 'alice')
    const sock = await openSocket(f, a.cookie)
    opened.push(sock.ws)
    setGroups(s, 'alice', ['requester'])
    assert.equal(await roomsStatus(f, a.cookie), 200, '取り直しの時期の前は、今の役のまま')
    assert.equal(refreshCalls(s), 0)
    s.clock.t += 56 * MIN
    assert.equal(await roomsStatus(f, a.cookie), 403)
    assert.equal(await closeCode(sock.closed), 4001)
    assert.equal(await roomsStatus(f, a.cookie), 403)
    assert.equal(refreshCalls(s), 1, '取り直したあとは、次の時期まで聞き直さない')
  } finally {
    for (const ws of opened) ws.terminate()
    await close(f.server)
  }
})

test('③-A09: 全部のグループから外された人・無効にされた人は、気づいたその要求で 401 になり、接続が切れる', async () => {
  const s = setup()
  const f = await boardFixture(s.auth)
  const opened: WebSocket[] = []
  try {
    const a = await loginAs(s, 'alice')
    const c = await loginAs(s, 'carol')
    const sa = await openSocket(f, a.cookie)
    const sc = await openSocket(f, c.cookie)
    opened.push(sa.ws, sc.ws)
    s.clock.t += 56 * MIN
    setGroups(s, 'alice', [])
    assert.equal(await roomsStatus(f, a.cookie), 401)
    assert.equal(await closeCode(sa.closed), 4001)
    // carol は無効にされた(取り直しが断られる)
    for (const [token, name] of [...s.cognito.refreshTokens]) if (name === 'carol') s.cognito.refreshTokens.delete(token)
    assert.equal((await call(f.port, { path: '/api/auth/me', headers: { cookie: c.cookie } })).status, 401)
    assert.equal(await closeCode(sc.closed), 4001)
    assert.equal(s.auth.activeSessions(), 0)
  } finally {
    for (const ws of opened) ws.terminate()
    await close(f.server)
  }
})

test('③-A09: WebSocket の upgrade でも、取り直しの時期なら役を見直してから通す(外れた人は 403・401 で、部屋に渡さない)', async () => {
  const s = setup()
  const f = await boardFixture(s.auth)
  try {
    const a = await loginAs(s, 'alice')
    const c = await loginAs(s, 'carol')
    const a2 = await loginAs(s, 'alice')
    s.clock.t += 56 * MIN
    setGroups(s, 'alice', ['requester'])
    assert.deepEqual(await upgrade(f, a.cookie), { kind: 'rejected', status: 403 })
    setGroups(s, 'alice', [])
    assert.deepEqual(await upgrade(f, a2.cookie), { kind: 'rejected', status: 401 })
    assert.deepEqual(f.connects, [])
    assert.deepEqual(await upgrade(f, c.cookie), { kind: 'open' }, '管理者のままの人は通る')
    assert.equal(refreshCalls(s), 3)
  } finally {
    await close(f.server)
  }
})

test('③-A09: 5 分ごとの巡回だけで(要求が無くても)、外された人の接続が閉じる。管理者のままの人は切れず、前の回の途中の巡回は重ねない', async () => {
  assert.equal(ROLE_SWEEP_MS, 5 * MIN)
  const s = setup()
  const f = await boardFixture(s.auth)
  const opened: WebSocket[] = []
  let stop: (() => void) | undefined
  try {
    const a = await loginAs(s, 'alice')
    const c = await loginAs(s, 'carol')
    const sa = await openSocket(f, a.cookie)
    const sc = await openSocket(f, c.cookie)
    opened.push(sa.ws, sc.ws)
    stop = s.auth.startRoleSweep(20)
    await pause(80)
    assert.equal(refreshCalls(s), 0, '取り直しの時期でないのに聞いた')
    setGroups(s, 'alice', ['requester'])
    s.clock.t += 56 * MIN
    assert.equal(await closeCode(sa.closed), 4001)
    assert.equal(await stillOpen(sc.closed), true, '管理者のままの人が切れた')
    stop()
    s.clock.t += 56 * MIN
    s.cognito.delayMs = 30
    const first = s.auth.recheckAll()
    assert.equal(s.auth.recheckAll(), first, '前の回の途中で、もう 1 回始めた')
    await first
    const next = s.auth.recheckAll()
    assert.notEqual(next, first, '終わったあとの巡回は新しく始まる')
    await next
  } finally {
    stop?.()
    for (const ws of opened) ws.terminate()
    await close(f.server)
  }
})

test('③-A09: Cognito が一時的に使えない間は役のまま通し、60 秒は聞き直さない(要求を待たせない)。戻れば次の機会に反映する', async () => {
  const s = setup()
  const f = await boardFixture(s.auth)
  try {
    const a = await loginAs(s, 'alice')
    s.cognito.override = (c) => (c.body.AuthFlow === 'REFRESH_TOKEN_AUTH' ? rawReply(503, {}) : undefined)
    setGroups(s, 'alice', ['requester'])
    s.clock.t += 56 * MIN
    assert.equal(await roomsStatus(f, a.cookie), 200)
    assert.equal(refreshCalls(s), 1)
    s.clock.t += 59_000
    assert.equal(await roomsStatus(f, a.cookie), 200)
    assert.deepEqual(await upgrade(f, a.cookie), { kind: 'open' })
    await s.auth.recheckAll()
    assert.deepEqual(await s.auth.credentialFor(a.user.sid), { unavailable: true })
    assert.equal(refreshCalls(s), 1, '一時の失敗の直後に聞き直した')
    s.clock.t += 2_000
    assert.equal(await roomsStatus(f, a.cookie), 200)
    assert.equal(refreshCalls(s), 2, '60 秒たったら聞き直す')
    s.cognito.override = undefined
    s.clock.t += 61_000
    assert.equal(await roomsStatus(f, a.cookie), 403)
    assert.equal(refreshCalls(s), 3)
    assert.equal(
      s.logs.some((line) => line.includes('eyJ') || line.includes('refresh.')),
      false,
      'ログにトークンが出た'
    )
  } finally {
    await close(f.server)
  }
})

test('③-A09: Cookie の無い・偽の Cookie・別の Origin や Host の要求と upgrade では、Cognito に問い合わせない', async () => {
  const s = setup()
  const f = await boardFixture(s.auth)
  try {
    const a = await loginAs(s, 'alice')
    s.clock.t += 56 * MIN
    for (const cookie of [undefined, 'qc_session=garbage.sig']) {
      assert.equal(await roomsStatus(f, cookie ?? ''), 401)
      assert.deepEqual(await upgrade(f, cookie), { kind: 'dropped' })
    }
    assert.deepEqual(await upgrade(f, a.cookie, 'http://evil.example'), { kind: 'rejected', status: 403 })
    assert.equal((await postJson(f, '/api/rooms', { name: 'x' }, { cookie: a.cookie, origin: 'http://evil.example' })).status, 403)
    assert.notEqual((await call(f.port, { path: '/api/rooms', headers: { cookie: a.cookie, host: 'evil.example' } })).status, 200)
    assert.equal(refreshCalls(s), 0)
  } finally {
    await close(f.server)
  }
})

test('③-A09: upgrade が取り直しを待つ間に相手が切れても(RST・中断)落ちず、接続も残さない', async () => {
  const s = setup()
  const f = await boardFixture(s.auth)
  try {
    const a = await loginAs(s, 'alice')
    s.clock.t += 56 * MIN
    s.cognito.delayMs = 150
    const raw = connect(f.port, '127.0.0.1')
    raw.on('error', () => undefined)
    await once(raw, 'connect')
    const lines = [
      'GET /api/connect/r1 HTTP/1.1',
      `Host: 127.0.0.1:${f.port}`,
      `Origin: ${f.publicUrl}`,
      `Cookie: ${a.cookie}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='
    ]
    raw.write(lines.concat('', '').join(String.fromCharCode(13, 10)))
    const aborted = new WebSocket(`ws://127.0.0.1:${f.port}/api/connect/r1`, { headers: { Cookie: a.cookie }, origin: f.publicUrl })
    aborted.on('error', () => undefined)
    await pause(50)
    assert.equal(refreshCalls(s), 1, '2 本の upgrade は 1 回の取り直しを分け合う')
    assert.deepEqual(f.connects, [], '取り直しの前に部屋へ渡した')
    raw.resetAndDestroy()
    aborted.terminate()
    await pause(300)
    const left = await new Promise<number>((resolve, reject) => f.server.getConnections((e, n) => (e ? reject(e) : resolve(n))))
    assert.equal(left, 0, '切れた接続が残っている')
    s.cognito.delayMs = 0
    assert.deepEqual(await upgrade(f, a.cookie), { kind: 'open' })
  } finally {
    await close(f.server)
  }
})

/** y-websocket 互換の 1 通: ページ表に key を 1 つ足す更新(sync の update) */
function pageUpdateMessage(key: string): Uint8Array {
  const doc = new Y.Doc()
  doc.getMap('pages').set(key, 1)
  const enc = encoding.createEncoder()
  encoding.writeVarUint(enc, 0) // MSG_SYNC
  syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(doc))
  doc.destroy()
  return encoding.toUint8Array(enc)
}

/** y-websocket 互換の 1 通: 在席(awareness)。clientID も返す */
function presenceMessage(): { clientID: number; data: Uint8Array } {
  const doc = new Y.Doc()
  const awareness = new awarenessProtocol.Awareness(doc)
  awareness.setLocalState({ name: 'after-close' })
  const enc = encoding.createEncoder()
  encoding.writeVarUint(enc, 1) // MSG_AWARENESS
  encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]))
  awareness.destroy()
  doc.destroy()
  return { clientID: doc.clientID, data: encoding.toUint8Array(enc) }
}

async function until(done: () => boolean, label: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!done()) {
    assert.ok(Date.now() < end, label)
    await pause(5)
  }
}

for (const [how, drop] of [
  [
    '役が下がった(管理者から依頼者に外れた)',
    async (s: Setup, a: { cookie: string; user: SessionUser }) => {
      setGroups(s, 'alice', ['requester'])
      s.clock.t += 56 * MIN
      assert.ok(await s.auth.credentialFor(a.user.sid), '取り直しは通る(セッションは残る)')
    }
  ],
  ['セッションが終わった(ログアウト)', async (s: Setup, a: { cookie: string; user: SessionUser }) => void s.auth.logout(reqWith(a.cookie))]
] as const) {
  test(`③-A09: サーバーが閉じると決めた接続からの更新は、相手が閉じる知らせを読む前でも適用しない — ${how}`, async () => {
    const s = setup()
    const dir = await mkdtemp(join(tmpdir(), 'qc-ws-close-'))
    const rooms = new RoomManager(dir)
    const server = createServer()
    let client: WebSocket | undefined
    let room: Room | undefined
    try {
      await rooms.init()
      const [meta] = await rooms.list()
      const port = await listen(server)
      const publicUrl = `http://127.0.0.1:${port}`
      attachWebSocket(server, s.auth, rooms, { port, publicUrl })
      const a = await loginAs(s, 'alice')
      const f: WsFixture = { server, port, publicUrl, connects: [], gate: { wait: null } }
      client = (await openSocket(f, a.cookie, meta!.id)).ws
      const opened = (await rooms.get(meta!.id))!
      room = opened
      await until(() => opened.conns.size === 1, '部屋に繋がらない')
      const [conn] = [...opened.conns]
      // 部屋の聞き手のあとに登録するので、数えた時点でその 1 通の処理は終わっている
      let received = 0
      conn!.ws.on('message', () => received++)
      client.send(pageUpdateMessage('before'))
      await until(() => received === 1, '閉じる前の更新が届かない')
      assert.equal(room.doc.getMap('pages').get('before'), 1, '開いている接続の更新は適用される')

      client.pause() // 閉じる知らせ(close フレーム)を読まないクライアント
      await drop(s, a)
      assert.notEqual(conn!.ws.readyState, conn!.ws.OPEN, 'サーバーは閉じると決めている')
      assert.equal(client.readyState, client.OPEN, 'クライアントはまだ知らない')
      const presence = presenceMessage()
      client.send(pageUpdateMessage('after'))
      client.send(presence.data)
      await until(() => received === 3, '閉じたあとの 2 通がサーバーに届かない')
      assert.equal(room.doc.getMap('pages').has('after'), false, '閉じると決めた接続の更新が適用された')
      assert.equal(room.awareness.getStates().has(presence.clientID), false, '閉じると決めた接続の在席が適用された')
    } finally {
      client?.terminate()
      // 接続の close の処理(最後の 1 本なら保存する)が走ってから、部屋を閉じて消す
      await until(() => (room?.conns.size ?? 0) === 0, '接続が部屋に残った')
      await close(server)
      await rooms.closeAll()
      await rm(dir, { recursive: true, force: true })
    }
  })
}

test('③-A54: 一時の失敗で聞き直しを控えている間でも、セッションの期限が切れたら null(待ちを終えて、受付の作成はボード用トークンへ)', async () => {
  const s = setup()
  const a = await loginAs(s, 'alice')
  s.cognito.override = (c) => (c.body.AuthFlow === 'REFRESH_TOKEN_AUTH' ? rawReply(503, {}) : undefined)
  s.clock.t += 12 * 60 * MIN - 30_000 // セッションの期限の 30 秒前
  assert.deepEqual(await s.auth.credentialFor(a.user.sid), { unavailable: true })
  s.clock.t += 30_000
  assert.equal(await s.auth.credentialFor(a.user.sid), null)
  assert.equal(s.auth.activeSessions(), 0)
})

// ---- ログインの失敗回数の鍵(③-A129)----------------------------------------
/** 失敗を n 回。利用者名は毎回違う(総当たりが名前を変えながら来る形)。全部 401 であること */
async function spray(f: Fixture, n: number, prefix: string, headers: Record<string, string> = {}): Promise<void> {
  for (let i = 0; i < n; i++) {
    const r = await postJson(f, '/api/auth/login', { username: `${prefix}-${i}`, password: 'wrong' }, headers)
    assert.equal(r.status, 401, `${prefix} の ${i + 1} 回目: ${r.text}`)
  }
}
const tryLogin = (f: Fixture, username: string, password = PW, headers: Record<string, string> = {}) =>
  postJson(f, '/api/auth/login', { username, password }, headers)

test('③-A129: 上限の数字(利用者 8・IP 30・全体 100。10 分で数えて 10 分ロック。覚える鍵は 1000 まで)', () => {
  assert.deepEqual(LOGIN_LIMITS, { perUser: 8, perIp: 30, total: 100, windowMs: 10 * 60_000, maxKeys: 1000 })
})

test('③-A129: 前段が無ければ IP を鍵にしない。別々の利用者の打ち間違いが 8 回を超えても、ほかの利用者は入れる', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    await spray(f, 20, 'typo')
    assert.equal((await tryLogin(f, 'alice')).status, 200)
  } finally {
    await close(f.server)
  }
})

test('③-A129: 回数は利用者名(前後の空白を除き小文字)ごと。大文字・空白違いは同じ数に入り、ほかの利用者は止まらない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    const variants = ['alice', 'ALICE', ' Alice ', 'aLiCe', 'alice  ', '  alice', 'AlicE', 'ALice']
    for (const name of variants) assert.equal((await tryLogin(f, name, 'wrong')).status, 401, name)
    assert.equal((await tryLogin(f, 'Alice')).status, 429)
    assert.equal((await tryLogin(f, 'carol')).status, 200)
  } finally {
    await close(f.server)
  }
})

test('③-A129: 成功が忘れるのはその利用者の回数だけ。ほかの利用者の回数も、全体の回数も戻らない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    for (let i = 0; i < 7; i++) assert.equal((await tryLogin(f, 'alice', 'wrong')).status, 401)
    assert.equal((await tryLogin(f, 'carol')).status, 200)
    assert.equal((await tryLogin(f, 'alice', 'wrong')).status, 401)
    assert.equal((await tryLogin(f, 'alice')).status, 429, 'ほかの人の成功で alice の回数が戻った')
    // ここまで全体は 8 回。成功を挟みながら 100 回目まで
    await spray(f, 46, 'first')
    assert.equal((await tryLogin(f, 'carol')).status, 200)
    await spray(f, 46, 'second')
    assert.equal((await tryLogin(f, 'carol')).status, 429, '成功で全体の回数が戻った')
  } finally {
    await close(f.server)
  }
})

test('③-A129: 名前を変えながらの当てずっぽうは全体の上限(100 回)で止まる。止めている間は Cognito に聞かない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    await spray(f, 100, 'guess')
    const before = s.cognito.initiate.length
    const existing = await tryLogin(f, 'alice')
    const unknown = await tryLogin(f, 'no-such-user', 'wrong')
    assert.equal(existing.status, 429)
    assert.ok(Number(existing.headers['retry-after']) > 0)
    assert.deepEqual([unknown.status, unknown.json()], [429, existing.json()])
    assert.equal(s.cognito.initiate.length, before)
  } finally {
    await close(f.server)
  }
})

test('③-A129: 利用者ごとのロックの返事は、居る利用者でも居ない利用者でも同じ', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    const seen: Array<[number, unknown]> = []
    for (const name of ['alice', 'no-such-user']) {
      for (let i = 0; i < 8; i++) {
        const r = await tryLogin(f, name, 'wrong')
        assert.deepEqual([r.status, r.json()], [401, { error: MSG_BAD_LOGIN }], name)
      }
      const locked = await tryLogin(f, name, 'wrong')
      seen.push([locked.status, locked.json()])
    }
    assert.equal(seen[0]![0], 429)
    assert.deepEqual(seen[0], seen[1])
  } finally {
    await close(f.server)
  }
})

test('③-A129: 窓口の不調は全体の回数にも数えない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    s.cognito.override = () => rawReply(503, {})
    for (let i = 0; i < 110; i++) assert.equal((await tryLogin(f, `down-${i}`)).status, 503, `${i} 回目`)
    s.cognito.override = undefined
    assert.equal((await tryLogin(f, 'alice')).status, 200)
  } finally {
    await close(f.server)
  }
})

test('③-A129: 前段があれば IP(X-Forwarded-For)も鍵。30 回で止まり、ほかの IP は通る。成功しても IP の回数は戻らない', async () => {
  const s = setup()
  const f = await appFixture(s.auth, { behindProxy: true })
  const a = { 'x-forwarded-for': '203.0.113.10' }
  const b = { 'x-forwarded-for': '203.0.113.20' }
  try {
    await spray(f, 29, 'from-a', a)
    assert.equal((await tryLogin(f, 'carol', PW, a)).status, 200)
    await spray(f, 1, 'last', a)
    assert.equal((await tryLogin(f, 'carol', PW, a)).status, 429)
    assert.equal((await tryLogin(f, 'carol', PW, b)).status, 200)
    // 前段は自分が見た相手を末尾に足す。送り手が先に書いた値を変えても、鍵は末尾のまま
    assert.equal((await tryLogin(f, 'carol', PW, { 'x-forwarded-for': '198.51.100.1, 203.0.113.10' })).status, 429)
  } finally {
    await close(f.server)
  }
})

test('③-A129: 外(端末内・LAN でないアドレス)から直に来た要求は、X-Forwarded-For を変えても IP の鍵を変えられない', async () => {
  const s = setup()
  const f = await appFixture(s.auth, { behindProxy: true, peer: '203.0.113.99' })
  try {
    for (let i = 0; i < 30; i++) {
      const r = await tryLogin(f, `rotate-${i}`, 'wrong', { 'x-forwarded-for': `198.51.100.${i}` })
      assert.equal(r.status, 401, `${i} 回目`)
    }
    assert.equal((await tryLogin(f, 'carol', PW, { 'x-forwarded-for': '198.51.100.250' })).status, 429)
  } finally {
    await close(f.server)
  }
})

test('③-A129: X-Forwarded-For を信じるのは、直前の相手(1 段目)が端末内・LAN のアドレスのときだけ', () => {
  for (const addr of ['127.0.0.1', '::1', '10.0.0.5', '172.16.0.2', '172.31.255.254', '192.168.1.10', '169.254.1.1', 'fd00::1', 'fe80::1', '::ffff:172.18.0.3', '::ffff:127.0.0.1']) {
    assert.equal(trustFrontProxy(addr, 0), true, addr)
    assert.equal(trustFrontProxy(addr, 1), false, `${addr} の 2 段目`)
  }
  for (const addr of ['203.0.113.9', '172.32.0.1', '8.8.8.8', '2001:db8::1', '::ffff:203.0.113.9', '', 'garbage']) assert.equal(trustFrontProxy(addr, 0), false, addr)
})

test('③-A129: 覚える鍵の数に上限がある(でたらめな名前で増え続けない)。あふれたら、ロック中でない古い物から忘れる', () => {
  const limiter = new AttemptLimiter(2, 60_000, 60_000, 3)
  limiter.fail('locked', 0)
  limiter.fail('locked', 0)
  for (let i = 0; i < 500; i++) limiter.fail(`random-${i}`, 1)
  assert.equal(limiter.size(), 3)
  assert.equal(limiter.check('locked', 2).ok, false, 'ロック中の鍵が先に忘れられた')
  // 全部がロック中でも上限は超えない
  const full = new AttemptLimiter(1, 60_000, 60_000, 2)
  for (const k of ['a', 'b', 'c']) full.fail(k, 0)
  assert.equal(full.size(), 2)
  assert.equal(full.check('c', 1).ok, false)
})

// ---- 同時に送られたログイン(③-A129 の追い)----------------------------------
/** まとめて同時に送る。Cognito の返事は遅らせるので、どれかの返事が戻る前に全部がボードに着く */
async function burst(s: Setup, f: Fixture, requests: Array<[string, string]>, headers: Record<string, string> = {}) {
  s.cognito.delayMs = 600
  try {
    return await Promise.all(requests.map(([username, password]) => tryLogin(f, username, password, headers)))
  } finally {
    s.cognito.delayMs = 0
  }
}
const many = (n: number, username: (i: number) => string, password = 'wrong'): Array<[string, string]> =>
  Array.from({ length: n }, (_, i) => [username(i), password])
/** 状態ごとの件数 */
function tally(replies: Array<{ status: number }>): Record<number, number> {
  const t: Record<number, number> = {}
  for (const r of replies) t[r.status] = (t[r.status] ?? 0) + 1
  return t
}

test('③-A129 追い: 1 つの名前への同時の誤りは、利用者の上限の数だけ Cognito に届き、残りは 429 + Retry-After', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    const replies = await burst(s, f, many(40, () => 'alice'))
    assert.equal(s.cognito.initiate.length, 8)
    assert.deepEqual(tally(replies), { 401: 8, 429: 32 })
    const refused = replies.filter((r) => r.status === 429)
    // 送っている最中の分で断るときは、短い待ち時間(まだ誰もロックしていない)
    for (const r of refused) assert.ok(Number(r.headers['retry-after']) > 0 && Number(r.headers['retry-after']) <= 60, String(r.headers['retry-after']))
    // 戻った 8 回は失敗として数えられ、10 分のロックになる
    const after = await tryLogin(f, 'alice')
    assert.equal(after.status, 429)
    assert.ok(Number(after.headers['retry-after']) > 60)
    assert.deepEqual(after.json(), { error: '試行回数が多すぎます。10 分ほど待ってからやり直してください' })
    assert.equal(s.cognito.initiate.length, 8)
  } finally {
    await close(f.server)
  }
})

test('③-A129 追い: 名前を変えながらの同時の誤りは、全体の上限の数だけ Cognito に届き、残りは 429 + Retry-After', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    const replies = await burst(s, f, many(150, (i) => `burst-${i}`))
    assert.equal(s.cognito.initiate.length, 100)
    assert.deepEqual(tally(replies), { 401: 100, 429: 50 })
    for (const r of replies.filter((x) => x.status === 429)) assert.ok(Number(r.headers['retry-after']) > 0)
    assert.equal((await tryLogin(f, 'alice')).status, 429)
    assert.equal(s.cognito.initiate.length, 100)
  } finally {
    await close(f.server)
  }
})

test('③-A129 追い: 前段があるとき、1 つの IP からの同時の誤りは IP の上限の数だけ Cognito に届き、ほかの IP は通る', async () => {
  const s = setup()
  const f = await appFixture(s.auth, { behindProxy: true })
  try {
    const replies = await burst(s, f, many(50, (i) => `ip-burst-${i}`), { 'x-forwarded-for': '203.0.113.10' })
    assert.equal(s.cognito.initiate.length, 30)
    assert.deepEqual(tally(replies), { 401: 30, 429: 20 })
    assert.equal((await tryLogin(f, 'carol', PW, { 'x-forwarded-for': '203.0.113.20' })).status, 200)
  } finally {
    await close(f.server)
  }
})

test('③-A129 追い: 送っている最中の分は、数え終わった失敗と合わせて上限を超えない', async () => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    for (let i = 0; i < 7; i++) assert.equal((await tryLogin(f, 'alice', 'wrong')).status, 401)
    const replies = await burst(s, f, many(5, () => 'alice'))
    assert.equal(s.cognito.initiate.length, 8)
    assert.deepEqual(tally(replies), { 401: 1, 429: 4 })
  } finally {
    await close(f.server)
  }
})

test('③-A129 追い: 数人が同時にログインしても止まらない(別々の 10 人と、同じ人の 2 回。前段ありで IP も同じ)', async () => {
  const s = setup()
  for (let i = 0; i < 10; i++) s.cognito.users.set(`user-${i}`, { password: PW, groups: ['requester'] })
  const f = await appFixture(s.auth, { behindProxy: true })
  try {
    const requests: Array<[string, string]> = [...many(10, (i) => `user-${i}`, PW), ['alice', PW], ['alice', PW]]
    // 何度繰り返しても通る(成功した分の取り置きが残らない)。12 件 × 10 回は、どの上限の数よりも多い
    for (let round = 0; round < 10; round++) {
      assert.deepEqual(tally(await burst(s, f, requests, { 'x-forwarded-for': '203.0.113.10' })), { 200: 12 }, `${round + 1} 回目`)
    }
  } finally {
    await close(f.server)
  }
})

test('③-A129 追い: 数えない結果(Cognito の不調)と想定外の失敗では、取り置きを戻し、失敗にも数えない', async (t) => {
  const s = setup()
  const f = await appFixture(s.auth)
  try {
    s.cognito.override = () => rawReply(503, {})
    // 利用者の上限(8)ちょうどを同時に 2 回。戻し忘れがあれば 2 回目は 429
    for (let round = 0; round < 2; round++) {
      assert.deepEqual(tally(await burst(s, f, many(8, () => 'alice'))), { 503: 8 }, `${round + 1} 回目`)
    }
    s.cognito.override = undefined

    t.mock.method(console, 'error', () => {})
    const real = s.auth.login
    s.auth.login = async () => {
      throw new TypeError('想定外')
    }
    for (let i = 0; i < 110; i++) assert.equal((await tryLogin(f, 'alice')).status, 500, `${i + 1} 回目`)
    s.auth.login = real

    // 失敗にも取り置きにも残っていないので、ここから利用者の上限の数だけ Cognito に届く
    const before = s.cognito.initiate.length
    assert.deepEqual(tally(await burst(s, f, many(8, () => 'alice'))), { 401: 8 })
    assert.equal(s.cognito.initiate.length - before, 8)
  } finally {
    await close(f.server)
  }
})

test('③-A129 追い: 成功が忘れるのは失敗の数だけで、送っている最中の取り置きは残る', () => {
  const limiter = new AttemptLimiter(2, 60_000, 60_000, 3)
  limiter.reserve('a')
  limiter.reserve('a')
  limiter.reset('a')
  assert.equal(limiter.check('a', 0).ok, false)
  limiter.release('a')
  assert.equal(limiter.check('a', 0).ok, true)
  limiter.release('a')
  // 戻しすぎても負にならない
  limiter.release('a')
  limiter.reserve('a')
  limiter.reserve('a')
  assert.equal(limiter.check('a', 0).ok, false)
})
