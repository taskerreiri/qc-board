// セキュリティ対策が実際に効くことを、攻撃側の動きで検証する（社内セキュリティ審査への証跡）。
// 使い方: npm run test:security
// 検証するもの: セキュリティヘッダ / アップロードの中身検証 / ログイン総当たり / 代理ログイン口が無いこと / 別の Origin からの書込の拒否
// 構成: Cognito は scripts/fake-cognito.mjs の作り物(この中で立てる)、gembase は繋がない(設定は一時ファイル、トークンは見せかけ)。
// 副作用: 空きポートに一時サーバーを起こし、TEMP 配下に data と設定を作る。終了時に消す。本番データ・本物の Cognito・gembase には触れない。
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startFakeCognito } from './fake-cognito.mjs'

const DIR = join(tmpdir(), 'qc-verify-' + Date.now())
const DATA = join(DIR, 'data')
const PW = 'verify-pw-0001'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let lines = []
let pass = 0
let fail = 0
const ok = (label, cond, detail = '') => {
  cond ? pass++ : fail++
  const s = `${cond ? 'ok  ' : 'FAIL'}  ${label}${detail ? '  … ' + detail : ''}`
  console.log(s)
  lines.push(s)
}
const head = (s) => {
  console.log('\n' + s)
  lines.push('\n' + s)
}

/** OS に空きポートを選ばせる(固定のポートを使わない) */
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })

mkdirSync(DATA, { recursive: true })
const cognito = await startFakeCognito({
  users: [
    { username: 'alice', password: PW, groups: ['requester'] },
    { username: 'bob', password: PW, groups: ['requester'] },
    // 部屋を開けるのは管理者だけ(B2)。依頼者に見えない物(無い id の 404・部屋の作成)の検査は、管理者の cookie で行う
    { username: 'carol', password: PW, groups: ['inspection-admin'] }
  ]
})
const PORT = await freePort()
const BASE = `http://127.0.0.1:${PORT}`
const CONFIG = join(DIR, 'gembase.json')
writeFileSync(
  CONFIG,
  JSON.stringify({
    apiBase: 'https://gembase.invalid/api',
    recordUrl: 'https://gembase.invalid/#/intake/{id}',
    cognito: { region: cognito.region, userPoolId: cognito.userPoolId, clientId: cognito.clientId }
  })
)

// 周りの環境(QC_*・PORT)に左右されない起動用の環境
const env = { ...process.env }
for (const k of Object.keys(env)) if (k.startsWith('QC_') || k === 'PORT') delete env[k]
const srv = spawn('node', ['--import', 'tsx', 'server/src/index.ts'], {
  env: {
    ...env,
    PORT: String(PORT),
    QC_DATA_DIR: DATA,
    QC_GEMBASE_CONFIG: CONFIG,
    QC_GEMBASE_INTAKE_TOKEN: 'verify-intake-token-not-real',
    QC_GEMBASE_REQUEST_TOKEN: 'verify-request-token-not-real',
    QC_COGNITO_ENDPOINT: cognito.url,
    QC_COGNITO_JWKS_URI: cognito.jwksUri
  },
  stdio: ['ignore', 'pipe', 'pipe']
})
let srvLog = ''
srv.stdout.on('data', (d) => (srvLog += d))
srv.stderr.on('data', (d) => (srvLog += d))
const done = async (code) => {
  try {
    srv.kill()
  } catch {}
  try {
    await cognito.close()
  } catch {}
  await sleep(200)
  try {
    rmSync(DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
  process.exit(code)
}
process.on('uncaughtException', (e) => {
  console.error(e)
  void done(1)
})

for (let i = 0; ; i++) {
  if (i > 120) {
    console.error('起動せず\n' + srvLog)
    await done(1)
  }
  if (srv.exitCode !== null) {
    console.error('サーバーが先に終了した\n' + srvLog)
    await done(1)
  }
  try {
    if ((await fetch(`${BASE}/api/health`)).ok) break
  } catch {}
  await sleep(250)
}

/** 書込は Origin が公開 URL と同じときだけ通るので、ふつうの利用者の画面と同じ Origin を付ける */
const post = (path, body, headers = {}) =>
  fetch(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, ...headers }, body: JSON.stringify(body) })
const login = async (username, password) => post('/api/auth/login', { username, password })

// ---- ① CSP / セキュリティヘッダ -------------------------------------------
head('① セキュリティヘッダ')
{
  const r = await fetch(`${BASE}/api/health`)
  const csp = r.headers.get('content-security-policy') ?? ''
  ok('CSP が付いている', csp.length > 0)
  ok("script-src が 'self' のみ('unsafe-inline'/'unsafe-eval' 無し)", /script-src 'self'(;|$)/.test(csp) && !csp.includes('unsafe-'))
  ok("object-src 'none'", csp.includes("object-src 'none'"))
  ok("connect-src が 'self' のみ(ws: wss: を単独で許さない。同じ出所の WebSocket は 'self' に含まれる)", /connect-src 'self'(;|$)/.test(csp))
  ok("frame-ancestors 'self'", csp.includes("frame-ancestors 'self'"))
  ok('X-Content-Type-Options: nosniff', r.headers.get('x-content-type-options') === 'nosniff')
  ok('X-Frame-Options: SAMEORIGIN', r.headers.get('x-frame-options') === 'SAMEORIGIN')
  ok('Referrer-Policy: same-origin', r.headers.get('referrer-policy') === 'same-origin')
  ok('X-Powered-By を出さない', r.headers.get('x-powered-by') === null)
  ok('平文 HTTP では HSTS を付けない(到達不能を避ける)', r.headers.get('strict-transport-security') === null)
}

// ---- ② アップロード検証（SVG による蓄積型 XSS）-----------------------------
head('② アップロード検証')
const c1 = await login('alice', PW)
const cookie = (c1.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
ok('正しい資格情報でログインできる(作り物の Cognito)', c1.status === 200 && !!cookie, `status=${c1.status}`)
// 管理者(③ の遮断より前にログインしておく)
const c2 = await login('carol', PW)
const adminCookie = (c2.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ')
ok('管理者でもログインできる(作り物の Cognito)', c2.status === 200 && !!adminCookie, `status=${c2.status}`)
const put = (path, body, headers) => fetch(`${BASE}${path}`, { method: 'PUT', headers: { origin: BASE, ...headers }, body })
{
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>')
  const r = await put('/api/uploads/evil.svg', svg, { cookie, 'content-type': 'image/svg+xml' })
  ok('SVG のアップロードを 415 で拒否する', r.status === 415, `status=${r.status}`)
  // 依頼者は、自分が上げていない id(保存されていない id も同じ)を 403 で断られ、有無が分からない(B2)ので、保存の有無は管理者で見る
  const g = await fetch(`${BASE}/api/uploads/evil.svg`, { headers: { cookie: adminCookie } })
  ok('拒否した SVG は保存されていない(404。管理者で確かめる)', g.status === 404, `status=${g.status}`)

  const html = Buffer.from('<html><script>alert(1)</script></html>')
  const rh = await put('/api/uploads/x.html', html, { cookie, 'content-type': 'text/html' })
  ok('HTML のアップロードも拒否', rh.status === 415, `status=${rh.status}`)

  // 最も強い迂回: 拡張子 .png かつ Content-Type: image/png と偽った SVG
  const r2 = await put('/api/uploads/fake.png', svg, { cookie, 'content-type': 'image/png' })
  ok('拡張子も Content-Type も png に偽装した SVG を、中身で拒否', r2.status === 415, `status=${r2.status}`)

  // Content-Type を付けない送信も通さない
  const rn = await put('/api/uploads/noct.png', svg, { cookie })
  ok('Content-Type 無しの送信も通さない', rn.status === 400 || rn.status === 415, `status=${rn.status}`)

  // 正しい PNG は通る（1x1 の最小 PNG）
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const r3 = await put('/api/uploads/ok.png', png, { cookie, 'content-type': 'image/png' })
  ok('正しい PNG は受け入れる', r3.status === 200, `status=${r3.status}`)
  const g3 = await fetch(`${BASE}/api/uploads/ok.png`, { headers: { cookie } })
  ok('配信の Content-Type は中身から決まる(image/png)', g3.headers.get('content-type')?.startsWith('image/png') === true, g3.headers.get('content-type') ?? '')
  ok("配信レスポンスに default-src 'none' の CSP", (g3.headers.get('content-security-policy') ?? '').includes("default-src 'none'"))
  ok('未ログインではアップロードを取得できない(401)', (await fetch(`${BASE}/api/uploads/ok.png`)).status === 401)
  ok('未ログインではアップロードできない(401)', (await put('/api/uploads/z.png', png, {})).status === 401)
}

// ---- ③ ログイン試行回数の制限 ---------------------------------------------
head('③ ログイン試行回数の制限')
{
  let blockedAt = 0
  let retryAfter = ''
  for (let i = 1; i <= 12; i++) {
    const r = await login('alice', 'wrong-password')
    if (r.status === 429) { blockedAt = i; retryAfter = r.headers.get('retry-after') ?? ''; break }
  }
  ok('総当たりが 429 で止まる', blockedAt > 0, `${blockedAt} 回目で遮断`)
  ok('Retry-After を返す', /^\d+$/.test(retryAfter), `Retry-After=${retryAfter}s`)
  const after = await login('alice', PW)
  ok('遮断中は正しいパスワードでも通さない', after.status === 429, `status=${after.status}`)

  // 失敗の数は利用者ごと。この構成(前段なし)では全員が 127.0.0.1 なので、IP は鍵にしない
  const other = await login('bob', PW)
  ok('ほかの利用者は巻き込まれない(失敗の数は利用者ごと)', other.status === 200, `status=${other.status}`)

  // 名前を変えながらの当てずっぽうは、全体の合計(100 回)で止まる。ここまでの失敗は alice の 8 回
  let allBlockedAt = 0
  for (let i = 1; i <= 120; i++) {
    const r = await login(`guess-${i}`, 'wrong-password')
    if (r.status === 429) { allBlockedAt = i; break }
  }
  ok('利用者名を変えながらの総当たりも、全体の上限で止まる', allBlockedAt === 93, `名前を変えて ${allBlockedAt} 回目で遮断(失敗の合計 100 回)`)
}

// ---- ④ 代理ログインの口が無いこと -------------------------------------------
head('④ 代理ログイン')
{
  const r = await post('/api/auth/embed', { key: 'guess', name: 'x', role: 'admin' })
  ok('/api/auth/embed は無い(404)。共有鍵での代理ログインはできない', r.status === 404, `status=${r.status}`)
}

// ---- ⑤ 別の Origin からの書込 ---------------------------------------------
head('⑤ 別の Origin からの書込')
{
  // ③の遮断が解けないので、ログインは別の経路で作り直さず、②のセッション(cookie)をそのまま使う。
  // 部屋の作成は管理者だけ(B2)なので、依頼者の cookie では Origin 以前に役割で 403 になってしまう。Origin の検査だけを見るため、管理者の cookie で行う
  const evil = await post('/api/rooms', { name: 'evil' }, { cookie: adminCookie, origin: 'http://evil.test' })
  ok('別の Origin の POST は 403', evil.status === 403, `status=${evil.status}`)
  const sameHostOtherPort = await post('/api/rooms', { name: 'evil' }, { cookie: adminCookie, origin: `http://127.0.0.1:${PORT + 1}` })
  ok('同じ端末の別ポートの頁からの POST も 403', sameHostOtherPort.status === 403, `status=${sameHostOtherPort.status}`)
  const noOrigin = await fetch(`${BASE}/api/rooms`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: adminCookie }, body: JSON.stringify({ name: 'evil' }) })
  ok('Origin の無い POST も 403', noOrigin.status === 403, `status=${noOrigin.status}`)
  const loginFromElsewhere = await post('/api/auth/login', { username: 'alice', password: PW }, { origin: 'http://evil.test' })
  ok('別の Origin からのログインも 403', loginFromElsewhere.status === 403, `status=${loginFromElsewhere.status}`)
  const good = await post('/api/rooms', { name: 'verify' }, { cookie: adminCookie })
  ok('同じ Origin の POST は通る(検査が効いているだけで、道は生きている)', good.status === 201, `status=${good.status}`)
}

head(`結果: ${pass} 件成功 / ${fail} 件失敗`)
await done(fail === 0 ? 0 : 1)
