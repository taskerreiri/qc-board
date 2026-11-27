/**
 * gembase 連携の設定。秘密でない物は config/gembase.json、秘密(2 つのトークン)は環境変数
 * (起動時に .env を読み込んだ物。`node --env-file-if-exists=.env`)。
 * 足りない物は「何が欠けているか」を文にして投げる。トークンの値は文に入れない。
 */
import { readFileSync } from 'node:fs'

export interface GembaseConfig {
  /** gembase の API の根(gembase の GEMBASE_API_URL と同じ値。例 https://<ホスト>)。/k/v1/* はこの直下なので /api は付けない。末尾の / なし */
  apiBase: string
  /** gembase の画面の URL。`{id}` を受付の $id に置き換えて使う */
  recordUrl: string
  /** この図面ボードの公開 URL(末尾の / なし)。書かないときは undefined(server/src/config.ts の resolvePublicUrl が QC_PUBLIC_URL・既定値と合わせて決める) */
  publicUrl?: string
  cognito: { region: string; userPoolId: string; clientId: string }
  /** Cognito の窓口。既定は https://cognito-idp.<region>.amazonaws.com/(QC_COGNITO_ENDPOINT で差し替え) */
  cognitoEndpoint: string
  /** JWKS の URL。既定は region・userPoolId から作る https://cognito-idp.<region>.amazonaws.com/<poolId>/.well-known/jwks.json(窓口の差し替えとは独立。QC_COGNITO_JWKS_URI で差し替え) */
  cognitoJwksUri: string
  /** ボード用トークン(intake の view/add/edit) */
  intakeToken: string
  /** 依頼の状態を読むトークン(request の view) */
  requestToken: string
}

export interface GembaseConfigFs {
  readFileSync(path: string, encoding: 'utf8'): string
}

export type GembaseEnv = Record<string, string | undefined>

const DEFAULT_CONFIG_PATH = 'config/gembase.json'

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

const trimSlashes = (s: string): string => s.replace(/\/+$/, '')

/** ループバックのホスト名(URL.hostname の形。IPv6 は角括弧つき) */
const LOOPBACK_HOSTS = ['127.0.0.1', '[::1]', 'localhost']

/**
 * 秘密を運ぶ宛先の URL。gembase(apiBase・recordUrl。利用者のアクセストークンと 2 つの API トークン)と、
 * 環境変数で差し替える Cognito の窓口・JWKS(パスワード)。https だけを許し、この端末の中(試験の作り物を含む)だけ http も通す。
 * 通れば null、断るなら理由(値は入れない)
 */
function unsafeDestination(raw: string): string | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return 'URL として読めません'
  }
  if (u.protocol === 'https:') return null
  if (u.protocol === 'http:' && LOOPBACK_HOSTS.includes(u.hostname)) return null
  return 'https の URL にしてください(http はこの端末の 127.0.0.1・localhost・::1 だけ)'
}

export function readGembaseConfig(env: GembaseEnv = process.env, fsImpl: GembaseConfigFs = { readFileSync }): GembaseConfig {
  const path = text(env['QC_GEMBASE_CONFIG']) || DEFAULT_CONFIG_PATH

  let raw: string
  try {
    raw = fsImpl.readFileSync(path, 'utf8')
  } catch {
    throw new Error(`${path} がありません(または読めません)。config/gembase.example.json をコピーして値を入れてください`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // JSON.parse の文は本文の一部を含むので使わない
    throw new Error(`${path} を JSON として読めません`)
  }
  const json = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  const cog = json['cognito'] !== null && typeof json['cognito'] === 'object' ? (json['cognito'] as Record<string, unknown>) : {}

  const apiBase = text(json['apiBase'])
  const recordUrl = text(json['recordUrl'])
  const publicUrl = text(json['publicUrl'])
  const region = text(cog['region'])
  const userPoolId = text(cog['userPoolId'])
  const clientId = text(cog['clientId'])
  const intakeToken = text(env['QC_GEMBASE_INTAKE_TOKEN'])
  const requestToken = text(env['QC_GEMBASE_REQUEST_TOKEN'])

  const problems: string[] = []
  const apiBaseProblem = apiBase ? unsafeDestination(apiBase) : null
  if (!apiBase) problems.push(`${path} の apiBase`)
  else if (apiBaseProblem) problems.push(`${path} の apiBase(${apiBaseProblem})`)
  const recordUrlProblem = recordUrl ? unsafeDestination(recordUrl.replaceAll('{id}', '0')) : null
  if (!recordUrl) problems.push(`${path} の recordUrl`)
  else if (recordUrlProblem) problems.push(`${path} の recordUrl(${recordUrlProblem})`)
  else if (!recordUrl.includes('{id}')) problems.push(`${path} の recordUrl({id} を含めてください)`)
  // publicUrl は省略できる(QC_PUBLIC_URL か既定の http://127.0.0.1:<PORT> になる)。書いたなら URL の形は守る
  if (publicUrl && !isHttpUrl(publicUrl)) problems.push(`${path} の publicUrl(http か https の URL)`)
  if (!region) problems.push(`${path} の cognito.region`)
  if (!userPoolId) problems.push(`${path} の cognito.userPoolId`)
  if (!clientId) problems.push(`${path} の cognito.clientId`)
  if (!intakeToken) problems.push('環境変数(.env)の QC_GEMBASE_INTAKE_TOKEN')
  if (!requestToken) problems.push('環境変数(.env)の QC_GEMBASE_REQUEST_TOKEN')
  for (const name of ['QC_COGNITO_ENDPOINT', 'QC_COGNITO_JWKS_URI']) {
    const value = text(env[name])
    const why = value ? unsafeDestination(value) : null
    if (why) problems.push(`環境変数の ${name}(${why})`)
  }
  if (problems.length > 0) throw new Error(`gembase の設定が足りません: ${problems.join('、')}`)

  const defaultEndpoint = `https://cognito-idp.${region}.amazonaws.com/`
  const cognitoEndpoint = text(env['QC_COGNITO_ENDPOINT']) || defaultEndpoint
  const cognitoJwksUri = text(env['QC_COGNITO_JWKS_URI']) || `${defaultEndpoint}${userPoolId}/.well-known/jwks.json`

  const config: GembaseConfig = {
    apiBase: trimSlashes(apiBase),
    recordUrl,
    cognito: { region, userPoolId, clientId },
    cognitoEndpoint,
    cognitoJwksUri,
    intakeToken,
    requestToken
  }
  if (publicUrl) config.publicUrl = trimSlashes(publicUrl)
  return config
}
