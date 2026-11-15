// 試験用の作り物の Cognito(本物のネットワークには出ない)。verify-hardening と E2E が使う。
// - InitiateAuth の 2 つの流れ(USER_PASSWORD_AUTH・REFRESH_TOKEN_AUTH)と、JWKS を、127.0.0.1 の空きポートで答える
// - 署名鍵は起動ごとに作る。アクセストークンは本物と同じ形(RS256、iss・token_use・client_id・username・cognito:groups)
// 使い方: const c = await startFakeCognito({ users: [{ username, password, groups }] })
//   サーバーには QC_COGNITO_ENDPOINT=<c.url>・QC_COGNITO_JWKS_URI=<c.jwksUri> を渡し、
//   config の cognito は { region: c.region, userPoolId: c.userPoolId, clientId: c.clientId } にそろえる。終わったら await c.close()
import { createServer } from 'node:http'
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto'

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url')

export async function startFakeCognito({
  users = [],
  region = 'ap-northeast-1',
  userPoolId = 'ap-northeast-1_FAKEPOOL',
  clientId = 'fakeclientid',
  accessTtlSec = 3600
} = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kid = `fake-${randomBytes(4).toString('hex')}`
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }
  const issuer = `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`
  const byName = new Map(users.map((u) => [u.username, u]))
  /** 発行した更新トークン → 利用者名 */
  const refreshTokens = new Map()
  let seq = 0

  const accessTokenFor = (u) => {
    const now = Math.floor(Date.now() / 1000)
    const claims = {
      sub: `sub-${u.username}`,
      iss: issuer,
      client_id: clientId,
      token_use: 'access',
      scope: 'aws.cognito.signin.user.admin',
      auth_time: now,
      iat: now,
      exp: now + accessTtlSec,
      jti: `jti-${++seq}`,
      username: u.username,
      ...(u.groups && u.groups.length > 0 ? { 'cognito:groups': u.groups } : {})
    }
    const input = `${b64({ alg: 'RS256', typ: 'JWT', kid })}.${b64(claims)}`
    const sig = createSign('RSA-SHA256').update(input).sign(privateKey).toString('base64url')
    return `${input}.${sig}`
  }

  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/x-amz-json-1.1' }).end(JSON.stringify(body))
  }
  const denied = (res, type, message) => send(res, 400, { __type: type, message })

  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/jwks.json') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [jwk] }))
      return
    }
    if (req.method !== 'POST' || req.url !== '/') {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        denied(res, 'InvalidParameterException', 'bad body')
        return
      }
      const params = body?.AuthParameters ?? {}
      if (body?.ClientId !== clientId) {
        denied(res, 'ResourceNotFoundException', 'unknown client')
        return
      }
      if (body?.AuthFlow === 'USER_PASSWORD_AUTH') {
        const u = byName.get(params.USERNAME)
        if (!u || u.password !== params.PASSWORD) {
          denied(res, 'NotAuthorizedException', 'Incorrect username or password.')
          return
        }
        const refresh = `fake-refresh.${randomBytes(12).toString('hex')}`
        refreshTokens.set(refresh, u.username)
        send(res, 200, { AuthenticationResult: { AccessToken: accessTokenFor(u), IdToken: 'fake-id-token', RefreshToken: refresh, ExpiresIn: accessTtlSec, TokenType: 'Bearer' } })
        return
      }
      if (body?.AuthFlow === 'REFRESH_TOKEN_AUTH') {
        const name = refreshTokens.get(params.REFRESH_TOKEN)
        const u = name === undefined ? undefined : byName.get(name)
        if (!u) {
          denied(res, 'NotAuthorizedException', 'Invalid Refresh Token')
          return
        }
        // 更新では新しい更新トークンは返らない
        send(res, 200, { AuthenticationResult: { AccessToken: accessTokenFor(u), IdToken: 'fake-id-token', ExpiresIn: accessTtlSec, TokenType: 'Bearer' } })
        return
      }
      denied(res, 'InvalidParameterException', 'unsupported AuthFlow')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    url: `${base}/`,
    jwksUri: `${base}/jwks.json`,
    region,
    userPoolId,
    clientId,
    /** 試験が途中で利用者を足す・グループを変える */
    users: byName,
    /** 発行済みの更新トークンを全部失効させる(次の取り直しが断られる) */
    revokeRefreshTokens: () => refreshTokens.clear(),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      })
  }
}
