// セキュリティ対策が実際に効くことを、攻撃側の動きで検証する（社内セキュリティ審査への証跡）。
// 使い方: npm run test:security
// 検証するもの: セキュリティヘッダ / アップロードの中身検証 / ログイン総当たり / 埋め込み鍵の総当たり
// 副作用: PORT=3111 に一時サーバーを起こし、TEMP 配下に data を作る。終了時に消す。本番データには触れない。
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const PORT = 3111
const BASE = `http://127.0.0.1:${PORT}`
const DATA = join(tmpdir(), 'qc-verify-' + Date.now())
const USERS = join(DATA, 'users.json')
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

mkdirSync(DATA, { recursive: true })
spawnSync('node', ['scripts/add-user.mjs', 'alice', PW, 'member'], { env: { ...process.env, QC_USERS_FILE: USERS }, stdio: 'ignore' })

const srv = spawn('node', ['--import', 'tsx', 'server/src/index.ts'], {
  env: { ...process.env, PORT: String(PORT), QC_DATA_DIR: DATA, QC_USERS_FILE: USERS, QC_EMBED_KEY: 'embed-key-1234567890' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let srvLog = ''
srv.stdout.on('data', (d) => (srvLog += d))
srv.stderr.on('data', (d) => (srvLog += d))
const done = (code) => { try { srv.kill() } catch {} ; try { rmSync(DATA, { recursive: true, force: true }) } catch {} ; process.exit(code) }
process.on('uncaughtException', (e) => { console.error(e); done(1) })

for (let i = 0; ; i++) {
  if (i > 120) { console.error('起動せず\n' + srvLog); done(1) }
  try { if ((await fetch(`${BASE}/api/auth/mode`)).ok) break } catch {}
  await sleep(250)
}

const login = async (name, password) =>
  fetch(`${BASE}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, password }) })

// ---- ① CSP / セキュリティヘッダ -------------------------------------------
head('① セキュリティヘッダ')
{
  const r = await fetch(`${BASE}/api/auth/mode`)
  const csp = r.headers.get('content-security-policy') ?? ''
  ok('CSP が付いている', csp.length > 0)
  ok("script-src が 'self' のみ('unsafe-inline'/'unsafe-eval' 無し)", /script-src 'self'(;|$)/.test(csp) && !csp.includes('unsafe-'))
  ok("object-src 'none'", csp.includes("object-src 'none'"))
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
ok('正しい資格情報でログインできる', c1.status === 200 && !!cookie)
{
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>')
  const r = await fetch(`${BASE}/api/uploads/evil.svg`, { method: 'PUT', headers: { cookie, 'content-type': 'image/svg+xml' }, body: svg })
  ok('SVG のアップロードを 415 で拒否する', r.status === 415, `status=${r.status}`)
  const g = await fetch(`${BASE}/api/uploads/evil.svg`, { headers: { cookie } })
  ok('拒否した SVG は保存されていない(404)', g.status === 404, `status=${g.status}`)

  const html = Buffer.from('<html><script>alert(1)</script></html>')
  const rh = await fetch(`${BASE}/api/uploads/x.html`, { method: 'PUT', headers: { cookie, 'content-type': 'text/html' }, body: html })
  ok('HTML のアップロードも拒否', rh.status === 415, `status=${rh.status}`)

  // 最も強い迂回: 拡張子 .png かつ Content-Type: image/png と偽った SVG
  const r2 = await fetch(`${BASE}/api/uploads/fake.png`, { method: 'PUT', headers: { cookie, 'content-type': 'image/png' }, body: svg })
  ok('拡張子も Content-Type も png に偽装した SVG を、中身で拒否', r2.status === 415, `status=${r2.status}`)

  // Content-Type を付けない送信も通さない
  const rn = await fetch(`${BASE}/api/uploads/noct.png`, { method: 'PUT', headers: { cookie }, body: svg })
  ok('Content-Type 無しの送信も通さない', rn.status === 400 || rn.status === 415, `status=${rn.status}`)

  // 正しい PNG は通る（1x1 の最小 PNG）
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const r3 = await fetch(`${BASE}/api/uploads/ok.png`, { method: 'PUT', headers: { cookie, 'content-type': 'image/png' }, body: png })
  ok('正しい PNG は受け入れる', r3.status === 200, `status=${r3.status}`)
  const g3 = await fetch(`${BASE}/api/uploads/ok.png`, { headers: { cookie } })
  ok('配信の Content-Type は中身から決まる(image/png)', g3.headers.get('content-type')?.startsWith('image/png') === true, g3.headers.get('content-type') ?? '')
  ok("配信レスポンスに default-src 'none' の CSP", (g3.headers.get('content-security-policy') ?? '').includes("default-src 'none'"))
  ok('未ログインではアップロードを取得できない(401)', (await fetch(`${BASE}/api/uploads/ok.png`)).status === 401)
  ok('未ログインではアップロードできない(401)', (await fetch(`${BASE}/api/uploads/z.png`, { method: 'PUT', body: png })).status === 401)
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

  // 別アカウントは巻き込まれない…わけではない(同一 IP も数えているため)ことの明示
  const other = await login('bob', 'whatever')
  ok('同一 IP からの他アカウント試行も遮断される(IP 単位の防御が効いている)', other.status === 429, `status=${other.status}`)
}

// ---- ④ 埋め込み鍵の総当たり ------------------------------------------------
head('④ 埋め込み鍵の総当たり')
{
  let blockedAt = 0
  for (let i = 1; i <= 8; i++) {
    const r = await fetch(`${BASE}/api/auth/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'guess-' + i, name: 'x', role: 'member' }),
    })
    if (r.status === 429) { blockedAt = i; break }
  }
  ok('埋め込み鍵の総当たりも 429 で止まる', blockedAt > 0, `${blockedAt} 回目で遮断`)
}

head(`結果: ${pass} 件成功 / ${fail} 件失敗`)
done(fail === 0 ? 0 : 1)
