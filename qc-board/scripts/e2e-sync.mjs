// 2 つのブラウザで同じボードを開き、同期・編集・図面紐付け・一覧・gembase との連携・権限を確認する。
// 前提: `npm run build` 済み。ボードのサーバーはこのスクリプトが起動・停止する。
// 相手役は作り物: Cognito は scripts/fake-cognito.mjs、gembase は scripts/fake-gembase.mjs(どちらも 127.0.0.1 の空きポートで立つ)。
// 部屋(ボード)を開けるのは管理者だけ(B2・0.17.1): 板を使う A・B・操作者は管理者、依頼者(requester1・2)は依頼フォームだけ。
// 依頼者の経路(部屋の一覧が出ない・部屋を開く入口の 403・フォームの一巡・自分のカードと添付だけ読める)は、「依頼者(B2)」の節で別に検査する。
// 本物の Cognito・gembase には触れない。一時フォルダ(データ・設定・バックアップ)は終了時に消える(画面の写真は SHOT_DIR を指定したときだけ残る)。
// 時間: gembase からの読み戻しと送り直しは QC_GEMBASE_PULL_SEC / QC_GEMBASE_RETRY_SEC で 2 秒に縮める(変更の送信の 2 秒のまとめ待ちは固定)。
// ポート: ボードも作り物も OS が選んだ空きポート(固定の値は台帳に無く、ほかのサーバーや同時に流した E2E と取り合う)。ボードの公開 URL(Origin の検査に使う)は、起動前に決めたそのポートから作る。
import { spawn, spawnSync } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { WebSocket } from 'ws'
import { startFakeCognito } from './fake-cognito.mjs'
import { startFakeGembase } from './fake-gembase.mjs'

const PW = 'e2e-pw-0001'
// ボード用トークンと依頼用トークン(見せかけ。作り物の gembase がこの 2 つだけを受ける)
const INTAKE_TOKEN = 'e2e-intake-token-not-real'
const REQUEST_TOKEN = 'e2e-request-token-not-real'
const NO_RE = /^\d{8}-\d{3}$/

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const osPort = () =>
  new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
  })
const PORT = await osPort()
const BASE = `http://127.0.0.1:${PORT}`

const root = mkdtempSync(join(process.env.SCRATCH_DIR ?? tmpdir(), 'qc-e2e-'))
const dataDir = join(root, 'data')
const shotDir = process.env.SHOT_DIR ?? join(root, 'shots')
mkdirSync(dataDir, { recursive: true })
mkdirSync(shotDir, { recursive: true })

/** 条件が成り立つまで待つ(固定の待ちではなく、DOM・作り物の状態を見て)。切れたら、最後の値を添えて落ちる */
const waitFor = async (fn, ms = 20000, what = '') => {
  const t0 = Date.now()
  let last
  for (;;) {
    try {
      const v = await fn()
      if (v) return v
      last = v
    } catch (e) {
      last = e
    }
    if (Date.now() - t0 > ms) throw new Error(`timeout${what ? `: ${what}` : ''} (最後の値: ${last instanceof Error ? last.message : JSON.stringify(last)})`)
    await sleep(150)
  }
}

/**
 * 「起きないこと」を確かめる。ok() が window ms の間ずっと成り立つ(途中で一度でも崩れたら false)。
 * 固定の待ちのあとに 1 回だけ数えると、途中で起きて戻った物を見落とす。window は、見張る相手の固定の待ち(送信の 2 秒のまとめ)より長く取る
 */
const holds = async (ok, ms) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (!(await ok())) return false
    await sleep(100)
  }
  return ok()
}

/**
 * 「起きないこと」を確かめる。gembase からの読み戻し(GET)が n 回届く間(= 巡回が回ってサーバーが動いた間)、ok() が成り立ち続ける。
 * サーバーの動き(n 回)と、最低 minMs の経過の両方を条件にする。途中で崩れたら false、20 秒たっても届かなければ落ちる
 */
const holdsAcrossPulls = async (g, ok, n = 4, minMs = 2600) => {
  const gets = () => g.calls.filter((x) => x.method === 'GET').length
  const base = gets()
  const t0 = Date.now()
  // 読み戻しが n 回届き、かつ minMs(送信のまとめ待ち 2 秒より長い)が過ぎるまで。GET が立て続けに届いても、早すぎる判定にしない
  while (gets() < base + n || Date.now() - t0 < minMs) {
    if (!(await ok())) return false
    if (Date.now() - t0 > 20000) throw new Error(`timeout: 読み戻しが ${n} 回届かない`)
    await sleep(100)
  }
  return ok()
}
// Konva の当たり判定用キャンバスは次の描画フレームで更新されるので、evaluate で図形を変えた直後のマウス操作の前に待つ
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
const checks = []
const ok = (label, cond) => {
  checks.push(label)
  console.log(`[e2e] ${cond ? 'ok ' : 'NG '} ${label}`)
  if (!cond) throw new Error(`failed: ${label}`)
}
const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10)
const jstDay = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10).replaceAll('-', '')

let fakeCognito = null
let fakeGembase = null
let server = null
let browser = null
let serverLog = ''
/** open() で開いたページ。落ちたときに画面の写真を残す */
const livePages = []
/**
 * 終わり方を 1 行ずつ残す(③-A181。終了コードだけが残る失敗を、あとから調べられるように)。
 * 入れるのは、どの子か・終了コード・シグナル・このスクリプトが止めを頼んだか、だけ(トークン・パスワード・環境変数の値は入れない)
 */
const endLine = (text) => {
  try {
    writeSync(1, `[e2e] end: ${text}\n`)
  } catch {
    /* 出力先が閉じていても、終わり方は変えない */
  }
}
const childText = (name, code, signal, asked) => `child=${name} exit=${code} signal=${signal} asked-to-stop=${asked ? 'yes' : 'no'}`
const stopAsked = new WeakSet()
let browserStopAsked = false
let serverStarts = 0
/** 今(最後に起こした)サーバーの様子。動いていれば exit も signal も null */
const serverText = () => (server ? childText(`server#${serverStarts}`, server.exitCode, server.signalCode, stopAsked.has(server)) : 'child=server not-started')
process.on('uncaughtExceptionMonitor', (e) => endLine(`script failing (uncaught ${e?.name ?? typeof e}) ${serverText()}`))
process.on('exit', (code) => endLine(`script exit=${code} ${serverText()}`))
const killServer = () => {
  if (!server || server.exitCode !== null) return
  stopAsked.add(server)
  if (process.platform === 'win32') {
    // 子孫プロセスまで含めて終了する(ポートを握ったまま孤児化しない)
    const r = spawnSync('taskkill', ['/pid', String(server.pid), '/t', '/f'])
    endLine(childText('taskkill', r.status, r.signal, false))
  } else {
    server.kill('SIGKILL')
  }
}
process.on('SIGINT', () => {
  killServer()
  process.exit(130)
})

let exitCode = 1
try {
  // ---- 作り物の Cognito と gembase、ボードのサーバー ---------------------------------
  const c = (fakeCognito = await startFakeCognito({
    users: [
      { username: 'admin1', password: PW, groups: ['inspection-admin'] },
      { username: 'admin2', password: PW, groups: ['gembase-admin'] },
      { username: 'admin3', password: PW, groups: ['inspection-admin'] },
      { username: 'requester1', password: PW, groups: ['requester'] },
      { username: 'requester2', password: PW, groups: ['requester'] },
      { username: 'nogroup1', password: PW, groups: [] }
    ]
  }))
  const g = (fakeGembase = await startFakeGembase({
    tokens: {
      [INTAKE_TOKEN]: { label: 'board', apps: ['intake'] },
      [REQUEST_TOKEN]: { label: 'request-view', apps: ['request'], write: false }
    }
  }))
  const configPath = join(root, 'gembase.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      apiBase: g.url,
      recordUrl: `${g.url}/app/intake/{id}`,
      cognito: { region: c.region, userPoolId: c.userPoolId, clientId: c.clientId }
    })
  )
  // 周りの環境(QC_*・PORT)に左右されない起動用の環境
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('QC_') || k === 'PORT') delete env[k]
  const startServer = async () => {
    server = spawn(process.execPath, ['--import', 'tsx', 'server/src/index.ts'], {
      env: {
        ...env,
        PORT: String(PORT),
        QC_PUBLIC_URL: BASE,
        QC_DATA_DIR: dataDir,
        QC_GEMBASE_CONFIG: configPath,
        QC_GEMBASE_INTAKE_TOKEN: INTAKE_TOKEN,
        QC_GEMBASE_REQUEST_TOKEN: REQUEST_TOKEN,
        QC_COGNITO_ENDPOINT: c.url,
        QC_COGNITO_JWKS_URI: c.jwksUri,
        QC_GEMBASE_PULL_SEC: '2',
        QC_GEMBASE_RETRY_SEC: '2',
        QC_BACKUP_DIR: join(root, 'backups'),
        QC_BACKUP_INTERVAL_HOURS: '0'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const child = server
    const number = ++serverStarts
    child.on('exit', (code, signal) => endLine(childText(`server#${number}`, code, signal, stopAsked.has(child))))
    const onServerOutput = (d) => {
      serverLog += d
      process.stdout.write(`[server] ${d}`)
    }
    server.stdout.on('data', onServerOutput)
    server.stderr.on('data', onServerOutput)
    for (let i = 0; ; i++) {
      if (server.exitCode !== null) throw new Error(`サーバーが先に終了した(code ${server.exitCode})`)
      if (i > 160) throw new Error('サーバーが起動しない')
      try {
        if ((await fetch(`${BASE}/api/health`)).ok) break
      } catch {}
      await sleep(250)
    }
  }
  await startServer()

  // 書込は Origin が公開 URL と同じときだけ通るので、ふつうの利用者の画面と同じ Origin を付ける
  const api = (path, { method = 'GET', cookie, body } = {}) =>
    fetch(`${BASE}${path}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(method === 'GET' ? {} : { origin: BASE }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const loginCookie = async (username, password = PW) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username, password } })
    if (!r.ok) throw new Error(`login ${username} failed (${r.status})`)
    return r.headers.getSetCookie()[0].split(';')[0]
  }
  const cookieOf = async (page) => (await page.context().cookies()).map((x) => `${x.name}=${x.value}`).join('; ')
  const signIn = async (page, username, password = PW) => {
    await page.goto(`${BASE}/`)
    await page.fill('input[autocomplete="username"]', username)
    await page.fill('input[type="password"]', password)
    await page.click('button[type="submit"]')
  }

  // CHROMIUM_PATH が無ければ `npx playwright-core install chromium` で入れたブラウザを使う
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] })
  // playwright はブラウザの終了コードを渡さないので、切れたことと、こちらが閉じたのかだけ残す
  browser.on('disconnected', () => endLine(childText('browser', 'unknown', 'unknown', browserStopAsked)))
  const open = async (username, { viewport = { width: 1400, height: 900 }, hasTouch = false } = {}) => {
    const ctx = await browser.newContext({ viewport, hasTouch })
    const page = await ctx.newPage()
    page.on('pageerror', (e) => console.log(`[${username}] pageerror`, e.message))
    // CSP で止められた接続・読み込みは、ブラウザが「Content Security Policy」を含む文をコンソールに出す(connect-src が WebSocket を止めていないことの証拠)
    page.on('console', (m) => {
      if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text())
    })
    livePages.push(page)
    await signIn(page, username)
    await page.waitForSelector('.rooms button')
    await page.click('.rooms button >> nth=0')
    await page.waitForFunction(() => !!window.__qcEditor)
    await page.waitForFunction(() => document.querySelector('.dot--online') !== null)
    return page
  }
  // カード 1 枚の今の欄の値(図形の id で引く。ボードから外れた物も含む)
  const cardField = (page, id, key) => page.evaluate(([i, k]) => window.__qcEditor.getShape(i)?.[k] ?? null, [id, key])
  const intakeOf = (id) => g.intakes().find((r) => r.id === id) ?? null
  const rowOf = (rec) => g.valueOf(rec, 'items')?.[0]?.value ?? {}
  const itemValue = (rec, code) => rowOf(rec)[code]?.value
  const lastCall = (pred) => [...g.calls].reverse().find(pred)

  // ---- ログイン(作り物の Cognito)-----------------------------------------------------
  {
    ok('未ログインの /api/rooms は 401', (await api('/api/rooms')).status === 401)
    ok('未ログインの /api/auth/me は 401', (await api('/api/auth/me')).status === 401)
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await page.goto(`${BASE}/`)
    await page.waitForSelector('input[autocomplete="username"]')
    ok('ログイン画面に「gembase と同じアカウント」の案内が出る', /gembase と同じアカウント/.test(await page.textContent('.landing__lead')))
    // 間違ったパスワード
    await signIn(page, 'requester1', 'wrong-password')
    await page.waitForSelector('.error')
    ok('誤パスワードはエラー表示(ユーザー名またはパスワードが違います)', /ユーザー名またはパスワードが違います/.test(await page.textContent('.error')))
    // グループの無い人(Cognito では通るが、このボードを使う権限が無い)
    await signIn(page, 'nogroup1')
    await page.waitForFunction(() => /権限がありません/.test(document.querySelector('.error')?.textContent ?? ''))
    ok('グループの無い利用者は「この図面ボードを使う権限がありません」で断られる', true)
    ok('断られた人にはセッションが出来ない(Cookie 無し、/api/auth/me は 401)', (await ctx.cookies()).length === 0 && (await api('/api/auth/me', { cookie: await cookieOf(page) })).status === 401)
    await ctx.close()
    const roleOf = async (u) => (await (await api('/api/auth/me', { cookie: await loginCookie(u) })).json()).role
    const roles = [await roleOf('requester1'), await roleOf('admin1'), await roleOf('admin2'), await roleOf('admin3')]
    ok(`グループから役割が決まる(requester=member で管理者ではない / inspection-admin・gembase-admin=admin): ${roles}`, roles.join() === 'member,admin,admin,admin' && roles[0] !== 'admin')
  }

  const cspViolations = []
  const a = await open('admin1')
  const b = await open('admin2')
  const roomId = (await (await api('/api/rooms', { cookie: await cookieOf(a) })).json())[0].id
  ok('既定のボード名は ボード1', (await a.textContent('.app__title')) === 'ボード1')

  // ---- 依頼カード: 足りない物は 下書き、そろうと gembase に受付ができて受付番号が付く ------------
  // A が依頼カードを置く(工事名などが無い) → B に届く
  await a.evaluate(() => {
    window.__qcEditor.createShape({ type: 'request-card', x: 100, y: 100, partNo: 'Z9-M0001', lot: 'L1', qty: '3' })
  })
  ok('A→B カード同期', await waitFor(() => b.evaluate(() => window.__qcEditor.getShapes().some((s) => s.type === 'request-card' && s.partNo === 'Z9-M0001'))))
  ok("CSP の connect-src は 'self' だけ(ws: wss: を単独で許さない)でも、Chromium で WebSocket が繋がり同期する(CSP 違反の表示も無い)", /connect-src 'self'(;|$)/.test((await api('/')).headers.get('content-security-policy') ?? '') && cspViolations.length === 0)
  const c1 = await a.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'request-card').id)
  ok('項目が足りないカードは 下書き になり、番号は付かず gembase にも送られない', await waitFor(() => b.evaluate((id) => { const k = window.__qcEditor.getShape(id); return k.syncState === '下書き' && k.no === '' && /工事名/.test(k.syncError) }, c1)) && g.intakes().length === 0)

  // B がペンで描く → A に届く(自作キャンバスの描画同期)
  await b.evaluate(() => {
    window.__qcEditor.createShape({ type: 'draw', x: 50, y: 300, w: 100, h: 40, points: [0, 0, 30, 20, 60, 5, 100, 40] })
  })
  ok('B→A ペン描画同期', await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().some((s) => s.type === 'draw' && s.points.length === 8))))

  // A がサイドバーで足りない項目を入れる → 全部そろった時点で A の権限で gembase に受付ができる
  await a.evaluate((id) => window.__qcEditor.select(id), c1)
  await a.waitForSelector('[data-testid="card-editor"]')
  await a.waitForTimeout(400) // 取り消し単位(300ms)を分けるため
  const field = (f) => `[data-testid="card-editor"] [data-field="${f}"]`
  const dueC1 = isoDay(30)
  const dayBefore = jstDay()
  await a.fill(field('dept'), '部門A')
  await a.fill(field('requester'), 'admin1')
  await a.fill(field('project'), '試験工事')
  await a.fill(field('dueDate'), dueC1)
  ok('A サイドバー編集 → B 同期(足りない物は 下書きのまま)', await waitFor(() => b.evaluate(() => window.__qcEditor.getShapes().some((s) => s.type === 'request-card' && s.project === '試験工事' && s.dept === '部門A'))))
  await a.selectOption(field('inspMethod'), '外観') // 最後の必須項目
  // ボードで作ったカードは、そろっても送らずに止まる(「gembase へ送る」を押すまで)
  ok('そろってもボードで作ったカードは 下書き のまま止まり、「gembase へ送る」の案内が出る', await waitFor(() => a.evaluate((id) => { const k = window.__qcEditor.getShape(id); return k.syncState === '下書き' && k.sendHeld === true && /gembase へ送る/.test(k.syncError) }, c1)))
  // 受付に紐付いたカードがまだ無く、読み戻しも動かないので、サーバーの動きでは測れない。送信のまとめ待ち(2 秒)を越えて、途中も見張る
  ok('押すまでは gembase に受付ができない(送信の POST も出ない)', await holds(() => g.intakes().length === 0 && !g.calls.some((x) => x.method === 'POST'), 2600))
  await b.evaluate((id) => window.__qcEditor.select(id), c1)
  ok('B(管理者)の画面にも「gembase へ送る」が出る(選んだとき)', await waitFor(async () => (await b.locator('[data-testid="send-gembase"]').count()) === 1))
  await b.evaluate(() => window.__qcEditor.selectNone())
  await a.click('[data-testid="send-gembase"]')
  const no1 = await waitFor(() => a.evaluate((id) => window.__qcEditor.getShape(id)?.no || null, c1), 20000, '受付番号')
  const dayAfter = jstDay()
  ok(`gembase が受付番号を付ける: YYYYMMDD-NNN (${no1})`, NO_RE.test(no1) && [dayBefore, dayAfter].includes(no1.slice(0, 8)))
  ok('受付番号は B のカードにも届く', await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id)?.no, c1).then((v) => v === no1)))
  const in1 = g.intakes()[0]
  ok('作り物の gembase の受付は 1 件だけ(番号が一致)', g.intakes().length === 1 && in1.receiptNo === no1 && g.valueOf(in1, 'receipt_no') === no1)
  ok(
    '受付の中身: 工事名・依頼者・部門・納期(日本時間)・品番・検査方法・ロット・数量、source=board、intake_state=確定',
    g.valueOf(in1, 'project') === '試験工事' &&
      g.valueOf(in1, 'requester_name') === 'admin1' &&
      g.valueOf(in1, 'requester_dept') === '部門A' &&
      g.valueOf(in1, 'desired_at') === `${dueC1}T00:00:00+09:00` &&
      itemValue(in1, 'target_id') === 'Z9-M0001' &&
      itemValue(in1, 'insp_method') === '外観' &&
      itemValue(in1, 'lot') === 'L1' &&
      itemValue(in1, 'qty') === '3' &&
      g.valueOf(in1, 'source') === 'board' &&
      g.valueOf(in1, 'intake_state') === '確定'
  )
  ok('送ったあとは「gembase へ送る」が消える', await waitFor(async () => (await a.locator('[data-testid="send-gembase"]').count()) === 0))
  ok('受付を作ったのは押した本人のアクセストークン(created_by=admin1。ボード用トークンではない)', g.valueOf(in1, 'created_by') === 'admin1' && lastCall((x) => x.method === 'POST')?.who === 'bearer:admin1')
  ok('受付の board_url はこのカードへのリンク(ボードの公開 URL + /b/<ボード>?card=<カード>)', g.valueOf(in1, 'board_url') === `${BASE}/b/${roomId}?card=${c1}`)
  ok(
    'カードは受付に紐付く(gembaseId=受付の $id、状態=受付・確定、同期済み)',
    await waitFor(() => a.evaluate(([id, gid]) => { const k = window.__qcEditor.getShape(id); return k.gembaseId === gid && k.status === '受付' && k.intakeState === '確定' && k.syncState === '' && k.syncError === '' }, [c1, in1.id]))
  )
  ok('「gembase で開く」が設定の URL の {id} を受付の $id にしたリンクになる', await waitFor(async () => (await a.locator('[data-testid="open-gembase"]').getAttribute('href')) === `${g.url}/app/intake/${in1.id}`))

  // 机の URL: 机が作る形(pdfdesk://open?page_key=<符号化した頁キー>)だけがリンクになる。ボードだけの欄なので gembase には送らない
  const deskGood = 'pdfdesk://open?page_key=Z9-N10-1.pdf%23p001%2343878f9d85f31217'
  await a.fill(field('deskUrl'), 'https://example.test/desk')
  ok('机の URL が机の形でなければ(http(s) でも)リンクにせず、その旨を出す', await waitFor(async () => (await a.locator('[data-testid="desk-url-invalid"]').count()) === 1 && (await a.locator('[data-testid="open-desk"]').count()) === 0))
  await a.fill(field('deskUrl'), deskGood)
  ok('机の形の URL なら「机で開く」のリンクになる(href はそのまま、新しい頁は開かない)', await waitFor(async () => (await a.locator('[data-testid="open-desk"]').getAttribute('href')) === deskGood && (await a.locator('[data-testid="open-desk"]').getAttribute('target')) === null && (await a.locator('[data-testid="desk-url-invalid"]').count()) === 0))
  // 送る前の 2 秒まとめと巡回が過ぎる間、ボードだけの欄は gembase に送られず、更新待ち にもならないことを見張る
  ok('机の URL(ボードだけの欄)を直しても、カードは 更新待ち にならず、gembase の受付の版も進まない', await holdsAcrossPulls(g, async () => (await a.evaluate((id) => window.__qcEditor.getShape(id).syncState, c1)) === '' && intakeOf(in1.id).revision === '1'))

  // 直した欄が gembase の受付に届く(2 秒まとめて、本人のトークンで)
  await a.waitForTimeout(400) // 取り消し単位(300ms)を分けるため
  await a.fill(field('lot'), 'L-EDITED')
  ok('カードを直すと、まず 更新待ち になる(2 秒まとめてから送る)', await waitFor(() => a.evaluate((id) => window.__qcEditor.getShape(id).syncState === '更新待ち', c1)))
  ok('A サイドバー編集 → B 同期', await waitFor(() => b.evaluate(() => window.__qcEditor.getShapes().some((s) => s.type === 'request-card' && s.lot === 'L-EDITED'))))
  ok('直した欄が gembase の受付に届く(ロット=L-EDITED、本人の PUT、版が進む)', await waitFor(() => itemValue(intakeOf(in1.id), 'lot') === 'L-EDITED' && g.valueOf(intakeOf(in1.id), 'updated_by') === 'admin1' && intakeOf(in1.id).revision === '2'))
  ok('送れたら 更新待ち は消え、カードの版が受付の版に合う', await waitFor(() => a.evaluate(([id, rev]) => { const k = window.__qcEditor.getShape(id); return k.syncState === '' && k.gembaseRevision === rev }, [c1, intakeOf(in1.id).revision])))

  // 取り消し: A が Ctrl+Z するとロットが戻り、Ctrl+Shift+Z でやり直す
  await a.click('.board')
  await a.keyboard.press('Control+z')
  ok('Ctrl+Z で自分の編集が戻る', await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().some((s) => s.type === 'request-card' && s.lot !== 'L-EDITED'))))
  ok('取り消した値(ロット=L1)が gembase の受付に届く(本人の PUT、版が進む)', await waitFor(() => itemValue(intakeOf(in1.id), 'lot') === 'L1' && intakeOf(in1.id).revision === '3'))
  await a.keyboard.press('Control+Shift+z')
  ok('Ctrl+Shift+Z でやり直し', await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().some((s) => s.type === 'request-card' && s.lot === 'L-EDITED'))))
  ok('やり直した値で、受付も落ち着く(ロット=L-EDITED が届き版が進む、同期済み)', await waitFor(async () => itemValue(intakeOf(in1.id), 'lot') === 'L-EDITED' && intakeOf(in1.id).revision === '4' && (await a.evaluate((id) => window.__qcEditor.getShape(id).syncState === '', c1))))

  // スナップ・矢印の吸着・描画中のリアルタイム表示
  {
    const board = await a.locator('.board').boundingBox()
    const pt = (x, y) => [board.x + x, board.y + y]
    await a.evaluate(() => {
      const ed = window.__qcEditor
      ed.selectNone()
      ed.setCamera({ x: 0, y: 0, scale: 1 })
      ed.createShape({ id: 's_rectA', type: 'rect', x: 400, y: 420, w: 120, h: 80 })
      ed.createShape({ id: 's_rectB', type: 'rect', x: 700, y: 445, w: 120, h: 80 })
    })
    await a.waitForTimeout(200)
    // B を A の左端から 5px ずれた位置へドラッグ → 左端が揃う(x=400)
    await a.mouse.move(...pt(760, 485))
    await a.mouse.down()
    await a.mouse.move(...pt(700, 485), { steps: 6 })
    await a.mouse.move(...pt(465, 485), { steps: 6 })
    await a.mouse.up()
    const rb = await a.evaluate(() => window.__qcEditor.getShape('s_rectB'))
    ok(`スナップで左端が揃う (x=${rb.x})`, rb.x === 400)
    await a.evaluate(() => window.__qcEditor.updateShape('s_rectB', { x: 700, y: 445 }))

    // 矢印ツールで A の中から B の中へドラッグ → 両端が吸着し、外周まで引かれる
    await a.evaluate(() => window.__qcEditor.setTool('arrow'))
    await settle(a)
    await a.mouse.move(...pt(460, 460))
    await a.mouse.down()
    await a.mouse.move(...pt(760, 485), { steps: 8 })
    await a.mouse.up()
    const arrow = await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'arrow' && s.startBind && s.endBind) || null))
    ok(`矢印が両端の図形に吸着 (${arrow.startBind.id} → ${arrow.endBind.id})`, arrow.startBind.id === 's_rectA' && arrow.endBind.id === 's_rectB' && arrow.x >= 520 && arrow.x <= 527 && arrow.x + arrow.dx >= 693 && arrow.x + arrow.dx <= 700)
    // 吸着先を動かすと矢印が追従(B 側でも同じ)
    await a.evaluate(() => window.__qcEditor.updateShape('s_rectB', { x: 700, y: 600 }))
    const moved = await waitFor(() => b.evaluate((id) => { const s = window.__qcEditor.getShape(id); return s && s.y + s.dy > 560 ? s : null }, arrow.id))
    ok('吸着先を動かすと矢印の終点が追従(相手の画面でも)', moved.y + moved.dy >= 594 && moved.y + moved.dy <= 640)
    // 吸着先を消すと吸着が外れる(矢印は残る)
    await a.evaluate(() => window.__qcEditor.deleteShapes(['s_rectB']))
    const unbound = await waitFor(() => a.evaluate((id) => { const s = window.__qcEditor.getShape(id); return s && s.endBind === null ? s : null }, arrow.id))
    ok('吸着先を削除すると吸着が外れる', !!unbound && unbound.startBind?.id === 's_rectA')
    await a.evaluate(() => window.__qcEditor.setTool('select'))

    // B がペンで描いている途中の線が A に見える
    const boardB = await b.locator('.board').boundingBox()
    await b.evaluate(() => { window.__qcEditor.setCamera({ x: 0, y: 0, scale: 1 }); window.__qcEditor.setTool('draw') })
    await settle(b)
    await b.mouse.move(boardB.x + 200, boardB.y + 300)
    await b.mouse.down()
    await b.mouse.move(boardB.x + 300, boardB.y + 350, { steps: 10 })
    await b.mouse.move(boardB.x + 400, boardB.y + 300, { steps: 10 })
    const live = await waitFor(() => a.evaluate(() => window.__qcEditor.getCollaborators().find((c) => c.draft && c.draft.type === 'draw')?.draft || null))
    ok(`描画途中の線が相手に見える (${live.points.length / 2} 点)`, live.points.length >= 8)
    await b.mouse.up()
    ok('書き終えると途中表示が消え、確定した線が届く', await waitFor(() => a.evaluate(() => !window.__qcEditor.getCollaborators().some((c) => c.draft) && window.__qcEditor.getShapes().filter((s) => s.type === 'draw').length >= 2)))
    await b.evaluate(() => window.__qcEditor.setTool('select'))
  }

  // 他人の選択範囲・文字装飾・グループ/ロック・複数ページ・コメント
  {
    // 他人の選択範囲
    await b.evaluate(() => window.__qcEditor.select('s_rectA'))
    ok('相手の選択範囲が在席情報で届く', await waitFor(() => a.evaluate(() => window.__qcEditor.getCollaborators().some((c) => c.selection.includes('s_rectA')))))
    await b.evaluate(() => window.__qcEditor.selectNone())

    // 文字装飾
    await a.evaluate(() => {
      const ed = window.__qcEditor
      ed.createShape({ id: 's_text1', type: 'text', x: 100, y: 700, w: 200, h: 28, text: '装飾テスト' })
      ed.select('s_text1')
    })
    await a.waitForSelector('[data-testid="text-style"]')
    await a.click('[data-style="bold"]')
    await a.click('[data-style="underline"]')
    await a.click('[data-align="center"]')
    await a.click('[data-font-size="24"]')
    ok('太字・下線・中央揃え・サイズが相手に同期', await waitFor(() => b.evaluate(() => { const t = window.__qcEditor.getShape('s_text1'); return t && t.bold && t.underline && !t.italic && t.align === 'center' && t.fontSize === 24 })))

    // グループ化
    await a.evaluate(() => {
      const ed = window.__qcEditor
      ed.createShape({ id: 's_rectC', type: 'rect', x: 400, y: 700, w: 80, h: 60 })
      ed.select(['s_rectA', 's_rectC'])
    })
    await a.click('[data-testid="group"]')
    ok('グループ化で同じ groupId が付く', await waitFor(() => a.evaluate(() => { const ed = window.__qcEditor; const g = ed.getShape('s_rectA').groupId; return !!g && ed.getShape('s_rectC').groupId === g })))
    await a.evaluate(() => window.__qcEditor.select('s_rectC'))
    ok('グループの一員を選ぶと全体が選ばれる', (await a.evaluate(() => window.__qcEditor.getSnapshot().selection.length)) === 2)
    await a.click('.board', { position: { x: 5, y: 5 } })
    await a.evaluate(() => window.__qcEditor.select('s_rectC'))
    await a.keyboard.press('Control+Shift+g')
    ok('Ctrl+Shift+G でグループ解除', await waitFor(() => a.evaluate(() => window.__qcEditor.getShape('s_rectA').groupId === null && window.__qcEditor.getShape('s_rectC').groupId === null)))

    // ロック
    await a.evaluate(() => window.__qcEditor.select('s_rectC'))
    await a.click('[data-testid="lock"]')
    ok('ロックが相手に同期', await waitFor(() => b.evaluate(() => window.__qcEditor.getShape('s_rectC').locked === true)))
    await a.evaluate(() => { const ed = window.__qcEditor; ed.updateShape('s_rectC', { x: 999 }); ed.deleteShapes(['s_rectC']) })
    // 目印の図形が B に届けば、その前に出した移動・削除の更新も(出ていれば)B に届いている
    await a.evaluate(() => window.__qcEditor.createShape({ id: 's_barrierC', type: 'rect', x: 1400, y: 1400, w: 20, h: 20 }))
    await waitFor(() => b.evaluate(() => !!window.__qcEditor.getShape('s_barrierC')), 20000, '目印の図形が B に届く')
    const lockedC = await a.evaluate(() => window.__qcEditor.getShape('s_rectC'))
    const lockedCB = await b.evaluate(() => window.__qcEditor.getShape('s_rectC'))
    await a.evaluate(() => window.__qcEditor.deleteShapes(['s_barrierC']))
    ok('ロック中は移動も削除もされない', lockedC && lockedC.x === 400 && lockedCB && lockedCB.x === 400)
    await a.evaluate(() => window.__qcEditor.select('s_rectC'))
    await a.keyboard.press('Control+l')
    ok('Ctrl+L でロック解除', await waitFor(() => a.evaluate(() => window.__qcEditor.getShape('s_rectC').locked === false)))
    await a.evaluate(() => window.__qcEditor.deleteShapes(['s_rectC']))

    // 複数ページ
    await a.click('[data-testid="page-add"]')
    const pageId = await waitFor(() => a.evaluate(() => { const s = window.__qcEditor.getSnapshot(); return s.pages.length === 2 && s.currentPage !== 'p1' ? s.currentPage : null }))
    await a.evaluate(() => window.__qcEditor.createShape({ id: 's_note_p2', type: 'note', x: 100, y: 100, text: '2 ページ目' }))
    ok('新しいページの図形は 1 ページ目に出ない', await a.evaluate(() => { const ed = window.__qcEditor; ed.setPage('p1'); const hidden = !ed.getShapes().some((s) => s.id === 's_note_p2'); const all = ed.getSnapshot().allShapes.some((s) => s.id === 's_note_p2'); return hidden && all }))
    ok('相手にもページが同期される', await waitFor(() => b.evaluate((id) => window.__qcEditor.getSnapshot().pages.some((p) => p.id === id), pageId)))
    await b.evaluate((id) => window.__qcEditor.setPage(id), pageId)
    ok('相手がページを切り替えると図形が見える', await waitFor(() => b.evaluate(() => window.__qcEditor.getShapes().some((s) => s.id === 's_note_p2'))))
    ok('ページバーに相手の人数が出る', await waitFor(async () => (await a.locator(`[data-page="${pageId}"] .page-tab__peers`).textContent()) === '1'))
    await a.evaluate((id) => window.__qcEditor.renamePage(id, '図面レビュー'), pageId)
    ok('ページ名の変更が同期', await waitFor(() => b.evaluate((id) => window.__qcEditor.getSnapshot().pages.find((p) => p.id === id)?.name === '図面レビュー', pageId)))
    ok('図形があるページは削除できない', (await a.evaluate((id) => window.__qcEditor.deletePage(id), pageId)) === false)
    await b.evaluate(() => { window.__qcEditor.deleteShapes(['s_note_p2']); window.__qcEditor.setPage('p1') })
    await waitFor(() => a.evaluate(() => !window.__qcEditor.getSnapshot().allShapes.some((s) => s.id === 's_note_p2')))
    ok('空になったページは削除できる', (await a.evaluate((id) => window.__qcEditor.deletePage(id), pageId)) === true && (await waitFor(() => b.evaluate(() => window.__qcEditor.getSnapshot().pages.length === 1 ? 1 : null))) === 1)

    // コメント
    const board = await a.locator('.board').boundingBox()
    const pt = (x, y) => [board.x + x, board.y + y]
    await a.evaluate(() => { const ed = window.__qcEditor; ed.setCamera({ x: 0, y: 0, scale: 1 }); ed.setTool('comment') })
    await settle(a)
    await a.mouse.click(...pt(460, 460))
    await a.waitForSelector('[data-testid="comment-pop"]')
    await a.fill('[data-testid="comment-input"]', 'この寸法を確認してください')
    await a.click('[data-testid="comment-submit"]')
    const cm = await waitFor(() => b.evaluate(() => window.__qcEditor.getSnapshot().comments[0] || null))
    ok('コメントが図形に付いて相手に届く', cm.shapeId === 's_rectA' && cm.text === 'この寸法を確認してください' && cm.author === 'admin1')
    await b.evaluate((id) => window.__qcEditor.replyComment(id, '確認しました'), cm.id)
    ok('返信が届く', await waitFor(() => a.evaluate((id) => window.__qcEditor.getSnapshot().comments.find((c) => c.id === id)?.replies.length === 1, cm.id)))
    // ピンをクリックしてスレッドを開く
    const pin = await a.evaluate(() => { const ed = window.__qcEditor; const s = ed.getShape('s_rectA'); return ed.pageToScreen({ x: s.x + s.w, y: s.y }) })
    await settle(a)
    await a.mouse.click(board.x + pin.x, board.y + pin.y)
    await a.waitForSelector('[data-testid="comment-list"]')
    ok('ピンをクリックするとスレッドが開く(2 件)', (await a.locator('[data-testid="comment-list"] li').count()) === 2)
    await a.click('[data-testid="comment-resolve"]')
    ok('解決したコメントは同期される', await waitFor(() => b.evaluate((id) => window.__qcEditor.getSnapshot().comments.find((c) => c.id === id)?.resolved === true, cm.id)))
    await a.keyboard.press('Escape')
  }

  // コピー/貼り付け・右クリックメニュー・整列・重なり順・微調整・直線/線種/矢頭/図形の種類/ラベル・PNG・検索・追従
  {
    const board = await a.locator('.board').boundingBox()
    const pt = (x, y) => [board.x + x, board.y + y]
    await a.evaluate(() => { const ed = window.__qcEditor; ed.selectNone(); ed.setCamera({ x: 0, y: 0, scale: 1 }) })
    const rectsBefore = await a.evaluate(() => window.__qcEditor.getShapes().filter((s) => s.type === 'rect').length)
    await settle(a)
    // 右クリック → コピー、空き地で右クリック → 貼り付け
    await a.mouse.click(...pt(460, 460), { button: 'right' })
    await a.waitForSelector('[data-testid="context-menu"]')
    await a.click('[data-testid="menu-copy"]')
    await a.mouse.click(...pt(900, 520), { button: 'right' })
    await a.waitForSelector('[data-testid="context-menu"]')
    await a.click('[data-testid="menu-paste"]')
    const pasted = await waitFor(() => a.evaluate((n) => { const rs = window.__qcEditor.getShapes().filter((s) => s.type === 'rect'); return rs.length === n + 1 ? rs[rs.length - 1] : null }, rectsBefore))
    ok(`右クリックのコピー→貼り付けで複製される(貼り付け位置の中心 x=${Math.round(pasted.x + pasted.w / 2)})`, Math.abs(pasted.x + pasted.w / 2 - 900) < 2 && Math.abs(pasted.y + pasted.h / 2 - 520) < 2 && pasted.id !== 's_rectA')
    ok('貼り付けた図形は相手にも届く', await waitFor(() => b.evaluate((id) => !!window.__qcEditor.getShape(id), pasted.id)))

    // 整列・等間隔
    await a.evaluate(() => {
      const ed = window.__qcEditor
      ed.createShape({ id: 's_al1', type: 'rect', x: 100, y: 480, w: 60, h: 40 })
      ed.createShape({ id: 's_al2', type: 'rect', x: 300, y: 510, w: 60, h: 40 })
      ed.createShape({ id: 's_al3', type: 'rect', x: 380, y: 540, w: 60, h: 40 })
      ed.select(['s_al1', 's_al2', 's_al3'])
    })
    await a.waitForSelector('[data-testid="align-row"]')
    await a.click('[data-align-how="top"]')
    ok('上揃え', await waitFor(() => a.evaluate(() => ['s_al1', 's_al2', 's_al3'].every((id) => window.__qcEditor.getShape(id).y === 480))))
    await a.click('[data-distribute="x"]')
    ok('左右に等間隔', await waitFor(() => a.evaluate(() => { const [p, q, r] = ['s_al1', 's_al2', 's_al3'].map((id) => window.__qcEditor.getShape(id)); return Math.abs((q.x - (p.x + p.w)) - (r.x - (q.x + q.w))) < 0.5 })))

    // 重なり順と微調整
    await a.evaluate(() => window.__qcEditor.select('s_al1'))
    await a.click('.board', { position: { x: 5, y: 5 } })
    await a.evaluate(() => window.__qcEditor.select('s_al1'))
    await a.keyboard.press('Control+Shift+]')
    ok('Ctrl+Shift+] で最前面へ', await waitFor(() => a.evaluate(() => { const ss = window.__qcEditor.getShapes(); return ss[ss.length - 1].id === 's_al1' })))
    await a.keyboard.press('Control+Shift+[')
    ok('Ctrl+Shift+[ で最背面へ', await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes()[0].id === 's_al1')))
    const x0 = await a.evaluate(() => window.__qcEditor.getShape('s_al1').x)
    await a.keyboard.press('Shift+ArrowRight')
    await a.keyboard.press('ArrowDown')
    ok('矢印キーで微調整(Shift で 10px)', await waitFor(() => a.evaluate((x0) => { const s = window.__qcEditor.getShape('s_al1'); return s.x === x0 + 10 && s.y === 481 }, x0)))

    // 直線ツール・線種・矢頭・図形の種類
    await a.evaluate(() => window.__qcEditor.setTool('line'))
    await settle(a)
    await a.mouse.move(...pt(600, 300))
    await a.mouse.down()
    await a.mouse.move(...pt(800, 380), { steps: 5 })
    await a.mouse.up()
    const line = await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'arrow' && !s.headEnd && !s.headStart) || null))
    ok('直線ツールで矢頭なしの線', !!line)
    await a.evaluate((id) => window.__qcEditor.select(id), line.id)
    await a.waitForSelector('[data-testid="dash-row"]')
    await a.click('[data-dash="dashed"]')
    await a.click('[data-heads="both"]')
    ok('破線・両端矢頭が相手に同期', await waitFor(() => b.evaluate((id) => { const s = window.__qcEditor.getShape(id); return s.dash === 'dashed' && s.headStart && s.headEnd }, line.id)))
    await a.evaluate(() => window.__qcEditor.select('s_al2'))
    await a.waitForSelector('[data-testid="kind-row"]')
    await a.click('[data-kind="diamond"]')
    ok('図形の種類をひし形に', await waitFor(() => b.evaluate(() => window.__qcEditor.getShape('s_al2').kind === 'diamond')))

    // ラベル(ダブルクリックで編集)
    const al2 = await a.evaluate(() => window.__qcEditor.getShape('s_al2'))
    await a.evaluate(() => window.__qcEditor.selectNone())
    await settle(a)
    await a.mouse.dblclick(...pt(al2.x + al2.w / 2, al2.y + al2.h / 2))
    await a.waitForSelector('[data-testid="text-editor"]')
    await a.keyboard.type('判定')
    await a.keyboard.press('Escape')
    ok('図形内ラベルが相手に同期', await waitFor(() => b.evaluate(() => window.__qcEditor.getShape('s_al2').label === '判定')))

    // PNG 書き出し
    const [dl] = await Promise.all([a.waitForEvent('download'), a.evaluate(() => window.__qcExport('page'))])
    const pngHead = readFileSync(await dl.path()).subarray(0, 8).toString('hex')
    // ヘッドレス Chromium は日本語ファイル名を "download" にするため、中身(PNG シグネチャ)で判定
    ok(`ページを PNG 保存 (${statSync(await dl.path()).size} bytes)`, pngHead === '89504e470d0a1a0a' && statSync(await dl.path()).size > 2000)

    // 検索
    await a.click('.board', { position: { x: 5, y: 5 } })
    await a.keyboard.press('Control+f')
    await a.waitForSelector('[data-testid="find-bar"]')
    await a.fill('[data-testid="find-input"]', 'Z9-M0001')
    ok('検索の件数', (await waitFor(async () => { const t = await a.locator('[data-testid="find-count"]').textContent(); return /1 \/ 1/.test(t) ? t : null })) !== null)
    await a.keyboard.press('Enter')
    ok('Enter で該当図形へ移動・選択', await waitFor(() => a.evaluate(() => { const ed = window.__qcEditor; const sel = ed.getSelectedShapes(); return sel.length === 1 && sel[0].partNo === 'Z9-M0001' })))
    await a.keyboard.press('Escape')

    // 追従
    await b.evaluate(() => window.__qcEditor.setCamera({ x: -300, y: -200, scale: 1.5 }))
    await a.click('[data-testid="peers-btn"]')
    await a.click('[data-testid="follow-admin2"]')
    ok('相手の画面に追従(倍率が一致)', await waitFor(() => a.evaluate(() => { const c = window.__qcEditor.getSnapshot().camera; return Math.abs(c.scale - 1.5) < 0.01 && window.__qcEditor.getSnapshot().following !== null })))
    await a.waitForSelector('[data-testid="follow-banner"]')
    await b.evaluate(() => window.__qcEditor.setCamera({ x: 0, y: 0, scale: 0.8 }))
    ok('相手が動くと追従して変わる', await waitFor(() => a.evaluate(() => Math.abs(window.__qcEditor.getSnapshot().camera.scale - 0.8) < 0.01)))
    await settle(a)
    await a.mouse.move(...pt(700, 400))
    await a.mouse.wheel(0, 100)
    ok('自分で操作すると追従が解除される', await waitFor(() => a.evaluate(() => window.__qcEditor.getSnapshot().following === null)))
    await a.evaluate(() => { const ed = window.__qcEditor; ed.setCamera({ x: 0, y: 0, scale: 1 }); ed.selectNone() })
    await b.evaluate(() => window.__qcEditor.setCamera({ x: 0, y: 0, scale: 1 }))
  }

  // 区画・ミニマップ・版の履歴・雛形
  {
    const board = await a.locator('.board').boundingBox()
    const pt = (x, y) => [board.x + x, board.y + y]
    await a.evaluate(() => { const ed = window.__qcEditor; ed.selectNone(); ed.setCamera({ x: 0, y: 0, scale: 1 }); ed.setTool('frame') })
    await settle(a)
    await a.mouse.move(...pt(160, 60))
    await a.mouse.down()
    await a.mouse.move(...pt(700, 560), { steps: 5 })
    await a.mouse.up()
    const frame = await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'frame') || null))
    ok(`区画ツールで区画を作成 (${frame.w}x${frame.h})`, frame.w >= 500 && frame.h >= 450)
    ok('区画は最背面に置かれる', await a.evaluate(() => window.__qcEditor.getShapes()[0].type === 'frame'))
    // 区画の中の図形は一緒に動く: rectA(400,420) は区画内、pasted rect は区画外
    const beforeA = await a.evaluate(() => window.__qcEditor.getShape('s_rectA'))
    const outside = await a.evaluate((f) => window.__qcEditor.getShapes().filter((s) => s.type === 'rect' && !(s.x >= f.x && s.y >= f.y && s.x + s.w <= f.x + f.w && s.y + s.h <= f.y + f.h)).map((s) => [s.id, s.x, s.y]), frame)
    await a.evaluate(() => window.__qcEditor.setTool('select'))
    // 見出し帯をドラッグ(区画の左上 -30px の帯)
    await settle(a)
    await a.mouse.move(...pt(frame.x + 30, frame.y - 15))
    await a.mouse.down()
    await a.mouse.move(...pt(frame.x + 130, frame.y + 35), { steps: 6 })
    await a.mouse.up()
    const afterA = await waitFor(() => a.evaluate((x) => { const s = window.__qcEditor.getShape('s_rectA'); return s.x !== x ? s : null }, beforeA.x))
    ok(`区画を動かすと中の図形も動く (rectA ${beforeA.x}→${afterA.x})`, Math.abs(afterA.x - beforeA.x - 100) < 12 && Math.abs(afterA.y - beforeA.y - 50) < 12)
    ok('区画の外の図形は動かない', await a.evaluate((o) => o.every(([id, x, y]) => { const s = window.__qcEditor.getShape(id); return !s || (s.x === x && s.y === y) }), outside))
    ok('区画は相手にも届く', await waitFor(() => b.evaluate((id) => !!window.__qcEditor.getShape(id), frame.id)))
    await a.evaluate((id) => { const ed = window.__qcEditor; ed.updateShape(id, { title: '検査エリア' }) }, frame.id)

    // ミニマップ: クリックで表示位置が動く
    await a.waitForSelector('[data-testid="minimap"]')
    const cam0 = await a.evaluate(() => window.__qcEditor.getSnapshot().camera)
    const mm = await a.locator('[data-testid="minimap"]').boundingBox()
    await settle(a)
    await a.mouse.click(mm.x + 20, mm.y + 20)
    const cam1 = await a.evaluate(() => window.__qcEditor.getSnapshot().camera)
    ok('ミニマップのクリックで表示位置が変わる', cam1.x !== cam0.x || cam1.y !== cam0.y)
    await a.evaluate(() => window.__qcEditor.setCamera({ x: 0, y: 0, scale: 1 }))

    // 版の履歴: 保存 → 変更 → 復元で戻る(相手にも反映)
    await a.click('[data-testid="versions-btn"]')
    await a.waitForSelector('[data-testid="versions-pop"]')
    await a.fill('[data-testid="version-name"]', '区画作成後')
    await a.click('[data-testid="version-save"]')
    ok('版を保存', (await waitFor(async () => { const n = await a.locator('[data-testid="version-row"]').count(); return n >= 1 ? n : null })) >= 1)
    const countBefore = await a.evaluate(() => window.__qcEditor.getSnapshot().allShapes.length)
    await a.evaluate(() => { const ed = window.__qcEditor; ed.createShape({ id: 's_tmp1', type: 'note', x: 900, y: 100, text: '復元で消える' }); ed.deleteShapes(['s_al1']) })
    await waitFor(() => b.evaluate(() => !!window.__qcEditor.getShape('s_tmp1') && !window.__qcEditor.getShape('s_al1')))
    a.once('dialog', (d) => d.accept())
    await a.click('[data-testid="version-restore"] >> nth=0')
    ok('復元で保存時の状態に戻る(追加した図形が消え、消した図形が戻る)', await waitFor(() => a.evaluate((n) => { const ed = window.__qcEditor; return !ed.getShape('s_tmp1') && !!ed.getShape('s_al1') && ed.getSnapshot().allShapes.length === n }, countBefore)))
    ok('復元は相手にも反映', await waitFor(() => b.evaluate(() => !window.__qcEditor.getShape('s_tmp1') && !!window.__qcEditor.getShape('s_al1'))))
    ok('復元前の状態も自動で版に残る', (await waitFor(async () => { const t = await a.locator('[data-testid="versions-pop"]').textContent(); return /復元前の自動保存/.test(t) ? t : null })) !== null)
    await a.keyboard.press('Escape')
    await a.click('[data-testid="versions-btn"]')

    // 雛形: なぜなぜ分析を挿入
    const n0 = await a.evaluate(() => window.__qcEditor.getShapes().length)
    await a.click('[data-testid="tpl-btn"]')
    await a.click('[data-tpl="why5"]')
    const added = await waitFor(() => a.evaluate((n0) => { const n = window.__qcEditor.getShapes().length - n0; return n >= 16 ? n : null }, n0))
    ok(`雛形「なぜなぜ分析」を挿入 (${added} 図形)`, added === 16)
    ok('雛形の矢印は付箋に吸着済み', await a.evaluate(() => { const sel = window.__qcEditor.getSelectedShapes(); const arrows = sel.filter((s) => s.type === 'arrow'); return arrows.length === 7 && arrows.every((a) => a.startBind && a.endBind && Math.hypot(a.dx, a.dy) > 10) }))
    ok('雛形は相手にも届く', await waitFor(() => b.evaluate((n) => window.__qcEditor.getShapes().length >= n, n0 + 16)))
    await a.evaluate(() => { const ed = window.__qcEditor; ed.deleteShapes(ed.getSnapshot().selection); ed.setCamera({ x: 0, y: 0, scale: 1 }) })
    await a.click('[data-testid="tpl-btn"]')
    await a.click('[data-tpl="4m"]')
    ok('雛形「4M」の区画は最背面に入る', await waitFor(() => a.evaluate(() => { const ss = window.__qcEditor.getShapes(); const frames = ss.filter((s) => s.type === 'frame' && /Man|Machine|Material|Method/.test(s.title)); return frames.length === 4 && frames.every((f) => ss.indexOf(f) < 6) })))
    await a.evaluate(() => { const ed = window.__qcEditor; ed.deleteShapes(ed.getSnapshot().selection); ed.setCamera({ x: 0, y: 0, scale: 1 }); ed.selectNone() })
  }

  // 表・レーザーポインター・自作の雛形
  {
    const board = await a.locator('.board').boundingBox()
    const pt = (x, y) => [board.x + x, board.y + y]
    await a.evaluate(() => { const ed = window.__qcEditor; ed.selectNone(); ed.setCamera({ x: 0, y: 0, scale: 1 }) })
    // 表ツールでクリック → 3x3 の表ができ、選択された状態で select ツールに戻る
    await a.keyboard.press('b')
    await settle(a)
    await a.mouse.click(...pt(850, 300))
    const table = await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'table') || null))
    ok(`表ツールで表を作成 (${table.cells.length}x${table.colWidths.length})`, table.cells.length === 3 && table.colWidths.length === 3 && table.w === table.colWidths.reduce((x, y) => x + y, 0))
    ok('表の作成後は選択ツールに戻り表が選ばれている', await a.evaluate((id) => { const s = window.__qcEditor.getSnapshot(); return s.tool === 'select' && s.selection.length === 1 && s.selection[0] === id }, table.id))
    // 左上セルをダブルクリック → 入力 → Tab で隣のセルへ
    await settle(a)
    await a.mouse.dblclick(...pt(table.x + 20, table.y + 15))
    await a.waitForFunction(() => { const t = document.querySelector('[data-testid="text-editor"]'); return !!t && document.activeElement === t && t.value === '項目' })
    ok('セルのダブルクリックで編集が始まる(既存の文字が全選択される)', await a.evaluate(() => { const c = window.__qcEditor.getSnapshot().editingCell; const t = document.querySelector('[data-testid="text-editor"]'); return !!c && c.r === 0 && c.c === 0 && t.selectionStart === 0 && t.selectionEnd === 2 }))
    await a.keyboard.type('寸法')
    await a.keyboard.press('Tab')
    await a.waitForFunction(() => { const t = document.querySelector('[data-testid="text-editor"]'); return !!t && document.activeElement === t && t.value === '基準' && t.selectionEnd === 2 })
    ok('Tab で隣のセルへ移る', await a.evaluate(() => { const c = window.__qcEditor.getSnapshot().editingCell; return !!c && c.r === 0 && c.c === 1 }))
    await a.keyboard.type('±0.1')
    await a.keyboard.press('Enter')
    ok('セルの文字が保存される(既存の文字は置き換わる)', await a.evaluate((id) => { const t = window.__qcEditor.getShape(id); return t.cells[0][0] === '寸法' && t.cells[0][1] === '±0.1' && t.cells[0][2] === '結果' }, table.id))
    ok('表は相手にも同じ内容で届く', await waitFor(() => b.evaluate((id) => { const t = window.__qcEditor.getShape(id); return !!t && t.cells[0][0] === '寸法' && t.cells[0][1] === '±0.1' }, table.id)))
    // 行・列の追加/削除(スタイルパネル)
    await a.evaluate((id) => window.__qcEditor.select(id), table.id)
    await a.waitForSelector('[data-testid="table-row"]')
    await a.click('[data-table="row+"]')
    await a.click('[data-table="col+"]')
    ok('行+ 列+ で 4x4 になり大きさも追従', await a.evaluate((id) => { const t = window.__qcEditor.getShape(id); return t.cells.length === 4 && t.colWidths.length === 4 && t.cells.every((r) => r.length === 4) && t.h === t.rowHeights.reduce((x, y) => x + y, 0) }, table.id))
    await a.click('[data-table="col-"]')
    ok('列− で 4x3 に戻り文字は残る', await a.evaluate((id) => { const t = window.__qcEditor.getShape(id); return t.colWidths.length === 3 && t.cells[0][0] === '寸法' }, table.id))
    ok('行・列の変更が相手にも届く', await waitFor(() => b.evaluate((id) => { const t = window.__qcEditor.getShape(id); return !!t && t.cells.length === 4 && t.colWidths.length === 3 }, table.id)))
    await a.evaluate(() => window.__qcEditor.selectNone())

    // レーザーポインター: A がなぞると B の awareness に軌跡が届き、図形は増えない
    const nBefore = await a.evaluate(() => window.__qcEditor.getSnapshot().allShapes.length)
    await a.keyboard.press('p')
    await settle(a)
    await a.mouse.move(...pt(500, 300))
    await a.mouse.down()
    await a.mouse.move(...pt(600, 350), { steps: 8 })
    await a.mouse.move(...pt(700, 300), { steps: 8 })
    const trail = await waitFor(() => b.evaluate(() => { const c = window.__qcEditor.getSnapshot().collaborators.find((c) => c.laser && c.laser.points.length >= 4); return c ? c.laser.points.length : null }))
    ok(`レーザーの軌跡が相手に届く (${trail} 点)`, trail >= 4)
    await a.mouse.up()
    ok('レーザーは図形を作らない', (await a.evaluate(() => window.__qcEditor.getSnapshot().allShapes.length)) === nBefore)
    ok('レーザーを離すと軌跡が消える', await waitFor(() => b.evaluate(() => window.__qcEditor.getSnapshot().collaborators.every((c) => !c.laser))))
    await a.keyboard.press('v')

    // 自作の雛形: 付箋 2 枚を選んで右クリック → 名前を付けて保存 → 雛形メニューから挿入 → 削除
    await a.evaluate(() => { const ed = window.__qcEditor; ed.createShape({ id: 's_tp1', type: 'note', x: 450, y: 80, text: '受入' }); ed.createShape({ id: 's_tp2', type: 'note', x: 640, y: 80, text: '判定' }); ed.select(['s_tp1', 's_tp2']) })
    a.once('dialog', (d) => d.accept('受入手順'))
    await settle(a)
    await a.mouse.move(...pt(470, 100))
    await a.mouse.down({ button: 'right' })
    await a.mouse.up({ button: 'right' })
    await a.waitForSelector('[data-testid="context-menu"]')
    await a.click('[data-testid="menu-save-template"]')
    const tplList = await waitFor(async () => { const r = await fetch(`${BASE}/api/templates`, { headers: { cookie: await cookieOf(a) } }); const j = await r.json(); return j.length ? j : null })
    ok(`雛形をサーバーに保存 (${tplList[0].name}, ${tplList[0].shapes.length} 図形, 作成者 ${tplList[0].by})`, tplList.length === 1 && tplList[0].name === '受入手順' && tplList[0].shapes.length === 2 && tplList[0].by === 'admin1')
    ok('雛形の図形は相対座標に直されている', tplList[0].shapes.some((s) => s.x === 0 && s.y === 0))
    await a.evaluate(() => { const ed = window.__qcEditor; ed.deleteShapes(['s_tp1', 's_tp2']); ed.selectNone() })
    // B(別の人)の雛形メニューにも出て挿入できる
    const nb = await b.evaluate(() => window.__qcEditor.getShapes().length)
    await b.click('[data-testid="tpl-btn"]')
    await b.waitForSelector('[data-tpl-custom]')
    ok('自作の雛形が相手のメニューにも出る', (await b.locator('[data-tpl-custom]').count()) === 1)
    await b.click('[data-tpl-custom]')
    ok('自作の雛形を挿入すると 2 図形が増える', await waitFor(() => b.evaluate((n) => window.__qcEditor.getShapes().length === n + 2, nb)))
    ok('挿入した図形は選択され新しい id を持つ', await b.evaluate(() => { const sel = window.__qcEditor.getSelectedShapes(); return sel.length === 2 && sel.every((s) => s.type === 'note' && !['s_tp1', 's_tp2'].includes(s.id)) }))
    await b.evaluate(() => { const ed = window.__qcEditor; ed.deleteShapes(ed.getSnapshot().selection) })
    // 依頼者は雛形を消せない(403。雛形の API は管理者だけ・B2。管理者は他人の雛形も消せるので、「他人は消せない」は成り立たない) / 本人は画面から削除できる
    const del = await api(`/api/templates/${tplList[0].id}`, { method: 'DELETE', cookie: await loginCookie('requester1') })
    ok('依頼者は(他人が作った)雛形を削除できない(403)で、雛形は残る', del.status === 403 && (await (await api('/api/templates', { cookie: await cookieOf(a) })).json()).length === 1)
    a.once('dialog', (d) => d.accept())
    await a.click('[data-testid="tpl-btn"]')
    await a.waitForSelector('[data-tpl-delete]')
    await a.click('[data-tpl-delete]')
    ok('本人は雛形を削除できる', await waitFor(async () => ((await a.locator('[data-tpl-custom]').count()) === 0 ? true : null)))
    await a.keyboard.press('Escape')
    ok('Esc で雛形メニューが閉じる', await waitFor(async () => ((await a.locator('[data-testid="tpl-pop"]').count()) === 0 ? true : null)))
    await a.evaluate(() => { const ed = window.__qcEditor; ed.setCamera({ x: 0, y: 0, scale: 1 }); ed.selectNone() })
  }
  // B が一覧の「+ 依頼」で作成 → 依頼者と日付が入る(項目が足りないので 下書き。gembase の受付は増えない)
  await b.click('[data-testid="sheet-add"]')
  ok('+ 依頼 で依頼者・依頼日が自動記録', await waitFor(() => b.evaluate(() => window.__qcEditor.getShapes().some((s) => s.type === 'request-card' && s.requester === 'admin2' && /^\d{4}-\d{2}-\d{2}$/.test(s.requestedAt)))))
  const c2 = await b.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'request-card' && s.requester === 'admin2').id)
  ok('+ 依頼 のカードも 下書き で、gembase の受付は増えない', (await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id).syncState === '下書き', c2))) && g.intakes().length === 1)

  // 一覧(スプレッドシート): 2 行、セル編集が B に同期、検索で絞り込み
  ok('A の一覧に 2 行', (await waitFor(async () => ((await a.locator('[data-testid="sheet-row"]').count()) >= 2 ? 2 : null))) === 2)
  ok(
    '受付番号・状態・同期の列は入力欄ではない(読み取り専用)で、受付番号が出る',
    (await a.locator('[data-testid="sheet-row"] td[data-col="no"] :is(input,select), [data-testid="sheet-row"] td[data-col="status"] :is(input,select), [data-testid="sheet-row"] td[data-col="syncState"] :is(input,select)').count()) === 0 &&
      (await a.locator('[data-testid="sheet-row"] td[data-col="no"]').allTextContents()).includes(no1)
  )
  const partIx = await a.evaluate(() => [...document.querySelectorAll('[data-testid="sheet-row"] input[data-col="partNo"]')].findIndex((i) => i.value === 'Z9-M0001'))
  await a.locator('[data-testid="sheet-row"] input[data-col="partNo"]').nth(partIx).fill('SHEET-EDIT')
  ok('一覧セル編集 → B 同期', await waitFor(() => b.evaluate(() => window.__qcEditor.getShapes().some((s) => s.type === 'request-card' && s.partNo === 'SHEET-EDIT'))))
  ok('一覧セル編集(受付済みのカード)は gembase の受付の品番にも届く', await waitFor(() => itemValue(intakeOf(in1.id), 'target_id') === 'SHEET-EDIT'))
  await a.fill('[data-testid="sheet-search"]', 'SHEET-EDIT')
  ok('検索で 1 行に絞り込み', (await waitFor(async () => ((await a.locator('[data-testid="sheet-row"]').count()) === 1 ? 1 : null))) === 1)
  await a.fill('[data-testid="sheet-search"]', '')

  // 一覧: キーボード移動・一括変更・納期超過の強調・集計
  {
    await a.locator('[data-testid="sheet-row"] input[data-col="lot"]').first().focus()
    await a.keyboard.press('ArrowDown')
    const focusedRow = await a.evaluate(() => { const el = document.activeElement; return el?.dataset?.col === 'lot' ? Array.from(document.querySelectorAll('[data-testid="sheet-row"]')).indexOf(el.closest('tr')) : -1 })
    ok('↓ キーで同じ列の次の行へ移動', focusedRow === 1)
    await a.keyboard.press('ArrowUp')
    ok('↑ キーで戻る', (await a.evaluate(() => Array.from(document.querySelectorAll('[data-testid="sheet-row"]')).indexOf(document.activeElement.closest('tr')))) === 0)
    await a.keyboard.press('Escape')

    // 範囲選択 → コピー(タブ区切り)→ 貼り付け(複数行 / 範囲埋め / 日付の正規化)
    const clip = (page, type, text) => page.evaluate(([type, text]) => { const dt = new DataTransfer(); if (text) dt.setData('text/plain', text); const ev = new ClipboardEvent(type, { clipboardData: dt, bubbles: true, cancelable: true }); document.activeElement.dispatchEvent(ev); return { text: dt.getData('text/plain'), prevented: ev.defaultPrevented } }, [type, text])
    await a.locator('[data-testid="sheet-row"] input[data-col="partNo"]').first().focus()
    await a.keyboard.press('Shift+ArrowDown')
    await a.keyboard.press('Shift+ArrowRight')
    ok('Shift+矢印で 2 行 × 2 列の範囲', (await a.locator('td[data-range="true"]').count()) === 4)
    const copied = await clip(a, 'copy')
    ok(`Ctrl+C で範囲がタブ区切りになる (${copied.text.replace(/\t/g, '⇥').replace(/\n/g, '⏎')})`, copied.prevented && copied.text.split('\n').length === 2 && copied.text.split('\n').every((l) => l.split('\t').length === 2) && copied.text.includes('SHEET-EDIT'))
    await a.locator('[data-testid="sheet-row"] input[data-col="assignee"]').first().focus()
    const pasted = await clip(a, 'paste', '担当A\n担当B')
    ok('複数行の貼り付けが下の行へ順に入る', pasted.prevented && (await waitFor(() => a.evaluate(() => { const cs = window.__qcEditor.getShapes().filter((s) => s.type === 'request-card').map((c) => c.assignee).sort(); return cs.join(',') === '担当A,担当B' }))))
    ok('貼り付けは相手にも届く', await waitFor(() => b.evaluate(() => window.__qcEditor.getShapes().filter((s) => s.type === 'request-card').every((c) => c.assignee === '担当A' || c.assignee === '担当B'))))
    await a.locator('[data-testid="sheet-row"] input[data-col="note"]').first().focus()
    await a.keyboard.press('Shift+ArrowDown')
    await clip(a, 'paste', '一括メモ')
    ok('1 値を範囲に貼ると全セルが埋まる', await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().filter((s) => s.type === 'request-card').every((c) => c.note === '一括メモ'))))
    ok('範囲貼り付けで直した備考が gembase の受付にも届く(受付済みのカード)', await waitFor(() => g.valueOf(intakeOf(in1.id), 'note') === '一括メモ'))
    await a.locator('[data-testid="sheet-row"] input[data-col="dueDate"]').first().focus()
    await clip(a, 'paste', '2099/1/5\n1/25/2099')
    ok('日付は貼り付け時に YYYY-MM-DD へ正規化', await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().filter((s) => s.type === 'request-card').map((c) => c.dueDate).sort().join(',') === '2099-01-05,2099-01-25')))
    const singleOnly = await clip(a, 'paste', 'そのまま')
    ok('1 セルへの通常の貼り付けはブラウザに任せる', singleOnly.prevented === false)
    await a.keyboard.press('Escape')

    await a.check('[data-testid="check-all"]')
    await a.waitForSelector('[data-testid="bulk-bar"]')
    ok('全選択で一括変更バーが出る(2 件)', /2 件/.test(await a.locator('[data-testid="bulk-bar"] strong').textContent()))
    ok('一括変更バーに状態の選択肢は無い(状態は gembase が決める)', (await a.locator('[data-testid="bulk-status"]').count()) === 0)
    await a.fill('[data-testid="bulk-assignee"]', '担当C')
    await a.click('[data-testid="bulk-assignee-apply"]')
    ok('一括で担当を割当 → B に同期', await waitFor(() => b.evaluate(() => { const cs = window.__qcEditor.getShapes().filter((s) => s.type === 'request-card'); return cs.length === 2 && cs.every((s) => s.assignee === '担当C') })))
    await a.click('[data-testid="bulk-clear"]')
    ok('選択解除でバーが消える', (await a.locator('[data-testid="bulk-bar"]').count()) === 0)

    const yesterday = isoDay(-1)
    await a.evaluate(([id, d]) => window.__qcEditor.updateShape(id, { dueDate: d }), [c1, yesterday])
    await a.waitForSelector('[data-testid="overdue-count"]')
    ok('納期超過が件数と行の強調に出る', (await a.locator('[data-testid="sheet-row"][data-due="overdue"]').count()) === 1 && /納期超過 1/.test(await a.locator('[data-testid="overdue-count"]').textContent()))
    await a.check('[data-testid="sheet-overdue"]')
    ok('「納期超過のみ」で 1 行', (await waitFor(async () => ((await a.locator('[data-testid="sheet-row"]').count()) === 1 ? 1 : null))) === 1)
    await a.uncheck('[data-testid="sheet-overdue"]')
    await a.selectOption('[data-testid="sheet-dept"]', '部門A')
    ok('部門で絞り込み', (await waitFor(async () => { const n = await a.locator('[data-testid="sheet-row"]').count(); return n === 1 ? n : null })) === 1)
    await a.selectOption('[data-testid="sheet-dept"]', '')

    await a.click('[data-testid="tab-summary"]')
    await a.waitForSelector('[data-testid="summary"]')
    const tiles = await a.locator('.tile').count()
    const deptRows = await a.locator('[data-testid="by-dept"] tbody tr').count()
    ok(`集計ビュー: タイル ${tiles} 枚、部門別 ${deptRows} 行`, tiles >= 4 && deptRows >= 1)
    ok('集計に納期超過 1 件', /1/.test(await a.locator('.tile[data-tone="bad"] .tile__value').textContent()))
    ok('集計の状態別は 7 つの表示(受付・準備中・実施中・完了・保留・差戻し・取消)を並べる', (await a.locator('[data-testid="by-status"] .counts__item').allTextContents()).map((t) => t.split(' ')[0]).join() === '受付,準備中,実施中,完了,保留,差戻し,取消')
    await a.click('[data-testid="tab-list"]')
    await a.evaluate(([id, d]) => window.__qcEditor.updateShape(id, { dueDate: d }), [c1, dueC1])

    // ドロワーの高さをドラッグで変更
    const h0 = await a.evaluate(() => document.querySelector('.app__drawer').getBoundingClientRect().height)
    const handle = await a.locator('[data-testid="drawer-handle"]').boundingBox()
    await settle(a)
    await a.mouse.move(handle.x + 300, handle.y + 4)
    await a.mouse.down()
    await a.mouse.move(handle.x + 300, handle.y - 120, { steps: 5 })
    await a.mouse.up()
    const h1 = await a.evaluate(() => document.querySelector('.app__drawer').getBoundingClientRect().height)
    ok(`ドロワーの高さをドラッグで変更 (${h0} → ${h1})`, h1 > h0 + 80)

    // 期間指定(依頼日)
    const todayStr = new Date().toISOString().slice(0, 10)
    await a.fill('[data-testid="sheet-from"]', todayStr)
    ok('依頼日の期間で絞り込み(今日以降 = + 依頼で作った 1 件)', (await waitFor(async () => ((await a.locator('[data-testid="sheet-row"]').count()) === 1 ? 1 : null))) === 1)
    await a.fill('[data-testid="sheet-from"]', '')
    await waitFor(async () => ((await a.locator('[data-testid="sheet-row"]').count()) === 2 ? 1 : null))

    // 表示列の選択と列幅
    const thBefore = await a.locator('.grid thead th[data-th]').count()
    await a.click('[data-testid="sheet-cols"]')
    await a.click('[data-col-toggle="note"]')
    ok('列の非表示', (await a.locator('.grid thead th[data-th]').count()) === thBefore - 1 && (await a.locator('.grid thead th[data-th="note"]').count()) === 0)
    await a.click('[data-col-toggle="note"]')
    await a.click('[data-testid="sheet-cols"]')
    const wBefore = await a.evaluate(() => document.querySelector('.grid thead th[data-th="partNo"]').getBoundingClientRect().width)
    const rz = await a.locator('[data-resizer="partNo"]').boundingBox()
    await settle(a)
    await a.mouse.move(rz.x + 3, rz.y + 8)
    await a.mouse.down()
    await a.mouse.move(rz.x + 83, rz.y + 8, { steps: 4 })
    await a.mouse.up()
    const wAfter = await a.evaluate(() => document.querySelector('.grid thead th[data-th="partNo"]').getBoundingClientRect().width)
    ok(`列幅をドラッグで変更 (${Math.round(wBefore)} → ${Math.round(wAfter)})`, wAfter > wBefore + 50)
    ok('列幅は localStorage に保存される', await a.evaluate(() => JSON.parse(localStorage.getItem('qc.sheet.widths') || '{}').partNo > 150))
  }

  // CSV: ダウンロードイベントが発生し内容に見出しが含まれる
  const [download] = await Promise.all([a.waitForEvent('download'), a.click('[data-testid="sheet-csv"]')])
  const csv = readFileSync(await download.path(), 'utf8')
  ok(`CSV に見出しと行がある (${download.suggestedFilename()})`, csv.includes('状態') && csv.includes('受付番号') && csv.includes('SHEET-EDIT') && csv.includes(no1))

  // B が画像をドロップ → サーバー保存、A のギャラリーに出る
  await b.evaluate(async () => {
    const c = document.createElement('canvas')
    c.width = 120
    c.height = 80
    const ctx = c.getContext('2d')
    ctx.fillStyle = '#2563eb'
    ctx.fillRect(0, 0, 120, 80)
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'))
    const dt = new DataTransfer()
    dt.items.add(new File([blob], 'drawing.png', { type: 'image/png' }))
    document.querySelector('.board').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 900, clientY: 500 }))
  })
  const imgSrc = await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'image')?.src || null))
  ok('画像サイズが元画像に合う', await a.evaluate(() => { const i = window.__qcEditor.getShapes().find((s) => s.type === 'image'); return i.w === 120 && i.h === 80 }))
  ok('画像がサーバーに保存され A に見える', imgSrc.startsWith('/api/uploads/'))
  ok('画像はログイン無しでは取得不可', (await fetch(`${BASE}${imgSrc}`)).status === 401)
  await a.waitForSelector('[data-testid="gallery"] .gallery__item')
  ok('A のギャラリーに 1 件', (await a.locator('[data-testid="gallery"] .gallery__item').count()) === 1)

  // 画像トリミング: 選択 → トリミング開始 → 範囲を指定 → 適用 → 解除
  {
    const img0 = await a.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'image'))
    await a.evaluate((id) => { const ed = window.__qcEditor; ed.select(id); ed.setCamera({ x: 0, y: 0, scale: 1 }) }, img0.id)
    await a.waitForSelector('[data-crop="start"]')
    await a.click('[data-crop="start"]')
    await a.waitForFunction(() => !!window.__qcCrop)
    ok('トリミング中は適用/やめるが出る', (await a.locator('[data-crop="apply"]').count()) === 1)
    await a.evaluate((i) => window.__qcCrop.setBox({ x: i.x + i.w / 4, y: i.y + i.h / 4, w: i.w / 2, h: i.h / 2 }), img0)
    await a.click('[data-crop="apply"]')
    const cropped = await waitFor(() => a.evaluate((id) => { const s = window.__qcEditor.getShape(id); return s.crop ? s : null }, img0.id))
    ok(`切り抜き後の表示寸法が半分になる (${cropped.w}x${cropped.h})`, Math.abs(cropped.w - img0.w / 2) < 1 && Math.abs(cropped.h - img0.h / 2) < 1)
    ok(`切り抜き範囲が元画像のピクセルで記録される (${cropped.crop.x},${cropped.crop.y},${cropped.crop.w}x${cropped.crop.h})`, cropped.crop.x === 30 && cropped.crop.y === 20 && cropped.crop.w === 60 && cropped.crop.h === 40)
    ok('切り抜きは相手にも届く', await waitFor(() => b.evaluate((id) => { const s = window.__qcEditor.getShape(id); return !!s && !!s.crop && s.crop.w === 60 }, img0.id)))
    await a.waitForSelector('[data-crop="reset"]')
    await a.click('[data-crop="reset"]')
    const reset = await waitFor(() => a.evaluate((id) => { const s = window.__qcEditor.getShape(id); return s.crop ? null : s }, img0.id))
    ok(`解除で元の全体に戻る (${reset.w}x${reset.h} at ${reset.x},${reset.y})`, reset.w === img0.w && reset.h === img0.h && Math.abs(reset.x - img0.x) < 1 && Math.abs(reset.y - img0.y) < 1)
    await a.evaluate(() => window.__qcEditor.selectNone())
  }

  // 図面の紐付け: A がカードを選び「図面を紐付け」→ ギャラリーをクリック
  await a.evaluate(() => {
    const ed = window.__qcEditor
    ed.select(ed.getShapes().find((s) => s.type === 'request-card' && s.partNo === 'SHEET-EDIT').id)
  })
  await a.click('[data-testid="start-link"]')
  await a.click('[data-testid="gallery"] .gallery__item >> nth=0')
  await a.waitForSelector('[data-testid="linked-images"] li')
  ok('カードに図面が紐付く(B でも見える)', await waitFor(() => b.evaluate(() => window.__qcEditor.getShapes().some((s) => s.type === 'request-card' && s.linkedShapeIds.length === 1))))

  // 相手の存在
  ok('A に相手が見える', (await waitFor(() => a.evaluate(() => window.__qcEditor.getCollaborators().length))) === 1)
  ok('図面・画像は gembase へ送らない(受付に添付の欄も、画像の参照も無い)', !('attachments' in intakeOf(in1.id).fields) && !JSON.stringify(intakeOf(in1.id).fields).includes('/api/uploads'))

  // 依頼フォーム: 依頼者(requester2)が、ボードを開かずに(開けずに)依頼を出す(画像添付・至急)。受付番号は gembase が付ける。
  // 依頼者は別のブラウザ(rq)。ログインすると、部屋の一覧もボードを作る欄も出ず、フォームのリンクの案内だけが出る(B2)
  const dueC3 = isoDay(14)
  const fillForm = async (page, v) => {
    for (const [k, val] of Object.entries(v)) {
      if (k === 'inspMethod' || k === 'priority') await page.selectOption(`[data-field="${k}"]`, val)
      else await page.fill(`[data-field="${k}"]`, val)
    }
  }
  let c3
  let in3
  let no3
  let att3 // 依頼者 2 がフォームで付けた添付の画像(/api/uploads/<id>)
  const rqCtx = await browser.newContext({ viewport: { width: 1400, height: 900 } })
  const rq = await rqCtx.newPage()
  rq.on('pageerror', (e) => console.log('[requester2] pageerror', e.message))
  livePages.push(rq)
  /** 依頼者の画面が、部屋の一覧(/api/rooms)を読みに行っていないこと(B2: 読んでも 403 になるだけだが、そもそも読まない) */
  const roomListReads = []
  rqCtx.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/rooms') roomListReads.push(r.method())
  })
  {
    await signIn(rq, 'requester2')
    await rq.waitForSelector('.who')
    await rq.waitForSelector('.landing__lead') // 依頼者の入り口が描かれ、通信が静まるまで待つ。部屋の一覧を(誤って)読みに行くなら、ここまでに読む
    await rq.waitForLoadState('networkidle')
    ok('依頼者がログインすると、部屋の一覧も「依頼を出す」も、ボードを作る欄も出ない', (await rq.locator('.rooms li').count()) === 0 && (await rq.locator('[data-testid^="form-link-"]').count()) === 0 && (await rq.locator('input[placeholder="新しいボード名"]').count()) === 0)
    ok('依頼者の画面には「統括から受け取った依頼フォームのリンクから出します」と出る', /依頼フォームのリンク/.test(await rq.textContent('.landing__lead')))
    ok('依頼者の画面は部屋の一覧(/api/rooms)を読みに行かない', roomListReads.length === 0)
  }
  {
    const png = await rq.evaluate(async () => {
      const c = document.createElement('canvas')
      c.width = 200
      c.height = 100
      const ctx = c.getContext('2d')
      ctx.fillStyle = '#16a34a'
      ctx.fillRect(0, 0, 200, 100)
      return c.toDataURL('image/png').split(',')[1]
    })
    const pngPath = join(root, 'zumen.png')
    writeFileSync(pngPath, Buffer.from(png, 'base64'))
    await rq.goto(`${BASE}/form/${roomId}`)
    await rq.waitForSelector('[data-testid="request-form"]')
    ok('依頼者の既定はログイン名', (await rq.inputValue('[data-field="requester"]')) === 'requester2')
    ok('依頼者のフォームには、部屋の id が題として出ない(部屋の一覧を読めないので、ボードの名前も出ない)', !(await rq.textContent('body')).includes(roomId))
    await fillForm(rq, { project: '試験工事', partNo: 'Z9-F0001', inspMethod: 'UT' })
    ok('UT で溶接線が空のままでは送信できない(入力欄の検査)', await rq.evaluate(() => document.querySelector('[data-field="weldNo"]').matches(':invalid')))
    await fillForm(rq, { weldNo: 'W-01', lot: 'LF1', qty: '8', dept: '部門B', title: 'テスト件名', dueDate: dueC3, priority: '至急', note: 'テスト備考' })
    ok('溶接線を入れると送信できる', !(await rq.evaluate(() => document.querySelector('[data-field="weldNo"]').matches(':invalid'))))
    await rq.setInputFiles('[data-testid="form-files"]', pngPath)
    await rq.waitForSelector('[data-testid="form-gallery"] .gallery__item')
    // 添付を上げている間は送信できず、進みが出る。上がったら送れる(③-A66)
    await rq.route('**/api/uploads/**', async (route) => {
      if (route.request().method() === 'PUT') await sleep(1200)
      await route.continue()
    })
    await rq.setInputFiles('[data-testid="form-files"]', [pngPath, pngPath])
    const label = await waitFor(() => rq.evaluate(() => { const b = document.querySelector('[data-testid="form-submit"]'); return b.disabled ? b.textContent : null }), 10000, '上げている間の送信ボタン')
    ok(`添付を上げている間は送信ボタンが止まり、進みが出る(${label})`, /図面を上げています\(\d\/2/.test(label))
    ok('上げている間はファイルの選び直しも止まる', await rq.locator('[data-testid="form-files"]').isDisabled())
    ok('上げ終わると送信できる(依頼を送る)', await waitFor(() => rq.evaluate(() => { const b = document.querySelector('[data-testid="form-submit"]'); return !b.disabled && /依頼を送る/.test(b.textContent) }), 20000, '送信ボタンが戻る'))
    ok('添付は 3 枚になっている', (await rq.locator('[data-testid="form-gallery"] .gallery__item').count()) === 3)
    await rq.unroute('**/api/uploads/**')
    // 通信が止まったとき: 「中止」で待つのをやめ、依頼を送れる(止まった 1 枚は付かない)(③-A66 follow-up)
    await rq.route('**/api/uploads/**', () => {}) // PUT に答えない
    await rq.setInputFiles('[data-testid="form-files"]', pngPath)
    await waitFor(() => rq.evaluate(() => document.querySelector('[data-testid="form-submit"]').disabled), 10000, '止まった上げ中は送信ボタンが止まる')
    ok('上げが止まっている間は「中止」が出る', (await rq.locator('[data-testid="form-attach-cancel"]').count()) === 1)
    await rq.click('[data-testid="form-attach-cancel"]')
    ok('中止すると送信ボタンが戻り、中止の知らせが出る(止まった 1 枚は付かない: 添付は 3 枚のまま)', await waitFor(async () => (await rq.evaluate(() => { const b = document.querySelector('[data-testid="form-submit"]'); return !b.disabled && /依頼を送る/.test(b.textContent) })) && (await rq.locator('[data-testid="form-attach-cancel"]').count()) === 0 && /中止/.test(await rq.locator('[data-testid="form-error"]').textContent()) && (await rq.locator('[data-testid="form-gallery"] .gallery__item').count()) === 3, 10000, '中止のあと'))
    await rq.unroute('**/api/uploads/**')
    // 試験の後片付け: 増やした 2 枚を外す(あとの検査は添付 1 枚の前提)
    await rq.locator('[data-testid="form-gallery"] .gallery__item button').nth(2).click()
    await rq.locator('[data-testid="form-gallery"] .gallery__item button').nth(1).click()
    await rq.click('[data-testid="form-submit"]')
    no3 = (await (await rq.waitForSelector('[data-testid="form-no"]')).textContent()).trim()
    ok(`依頼フォーム送信 → gembase の受付番号 (${no3})`, NO_RE.test(no3))
    ok('受付番号は同じ日の連番で進む(1 件目の次)', no3.slice(0, 8) !== no1.slice(0, 8) || Number(no3.slice(9)) === Number(no1.slice(9)) + 1)
    in3 = g.intakes().find((r) => itemValue(r, 'target_id') === 'Z9-F0001')
    ok(
      '受付の中身(至急・UT・溶接線・ロット・数量・部門・納期・備考、作成者=requester2)。件名はボードだけの欄で gembase に送らない',
      g.intakes().length === 2 &&
        in3.receiptNo === no3 &&
        g.valueOf(in3, 'priority') === '至急' &&
        itemValue(in3, 'insp_method') === 'UT' &&
        itemValue(in3, 'weld_no') === 'W-01' &&
        itemValue(in3, 'lot') === 'LF1' &&
        itemValue(in3, 'qty') === '8' &&
        g.valueOf(in3, 'requester_dept') === '部門B' &&
        g.valueOf(in3, 'desired_at') === `${dueC3}T00:00:00+09:00` &&
        g.valueOf(in3, 'note') === 'テスト備考' &&
        g.valueOf(in3, 'created_by') === 'requester2' &&
        !('title' in in3.fields)
    )
    const card = await waitFor(() => a.evaluate((no) => {
      const k = window.__qcEditor.getShapes().find((s) => s.type === 'request-card' && s.partNo === 'Z9-F0001')
      return k && k.no === no ? k : null
    }, no3))
    c3 = card.id
    ok('フォームのカードが A のボードに現れる(至急・図面 1 枚・依頼者=requester2・受付番号一致・同期済み)', card.priority === '至急' && card.linkedShapeIds.length === 1 && card.requester === 'requester2' && card.dueDate === dueC3 && card.title === 'テスト件名' && card.syncState === '' && card.gembaseId === in3.id)
    ok('受付の board_url はフォームのカードへのリンク', g.valueOf(in3, 'board_url') === `${BASE}/b/${roomId}?card=${c3}`)
    const img = await a.evaluate((id) => window.__qcEditor.getShape(id), card.linkedShapeIds[0])
    ok('添付画像が元サイズ比で置かれる', img && img.type === 'image' && img.w === 200 && img.h === 100)
    att3 = img.src
    await rq.screenshot({ path: join(shotDir, 'e2e-form-done.png') })
    await rq.click('[data-testid="form-again"]')
    await rq.waitForSelector('[data-testid="request-form"]')
    ok('続けて依頼するとき、工事名・依頼者・部門は残り、品番は空になる', (await rq.inputValue('[data-field="project"]')) === '試験工事' && (await rq.inputValue('[data-field="dept"]')) === '部門B' && (await rq.inputValue('[data-field="partNo"]')) === '')
    await rq.screenshot({ path: join(shotDir, 'e2e-form.png') })
  }

  // gembase が止まっているとき: 送信待ちのまま待ち、戻ると 1 件だけ作る
  let c4
  let in4
  {
    const before = g.intakes().length
    g.setDown(true)
    await fillForm(rq, { partNo: 'Z9-F0002', inspMethod: '外観', dueDate: dueC3 })
    await rq.click('[data-testid="form-submit"]')
    await rq.waitForSelector('[data-testid="form-wait"]', { timeout: 40000 }) // 番号を最大 10 秒待ってから、送信待ちの画面になる
    ok('gembase が止まっていると、フォームは「受付番号は付きしだい表示」と 送信待ち の札を出す', /付きしだい/.test(await rq.textContent('[data-testid="form-wait"]')) && /送信待ち/.test(await rq.textContent('[data-testid="form-state"]')))
    ok('止まっている間、受付は作られず、作成の送信は 503 で断られ続ける', g.intakes().length === before && g.calls.some((x) => x.method === 'POST' && x.status === 503))
    c4 = await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'request-card' && s.partNo === 'Z9-F0002')?.id ?? null))
    ok('カードは 送信待ち で、番号が無く、ボードには出ている', await waitFor(() => a.evaluate((id) => { const k = window.__qcEditor.getShape(id); return k.syncState === '送信待ち' && k.no === '' && k.gembaseId === '' }, c4)))
    // 戻ったあとの最初の作成は、受付はできるが応答が届かない → 次の再送は同じ clientKey で、既にある受付が返る
    g.loseNextResponse()
    g.setDown(false)
    const no4 = (await (await rq.waitForSelector('[data-testid="form-no"]', { timeout: 60000 })).textContent()).trim()
    ok(`gembase が戻るとフォームの画面に受付番号が出る (${no4})`, NO_RE.test(no4))
    const made = g.intakes().filter((r) => itemValue(r, 'target_id') === 'Z9-F0002')
    in4 = made[0]
    ok('受付は 1 件だけ(応答が届かなかった再送でも二重に作られない)', made.length === 1 && g.intakes().length === before + 1 && in4.receiptNo === no4)
    ok(
      '再送は同じ clientKey で、1 回目は応答が切れ、2 回目は既にある受付(existing)が返った。作った人のトークンで',
      g.calls.filter((x) => x.method === 'POST' && x.dropped).length === 1 && g.calls.filter((x) => x.method === 'POST' && x.existing && x.id === in4.id).length === 1 && g.valueOf(in4, 'created_by') === 'requester2' && in4.clientKey.startsWith('board:')
    )
    const keyText = readFileSync(join(dataDir, 'client-key'), 'utf8')
    const hmacOf = (key) => 'board:' + createHmac('sha256', Buffer.from(key, 'utf8')).update(`${roomId}\n${c4}`).digest('hex').slice(0, 40)
    ok('clientKey の鍵は data/client-key(Cookie の鍵 data/secret ではない)', in4.clientKey === hmacOf(keyText) && in4.clientKey !== hmacOf(readFileSync(join(dataDir, 'secret'), 'utf8').trim()))
    ok('カードにも番号が付き、同期済みになる', await waitFor(() => a.evaluate(([id, no]) => { const k = window.__qcEditor.getShape(id); return k.no === no && k.syncState === '' }, [c4, no4])))
  }

  // 依頼者(B2): 部屋を開く入口はすべて 403。フォームの一巡(番号待ち・自分のカードの読み)と、自分の添付だけが通る
  {
    const rq2 = await cookieOf(rq)
    const rq1 = await loginCookie('requester1')
    const adminCookie = await cookieOf(a)
    const me2 = await (await api('/api/auth/me', { cookie: rq2 })).json()
    ok(`依頼者の役割は member で、管理者ではない (${me2.name}/${me2.role})`, me2.name === 'requester2' && me2.role === 'member')
    // 部屋・履歴・版・雛形・管理: 依頼者は 403(あるのは確かめた上で。管理者では通る)
    const versionId = (await (await api(`/api/rooms/${roomId}/versions`, { method: 'POST', cookie: adminCookie, body: { name: 'B2 の試験' } })).json()).id
    const tplId = (await (await api('/api/templates', { method: 'POST', cookie: adminCookie, body: { name: 'B2 の試験', shapes: [{ id: 's_b2', type: 'note', x: 0, y: 0, text: 'b2' }] } })).json()).id
    ok('管理者では 部屋の一覧・カードの一覧・履歴・版の一覧・雛形の一覧が読める(対照)', (await Promise.all([api('/api/rooms', { cookie: adminCookie }), api(`/api/rooms/${roomId}/requests`, { cookie: adminCookie }), api(`/api/rooms/${roomId}/history`, { cookie: adminCookie }), api(`/api/rooms/${roomId}/versions`, { cookie: adminCookie }), api('/api/templates', { cookie: adminCookie })])).every((r) => r.status === 200) && !!versionId && !!tplId)
    const reads = { '部屋の一覧': '/api/rooms', 'カードの一覧': `/api/rooms/${roomId}/requests`, '履歴': `/api/rooms/${roomId}/history`, '履歴(カード指定)': `/api/rooms/${roomId}/history?shapeId=${c3}`, '版の一覧': `/api/rooms/${roomId}/versions`, '雛形の一覧': '/api/templates' }
    for (const who of [['requester2', rq2], ['requester1', rq1]]) {
      const st = Object.fromEntries(await Promise.all(Object.entries(reads).map(async ([k, path]) => [k, (await api(path, { cookie: who[1] })).status])))
      ok(`依頼者(${who[0]})の読み取りはすべて 403: ${JSON.stringify(st)}`, Object.values(st).every((x) => x === 403))
    }
    const writes = [
      ['部屋の作成', 'POST', '/api/rooms', { name: '依頼者の部屋' }],
      ['版の保存', 'POST', `/api/rooms/${roomId}/versions`, { name: '依頼者の版' }],
      ['版の復元', 'POST', `/api/rooms/${roomId}/versions/${versionId}/restore`, undefined],
      ['版の削除', 'DELETE', `/api/rooms/${roomId}/versions/${versionId}`, undefined],
      ['雛形の保存', 'POST', '/api/templates', { name: '依頼者の雛形', shapes: [{ id: 's_x', type: 'note', x: 0, y: 0, text: 'x' }] }],
      ['雛形の削除', 'DELETE', `/api/templates/${tplId}`, undefined],
      ['カードを送る(止めたカードも)', 'POST', `/api/rooms/${roomId}/cards/${c1}/send`, undefined],
      ['カードを送る(無いカード)', 'POST', `/api/rooms/${roomId}/cards/s_nothere/send`, undefined],
      ['受付の操作', 'POST', `/api/rooms/${roomId}/cards/${c1}/intake-state`, { to: '取消', reason: '依頼者の操作' }],
      ['バックアップ', 'POST', '/api/admin/backup', undefined],
      ['自動アーカイブ', 'POST', '/api/admin/archive', { days: 0 }]
    ]
    const wst = Object.fromEntries(await Promise.all(writes.map(async ([k, method, path, body]) => [k, (await api(path, { method, cookie: rq2, body })).status])))
    ok(`依頼者の書込・管理の API は、どれも 403: ${JSON.stringify(wst)}`, Object.values(wst).every((x) => x === 403))
    ok('その 403 のあとも、版・雛形・受付・ほかのカードは変わらない', (await (await api(`/api/rooms/${roomId}/versions`, { cookie: adminCookie })).json()).some((v) => v.id === versionId) && (await (await api('/api/templates', { cookie: adminCookie })).json()).some((t) => t.id === tplId) && g.valueOf(intakeOf(in1.id), 'intake_state') === '確定' && (await cardField(a, c1, 'status')) === '受付')
    await api(`/api/rooms/${roomId}/versions/${versionId}`, { method: 'DELETE', cookie: adminCookie })
    await api(`/api/templates/${tplId}`, { method: 'DELETE', cookie: adminCookie })

    // WebSocket(部屋の文書): upgrade を 403 で断る。管理者は繋がる(対照)
    const upgrade = (cookie) =>
      new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/connect/${roomId}`, { headers: { cookie, origin: BASE } })
        const t = setTimeout(() => { ws.terminate(); resolve('timeout') }, 8000)
        ws.once('open', () => { clearTimeout(t); ws.close(); resolve('open') })
        ws.once('unexpected-response', (_req, res) => { clearTimeout(t); resolve(res.statusCode) })
        ws.once('error', () => undefined)
      })
    ok('依頼者の WebSocket(部屋の文書)は upgrade で 403 に断られる。管理者は繋がる', (await upgrade(rq2)) === 403 && (await upgrade(rq1)) === 403 && (await upgrade(adminCookie)) === 'open')
    ok('依頼者の画面(ログイン・フォームの一巡)は、ここまで部屋の一覧(/api/rooms)を一度も読みに行っていない', roomListReads.length === 0)
    // 画面: 依頼者が /b/<ボード> を開いても、ボードにならない(オンライン表示も図形も来ない)
    const bp = await rqCtx.newPage()
    await bp.goto(`${BASE}/b/${roomId}`)
    await bp.getByText('依頼フォームから出してください').waitFor() // 依頼者向けの案内が出て、通信が静まるまで待つ。接続を始めるなら、ここまでに始まる
    await bp.waitForLoadState('networkidle')
    ok('依頼者が /b/<ボード> を開いても、オンラインにならず、ボードの図形も来ない', (await bp.locator('.dot--online').count()) === 0 && (await bp.evaluate(() => window.__qcEditor?.getShapes?.().length ?? 0)) === 0)
    await bp.close()

    // カードの状態: 依頼者は自分が作ったカード(フォーム)だけ読める。ほかの人のカード・無いカードは同じ 403
    const own = await api(`/api/rooms/${roomId}/cards/${c4}`, { cookie: rq2 })
    const ownBody = await own.json()
    ok(`自分が作ったカード(フォームで出した 番号待ち だったカード)は読め、番号が付いている (${ownBody.no})`, own.status === 200 && NO_RE.test(ownBody.no))
    const others = [await api(`/api/rooms/${roomId}/cards/${c1}`, { cookie: rq2 }), await api(`/api/rooms/${roomId}/cards/${c3}`, { cookie: rq1 }), await api(`/api/rooms/${roomId}/cards/s_nothere`, { cookie: rq2 }), await api(`/api/rooms/no-such-room/cards/${c3}`, { cookie: rq2 })]
    ok(`ほかの人のカード・ボードの管理者のカード・無いカード・無いボードは、依頼者には同じ 403 (${others.map((r) => r.status)})`, others.every((r) => r.status === 403))
    ok('管理者はどのカードも読める(対照)', (await api(`/api/rooms/${roomId}/cards/${c1}`, { cookie: adminCookie })).status === 200 && (await api(`/api/rooms/${roomId}/cards/s_nothere`, { cookie: adminCookie })).status === 404)

    // 添付: 自分が上げた物だけ読める。他人の添付・管理者がボードへ入れた画像・無い id は 403。書き込みも、他人の id は 403
    const attId = att3.split('/').pop()
    const png1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    const put = (id, cookie) => fetch(`${BASE}/api/uploads/${id}`, { method: 'PUT', headers: { cookie, origin: BASE, 'content-type': 'image/png' }, body: png1 })
    ok('自分の添付(requester2 がフォームで付けた画像)は読める。管理者も読める', (await api(att3, { cookie: rq2 })).status === 200 && (await api(att3, { cookie: adminCookie })).status === 200)
    ok('他人(requester1)の添付の読み取りは 403', (await api(att3, { cookie: rq1 })).status === 403)
    ok('管理者がボードへ入れた画像の読み取りは、依頼者には 403', (await api(imgSrc, { cookie: rq2 })).status === 403 && (await api(imgSrc, { cookie: adminCookie })).status === 200)
    ok('無い id の読み取りは、依頼者には 403(有無が分からない)。管理者には 404', (await api('/api/uploads/no-such-upload', { cookie: rq2 })).status === 403 && (await api('/api/uploads/no-such-upload', { cookie: adminCookie })).status === 404)
    const before = readFileSync(join(root, 'data', 'uploads', attId))
    ok('他人の添付 id への上書きは 403 で、中身は変わらない', (await put(attId, rq1)).status === 403 && readFileSync(join(root, 'data', 'uploads', attId)).equals(before))
    ok('管理者が上げた画像の id への上書きも、依頼者は 403', (await put(imgSrc.split('/').pop(), rq2)).status === 403)
    ok('自分の id には上げ直せ、まだ誰も使っていない id にも上げられる(依頼者)', (await put(attId, rq2)).status === 200 && (await put('b2-fresh-id', rq2)).status === 200 && (await api('/api/uploads/b2-fresh-id', { cookie: rq2 })).status === 200 && (await api('/api/uploads/b2-fresh-id', { cookie: rq1 })).status === 403)
  }

  // 受付の操作(確定・差戻し・取消)は admin だけ。操作した人のアクセストークンで、gembase の受付に書く
  let adm
  {
    const guardRev = intakeOf(in1.id).revision
    const denied = await api(`/api/rooms/${roomId}/cards/${c1}/intake-state`, { method: 'POST', cookie: await loginCookie('requester1'), body: { to: '差戻し', reason: 'メンバーからの操作' } })
    ok('requester は受付の操作を API でも断られる(403)で、受付は変わらない', denied.status === 403 && intakeOf(in1.id).revision === guardRev && g.valueOf(intakeOf(in1.id), 'intake_state') === '確定')
    // 画面の出し分け(依頼者の画面に操作が出ない)は、依頼者がボードを開けないので成り立たない: 依頼者(B2)の節で、ボードへの入口が閉じていることを見ている

    adm = await open('admin3')
    await adm.evaluate((id) => window.__qcEditor.select(id), c1)
    await adm.waitForSelector('[data-testid="intake-actions"]')
    ok('admin の画面には、確定の受付に 差戻し・取消 が出る(確定は出ない)', (await adm.locator('[data-testid="intake-actions"] button').allTextContents()).join() === '差戻し,取消')
    await adm.click('[data-testid="intake-差戻し"]')
    await adm.waitForSelector('[data-testid="intake-reason-box"]')
    ok('差戻しは理由が要る(空のあいだは送れない)', await adm.locator('[data-testid="intake-send"]').isDisabled())
    await adm.fill('[data-testid="intake-reason"]', 'テスト用の差戻し理由')
    await adm.click('[data-testid="intake-send"]')
    ok('admin が差戻す → 全員のカードが 差戻し になる', await waitFor(() => a.evaluate((id) => { const k = window.__qcEditor.getShape(id); return k.status === '差戻し' && k.intakeState === '差戻し' }, c1), 20000, '差戻し'))
    const back = intakeOf(in1.id)
    ok('gembase の受付に 差戻し と理由が書かれ、書いたのは admin3 のトークン(版は読んだ版で書く)', g.valueOf(back, 'intake_state') === '差戻し' && g.valueOf(back, 'return_reason') === 'テスト用の差戻し理由' && g.valueOf(back, 'sorted_at') === '' && g.valueOf(back, 'updated_by') === 'admin3')
    const put = lastCall((x) => x.method === 'PUT' && x.who === 'bearer:admin3')
    ok('差戻しで書いたのは状態・理由・仕分け日時だけ', put.codes.slice().sort().join() === 'intake_state,return_reason,sorted_at' && put.sentRevision !== null)
    ok('カードの札(差戻し)が板を使っている別の人(A)の画面にも出る', await waitFor(async () => (await a.locator('[data-testid="card-status"]').textContent()) === '差戻し' && (await a.locator('[data-testid="intake-badge"]').textContent()) === '差戻し'))
    // 別の人(A)の画面が変わったあと、admin 自身の画面に同期が届くまでは少しかかる。待たずに読むと、まれに 差戻し前の「差戻し,取消」を読む
    ok('差戻したあと、admin は 確定 に戻せる(差戻しの受付は 確定・取消)', await waitFor(async () => (await adm.locator('[data-testid="intake-actions"] button').allTextContents()).join() === '確定,取消', 10000, '確定,取消'))
    await adm.click('[data-testid="intake-確定"]')
    ok('確定に戻すと、カードは 受付 に戻る', await waitFor(() => a.evaluate((id) => { const k = window.__qcEditor.getShape(id); return k.status === '受付' && k.intakeState === '確定' }, c1), 20000, '確定に戻す') && g.valueOf(intakeOf(in1.id), 'intake_state') === '確定')
    await adm.screenshot({ path: join(shotDir, 'e2e-admin.png') })
  }

  // 依頼の状態の読み戻し: 受付に紐付く依頼の状態から、7 つの表示に丸める(読み戻しの間隔は 2 秒に縮めてある)
  {
    const statusOf = (id) => cardField(a, id, 'status')
    ok('依頼の無い受付は 受付', (await statusOf(c3)) === '受付')
    const r1 = g.addRequest(in3.id, '割当済')
    ok('依頼が 割当済 → 準備中', await waitFor(async () => (await statusOf(c3)) === '準備中', 20000, '準備中'))
    g.setRequestStatus(r1.id, '保留')
    ok('依頼が 保留 → 保留(gembase での操作が、読み戻しでカードに届く)', await waitFor(async () => (await statusOf(c3)) === '保留', 20000, '保留'))
    ok('保留は B のカードにも届き、カードの札も 保留 になる', await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id).status === '保留', c3)))
    const r2 = g.addRequest(in3.id, '完了')
    g.setRequestStatus(r1.id, '実施中')
    ok('依頼が 実施中 と 完了 → 実施中(生きている依頼に 保留 が無くなれば)', await waitFor(async () => (await statusOf(c3)) === '実施中', 20000, '実施中'))
    g.setRequestStatus(r1.id, '保留')
    ok('依頼に 保留 が 1 つでもあれば、ほかが 完了 でも 保留', await waitFor(async () => (await statusOf(c3)) === '保留', 20000, '保留に戻る') && g.requests().length === 2 && r2.id !== r1.id)
    ok('依頼の状態を読むのは依頼用トークン(受付はボード用トークン)', g.calls.some((x) => x.app === 'request' && x.method === 'GET' && x.who === 'token:request-view') && !g.calls.some((x) => x.app === 'request' && x.who === 'token:board'))
    // 別のカード: 依頼が 1 つで 完了 → 完了
    g.addRequest(in4.id, '完了')
    ok('依頼が全部 完了 → 完了', await waitFor(async () => (await cardField(a, c4, 'status')) === '完了', 20000, '完了'))
    // 一覧と集計は、同じ 7 表示で数える
    await a.selectOption('[data-testid="sheet-filter"]', '保留')
    ok('一覧の状態フィルタ(保留)で 1 行', (await waitFor(async () => ((await a.locator('[data-testid="sheet-row"]').count()) === 1 ? 1 : null))) === 1)
    ok('一覧の状態の列に 保留 が出る', (await a.locator('[data-testid="sheet-row"] td[data-col="status"]').first().textContent()).includes('保留'))
    await a.selectOption('[data-testid="sheet-filter"]', '')
    await a.click('[data-testid="tab-summary"]')
    await a.waitForSelector('[data-testid="by-status"]')
    const byStatus = Object.fromEntries((await a.locator('[data-testid="by-status"] .counts__item').allTextContents()).map((t) => t.split(' ')))
    ok(`集計の状態別: 受付 2・保留 1・完了 1 (${JSON.stringify(byStatus)})`, byStatus['受付'] === '2' && byStatus['保留'] === '1' && byStatus['完了'] === '1' && byStatus['準備中'] === '0')
    await a.click('[data-testid="tab-list"]')
  }

  // gembase が変更を断る・版が合わない: 直した欄を元に戻し、理由を見せる
  {
    await a.evaluate((id) => window.__qcEditor.select(id), c3)
    await a.waitForFunction((no) => document.querySelector('[data-testid="card-no"]')?.textContent === no, no3)
    // 保留の受付は gembase がロックしている(RECORD_LOCKED)
    g.lockNextPut(in3.id)
    await a.fill(field('note'), 'ロックされる直し')
    ok(
      '受付がロックされていて断られると、直した欄は元に戻り、断られた理由が札に出る',
      await waitFor(() => a.evaluate((id) => { const k = window.__qcEditor.getShape(id); return k.note === 'テスト備考' && k.syncState === '' && /^gembase が変更を断りました: .*ロックされていて/.test(k.syncError) }, c3), 20000, 'RECORD_LOCKED で元に戻る')
    )
    ok('元に戻したことは B のカードにも届く', await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id).note === 'テスト備考', c3)))
    ok('断られた PUT は本人のトークンで、変えた欄(備考)だけを送っていて、受付は変わらない', (() => { const x = lastCall((y) => y.method === 'PUT' && y.id === in3.id && y.status === 403); return x.who === 'bearer:admin1' && x.codes.join() === 'note' && g.valueOf(intakeOf(in3.id), 'note') === 'テスト備考' })())
    ok('サイドバーの札にも理由が出る', /gembase が変更を断りました/.test(await a.locator('[data-testid="sync-badge"]').textContent()))
    await a.fill(field('note'), 'ロックされない直し')
    ok('そのあと直せば通る(備考が受付に届き、札が消える)', await waitFor(() => g.valueOf(intakeOf(in3.id), 'note') === 'ロックされない直し' && a.evaluate((id) => { const k = window.__qcEditor.getShape(id); return k.syncState === '' && k.syncError === '' }, c3)))

    // ほかの人が先に直した(版が進む): 読み直し、こちらの直しは捨てる
    await a.fill(field('lot'), 'L-CONFLICT')
    await waitFor(() => a.evaluate((id) => window.__qcEditor.getShape(id).syncState === '更新待ち', c3), 20000, '更新待ち')
    g.changeIntake(in3.id, { note: 'ほかの人が gembase で直した' })
    ok(
      '版が合わず 409 になると、gembase の値で読み直し、こちらの直し(ロット)は捨てる',
      await waitFor(() => a.evaluate((id) => { const k = window.__qcEditor.getShape(id); return k.note === 'ほかの人が gembase で直した' && k.lot === 'LF1' && k.syncState === '' && k.syncError === 'ほかで変わったので読み直しました' }, c3), 20000, '409 で読み直す')
    )
    ok('409 は 1 回出て(古い版で送った)、受付のロットは変わらない', g.calls.some((x) => x.method === 'PUT' && x.id === in3.id && x.status === 409) && itemValue(intakeOf(in3.id), 'lot') === 'LF1')
  }

  // 守る欄の書き換えは、サーバーが戻す(受付番号・状態など)
  {
    const protectedOf = (page) => page.evaluate((id) => { const k = window.__qcEditor.getShape(id); return Object.fromEntries(['no', 'gembaseId', 'gembaseRevision', 'status', 'intakeState', 'syncState', 'syncError', 'result', 'resultNote', 'judgedBy', 'judgedAt'].map((f) => [f, k[f]])) }, c3)
    const before = await protectedOf(b)
    const putsBefore = g.calls.filter((x) => x.method === 'PUT').length
    // 別のブラウザの devtools の代わりに、Yjs へ直に書く
    await b.evaluate((id) => window.__qcEditor.updateShape(id, { no: 'XX-0001', gembaseId: '999', status: '完了', intakeState: '取消', syncState: 'エラー', syncError: '書き換え', result: '合格', resultNote: '書き換え', judgedBy: 'x', judgedAt: '2099-01-01', gembaseRevision: '77' }), c3)
    ok('守る欄を書き換えても、サーバーが元に戻す(B の画面で元の値に戻る)', await waitFor(async () => JSON.stringify(await protectedOf(b)) === JSON.stringify(before), 20000, '守る欄が戻る'))
    ok('A の画面も元の値のまま', JSON.stringify(await protectedOf(a)) === JSON.stringify(before) && before.no === no3 && before.status === '保留')
    const server = await (await api(`/api/rooms/${roomId}/cards/${c3}`, { cookie: await cookieOf(a) })).json()
    ok('サーバーが持つ値も元のまま', server.no === no3 && server.status === '保留' && server.intakeState === '確定' && server.syncState === '')
    const getsAfter = g.calls.filter((x) => x.method === 'GET').length
    await waitFor(() => g.calls.filter((x) => x.method === 'GET').length >= getsAfter + 2, 20000, '読み戻しが 1 回りする')
    ok('書き換えた値(受付の $id 999)は gembase へ届かず、直しの送信も起きない', !g.calls.some((x) => x.query?.includes('"999"')) && g.calls.filter((x) => x.method === 'PUT').length === putsBefore)
  }

  // 深いリンク: gembase の board_url を開くと、そのカードが選ばれる
  {
    const url3 = g.valueOf(intakeOf(in3.id), 'board_url')
    const page = await b.context().newPage()
    await page.goto(url3)
    await page.waitForFunction(() => !!window.__qcEditor && document.querySelector('.dot--online'))
    ok('受付の board_url(?card=)を開くと、そのカードが選ばれ、編集欄に受付番号が出る', await waitFor(async () => (await page.evaluate((id) => window.__qcEditor.getSnapshot().selection.join() === id, c3)) && (await page.locator('[data-testid="card-no"]').textContent()) === no3, 20000, '?card= で選ばれる'))
    await page.goto(`${BASE}/b/${roomId}?card=s_nothere`)
    await page.waitForSelector('[data-testid="deeplink-banner"]')
    ok('ボードに無いカードを指すと「カードが見つかりません」', (await page.getAttribute('[data-testid="deeplink-banner"]', 'data-notice')) === 'missing')
    await page.close()
    // ログインしていないとき: ログイン画面へ送り、入ったらそのカードへ戻る
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const anon = await ctx.newPage()
    await anon.goto(url3)
    await anon.waitForSelector('input[autocomplete="username"]')
    ok('ログインしていないと、ログイン画面に送られる(戻り先付き)', /[?&]next=/.test(anon.url()))
    await anon.fill('input[autocomplete="username"]', 'admin2')
    await anon.fill('input[type="password"]', PW)
    await anon.click('button[type="submit"]')
    await anon.waitForFunction(() => !!window.__qcEditor && document.querySelector('.dot--online'))
    ok('ログインすると、指されたカードのボードに戻って選ばれる', await waitFor(() => anon.evaluate((id) => window.__qcEditor.getSnapshot().selection.join() === id, c3), 20000, 'ログイン後に ?card='))
    await ctx.close()
  }

  // Delete: カードはボードから外れるだけ(受付は取消にならない)。gembase の board_url は空になり、戻すと書き直される
  {
    await a.evaluate((id) => window.__qcEditor.select(id), c3)
    await a.click('.board', { position: { x: 5, y: 5 } })
    await a.evaluate((id) => window.__qcEditor.select(id), c3)
    a.once('dialog', (d) => void d.accept()) // 依頼カードを外すときの確認(③-A60)
    await a.keyboard.press('Delete')
    ok('Delete キーでカードは消えず、ボードから外れる(archived)。状態は保留のまま', await waitFor(() => a.evaluate((id) => { const k = window.__qcEditor.getShape(id); return !!k && k.archived === true && k.status === '保留' && k.intakeState === '確定' }, c3)))
    ok('ボードから外したことは B にも届く', await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id)?.archived === true, c3)))
    ok('gembase の受付の board_url が空になる(受付の状態は 確定 のまま。取消にはしない)', await waitFor(() => g.valueOf(intakeOf(in3.id), 'board_url') === '', 20000, 'board_url が空になる') && g.valueOf(intakeOf(in3.id), 'intake_state') === '確定')
    const urlPut = lastCall((x) => x.method === 'PUT' && x.id === in3.id && x.codes?.includes('board_url'))
    ok('board_url を書いたのはボード用トークンで、書いた欄はそれだけ', urlPut.who === 'token:board' && urlPut.codes.join() === 'board_url')
    ok('外れたカードは一覧に出ない(「アーカイブも表示」で戻る)', await waitFor(async () => (await a.locator('[data-testid="sheet-row"]').count()) === 3))
    await a.check('[data-testid="sheet-archived"]')
    ok('「アーカイブも表示」で一覧に戻る', await waitFor(async () => (await a.locator('[data-testid="sheet-row"]').count()) === 4))
    await a.uncheck('[data-testid="sheet-archived"]')
    await a.evaluate((id) => window.__qcEditor.updateShape(id, { archived: false }), c3)
    ok('ボードに戻すと board_url も書き直される', await waitFor(() => g.valueOf(intakeOf(in3.id), 'board_url') === `${BASE}/b/${roomId}?card=${c3}`, 20000, 'board_url が書き直される'))
  }

  // 変更履歴: サーバーのログに誰が何を変えたかが残る
  {
    const histOf = async (id) => (await api(`/api/rooms/${roomId}/history?shapeId=${id}`, { cookie: await cookieOf(a) })).json() // 履歴は新しい順に最大 200 件なので、カードごとに引く
    const h1 = await histOf(c1)
    const h3 = await histOf(c3)
    const users = new Set([...h1, ...h3].map((h) => h.user))
    ok(`履歴 ${h1.length + h3.length} 件(カード 2 枚ぶん。requester2 はフォームの依頼者)、操作者: ${[...users].join(',')}`, h1.length > 5 && h3.length > 3 && users.has('admin1') && users.has('requester2') && users.has('admin3') && users.has('system') && !users.has('server'))
    ok('履歴に gembase の受付番号の書込(system)が残る', h1.some((h) => h.user === 'system' && h.action === 'update' && h.fields.no === no1))
    ok('履歴に一覧セル編集(admin1: 品番)が残る', h1.some((h) => h.user === 'admin1' && h.action === 'update' && h.fields.partNo === 'SHEET-EDIT'))
    ok('履歴に admin3 の差戻し(受付の状態)が残る', h1.some((h) => h.user === 'admin3' && h.action === 'update' && h.fields.intakeState === '差戻し'))
    ok('守る欄の書き換え(admin2)は、その人の変更として履歴に載らず、サーバーの戻し(system)だけが残る', !h3.some((h) => h.user === 'admin2' && h.action === 'update' && ['no', 'status', 'gembaseId', 'intakeState', 'syncState'].some((k) => k in h.fields)) && h3.some((h) => h.user === 'system' && h.action === 'update' && h.fields.no === no3))
    await a.evaluate((id) => window.__qcEditor.select(id), c1)
    await a.waitForSelector('[data-testid="card-editor"]')
    await a.click('[data-testid="toggle-history"]')
    const n = await waitFor(async () => {
      const items = await a.locator('[data-testid="history"] li b').count()
      return items >= 3 ? items : null
    })
    ok(`サイドバーにカードの履歴 ${n} 件`, n >= 3)
  }

  // バックアップと自動アーカイブ(管理者 API)
  {
    const admin = await loginCookie('admin1')
    const member = await loginCookie('requester1')
    ok('requester は管理者 API(バックアップ・自動アーカイブ)を呼べない', (await api('/api/admin/backup', { method: 'POST', cookie: member })).status === 403 && (await api('/api/admin/archive', { method: 'POST', cookie: member, body: { days: 0 } })).status === 403)
    const r = await (await api('/api/admin/backup', { method: 'POST', cookie: admin })).json()
    ok(`バックアップ作成 ${r.dest}`, r.dest && existsSync(join(r.dest, 'rooms')) && readdirSync(join(r.dest, 'rooms')).some((f) => f.endsWith('.yjs')) && !existsSync(join(r.dest, 'secret')))
    ok('バックアップに clientKey の鍵(client-key)が入り、data/ と同じ値', existsSync(join(r.dest, 'client-key')) && readFileSync(join(r.dest, 'client-key'), 'utf8') === readFileSync(join(dataDir, 'client-key'), 'utf8'))
    const ar = await (await api('/api/admin/archive', { method: 'POST', cookie: admin, body: { days: 0 } })).json() // 完了なのは Z9-F0002 だけ(ほかは 受付・保留)
    ok(`自動アーカイブ(0 日)で 完了 のカードだけがボードから外れる (${ar.archived} 件)`, ar.archived === 1)
    ok('自動アーカイブは全員に同期される', await waitFor(() => b.evaluate(([done, others]) => window.__qcEditor.getShape(done)?.archived === true && others.every((id) => window.__qcEditor.getShape(id)?.archived === false), [c4, [c1, c2, c3]])))
  }

  // 仕分け済みの受付(朝の画面が仕分けた): 両方向の欄は読むだけ。直しを送らず戻す。ボードだけの欄は直せる
  {
    g.changeIntake(in1.id, { sorted_at: '2026-11-16T09:00:00+09:00' })
    ok('読み戻しで仕分けの印(sortedAt)がカードに来る', await waitFor(() => a.evaluate((id) => window.__qcEditor.getShape(id).sortedAt !== '', c1), 20000, 'sortedAt'))
    await a.evaluate((id) => window.__qcEditor.select(id), c1)
    await a.waitForSelector('[data-testid="sorted-note"]')
    ok(
      '仕分け済みのカードの編集画面: 工事名・品番・検査方法・納期・備考は読むだけ、件名・担当・机の URL は直せる',
      (await a.locator(field('project')).isDisabled()) && (await a.locator(field('partNo')).isDisabled()) && (await a.locator(field('inspMethod')).isDisabled()) && (await a.locator(field('dueDate')).isDisabled()) && (await a.locator(field('note')).isDisabled()) && (await a.locator(field('title')).isEnabled()) && (await a.locator(field('assignee')).isEnabled())
    )
    const sheetInputsOf = (no) => a.evaluate((n) => {
      const row = [...document.querySelectorAll('[data-testid="sheet-row"]')].find((r) => r.querySelector('td[data-col="no"]')?.textContent?.trim() === n)
      return row ? [...row.querySelectorAll('input[data-col], select[data-col]')].map((i) => i.dataset.col) : null
    }, no)
    ok('一覧でも仕分け済みのカードの工事名・品番は入力欄でなく、件名は入力欄', await waitFor(async () => { const cols = await sheetInputsOf(no1); return !!cols && !cols.includes('project') && !cols.includes('partNo') && cols.includes('title') }))
    // 納期超過の赤は、読むだけのセル(仕分け済み)にも付き、行頭に帯が出る(③-A63)
    g.changeIntake(in1.id, { desired_at: `${isoDay(-3)}T00:00:00+09:00` })
    const dueCell = (no) => a.evaluate((n) => {
      const row = [...document.querySelectorAll('[data-testid="sheet-row"]')].find((r) => r.querySelector('td[data-col="no"]')?.textContent?.trim() === n)
      const td = row?.querySelector('td[data-col="dueDate"]')
      const ro = td?.querySelector('.grid__ro')
      const first = row?.querySelector('td:first-child')
      return td ? { due: td.dataset.due, ro: !!ro, color: ro ? getComputedStyle(ro).color : '', band: first ? getComputedStyle(first).boxShadow : '' } : null
    }, no)
    const overdueCell = await waitFor(async () => { const v = await dueCell(no1); return v?.due === 'overdue' && v.ro ? v : null }, 20000, '仕分け済みカードの納期超過のセル')
    ok(`仕分け済み(読むだけ)の納期セルも納期超過で赤い(${overdueCell.color})`, overdueCell.color === 'rgb(181, 70, 43)')
    ok('納期超過の行は行頭に赤い帯が付く', /rgb\(181, 70, 43\)/.test(overdueCell.band) && /6px/.test(overdueCell.band))
    const putsBefore = g.calls.filter((x) => x.method === 'PUT' && x.id === in1.id).length
    const lotBefore = await cardField(a, c1, 'lot')
    await a.evaluate((id) => window.__qcEditor.updateShape(id, { lot: 'L-SORTED' }), c1) // 画面を通らない直し(古い画面など)
    ok('仕分け済みの受付への直しは送らず、gembase の値に戻して「仕分け後は朝の画面で直してください」', await waitFor(() => a.evaluate(([id, lot]) => { const k = window.__qcEditor.getShape(id); return k.lot === lot && k.syncState === '' && k.syncError === '仕分け後は朝の画面で直してください' }, [c1, lotBefore])) && g.calls.filter((x) => x.method === 'PUT' && x.id === in1.id).length === putsBefore && itemValue(intakeOf(in1.id), 'lot') === lotBefore)
    await a.fill(field('title'), '仕分け後の件名')
    ok('ボードだけの欄(件名)は仕分け後も直せ、相手にも届く', await waitFor(() => b.evaluate((id) => window.__qcEditor.getShape(id)?.title === '仕分け後の件名', c1)))

    // 受付に紐付いたカードを複製しても、押すまで gembase に受付を作らない
    const intakesBefore = g.intakes().length
    const dupId = await a.evaluate((id) => window.__qcEditor.duplicate([id])[0], c1)
    ok('複製したカードは番号・受付・仕分けの印を持たず、下書き で止まる', await waitFor(() => a.evaluate((id) => { const k = window.__qcEditor.getShape(id); return !!k && k.no === '' && k.gembaseId === '' && k.sortedAt === '' && k.sendHeld === true && k.syncState === '下書き' }, dupId)))
    ok('複製しただけでは gembase に受付は増えない', await holdsAcrossPulls(g, () => g.intakes().length === intakesBefore))
    await a.evaluate((id) => window.__qcEditor.deleteShapes([id]), dupId) // 依頼カードは消さずにボードから外す
    ok('複製したカードを外しても、受付は増えない', await waitFor(() => a.evaluate((id) => window.__qcEditor.getShape(id)?.archived === true, dupId)) && g.intakes().length === intakesBefore)

    g.changeIntake(in1.id, { sorted_at: '' })
    ok('仕分けが戻されれば(朝の画面の差戻し)、また直せる', await waitFor(async () => (await a.evaluate((id) => window.__qcEditor.getShape(id).sortedAt === '', c1)) && (await a.locator(field('project')).isEnabled()), 20000, 'sortedAt が空'))
    await a.evaluate(() => window.__qcEditor.selectNone())
  }

  // PDF 図面: ページを画像にしてボードへ
  {
    const pdf = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >> endobj
4 0 obj << /Length 30 >> stream
0 0 1 rg 10 10 180 80 re f
endstream
endobj
trailer << /Root 1 0 R >>
%%EOF`
    await b.evaluate(async (pdfText) => {
      const dt = new DataTransfer()
      dt.items.add(new File([pdfText], 'zumen-A.pdf', { type: 'application/pdf' }))
      document.querySelector('.board').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 700, clientY: 400 }))
    }, pdf)
    const img = await waitFor(() => a.evaluate(() => window.__qcEditor.getShapes().find((s) => s.type === 'image' && s.name === 'zumen-A.png') || null), 30000)
    ok(`PDF がページ画像として取り込まれる (${img.w}x${img.h})`, img.w === 600 && img.h === 300)
  }

  // 10 ページを超える PDF は、先頭 10 ページだけ取り込み、何ページ中いくつかを知らせる(③-A65)
  {
    const kids = Array.from({ length: 12 }, (_, i) => `${5 + i} 0 R`).join(' ')
    const pages = Array.from({ length: 12 }, (_, i) => `${5 + i} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >> endobj`).join('\n')
    const pdf12 = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [${kids}] /Count 12 >> endobj\n${pages}\n4 0 obj << /Length 30 >> stream\n0 0 1 rg 10 10 180 80 re f\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF`
    await b.evaluate(async (pdfText) => {
      const dt = new DataTransfer()
      dt.items.add(new File([pdfText], 'multi-p.pdf', { type: 'application/pdf' }))
      document.querySelector('.board').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 300, clientY: 300 }))
    }, pdf12)
    const note = await waitFor(() => b.evaluate(() => document.querySelector('[data-testid="import-note"]')?.textContent ?? ''), 60000, '切り捨ての知らせ')
    ok(`12 ページの PDF は「全 12 ページのうち先頭 10 ページだけ取り込みました」と知らせる(${note.slice(0, 50)})`, /multi-p\.pdf/.test(note) && /全 12 ページのうち先頭 10 ページ/.test(note))
    ok('取り込まれた画像は 10 枚', await waitFor(() => b.evaluate(() => window.__qcEditor.getShapes().filter((s) => s.type === 'image' && /^multi-p_p\d+\.png$/.test(s.name)).length === 10), 60000, '画像 10 枚'))
    await b.click('[data-testid="import-note-close"]')
  }

  // 取り込めなかったファイルは、黙らず理由を出す(③-A64): SVG はサーバーが断る(415)、txt は画像でも PDF でもない
  {
    const before = await b.evaluate(() => window.__qcEditor.getShapes().filter((s) => s.type === 'image').length)
    await b.evaluate(async () => {
      const dt = new DataTransfer()
      dt.items.add(new File(['<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>'], 'drop-test.svg', { type: 'image/svg+xml' }))
      dt.items.add(new File(['memo'], 'memo-test.txt', { type: 'text/plain' }))
      document.querySelector('.board').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 500, clientY: 300 }))
    })
    const note = await waitFor(() => b.evaluate(() => document.querySelector('[data-testid="import-note"]')?.textContent ?? ''), 20000, '取り込めなかった知らせ')
    ok(`SVG のドロップは「この形式は受け付けません」と、取り込めなかったファイル名を出す(${note.slice(0, 40)}…)`, /drop-test\.svg/.test(note) && /この形式は受け付けません/.test(note))
    ok('画像・PDF 以外(txt)は、飛ばしたファイル名を出す', /画像・PDF 以外は取り込めません/.test(note) && /memo-test\.txt/.test(note))
    ok('取り込めなかった物は盤面に画像として置かれない', (await b.evaluate(() => window.__qcEditor.getShapes().filter((s) => s.type === 'image').length)) === before)
    await b.click('[data-testid="import-note-close"]')
    ok('知らせは「閉じる」で消える', (await b.locator('[data-testid="import-note"]').count()) === 0)
  }

  // タブレット幅: サイドバーが折りたたまれ、2 本指でピンチズームできる
  {
    const page = await open('admin1', { viewport: { width: 800, height: 700 }, hasTouch: true })
    ok('狭い画面ではサイドバーが閉じている', (await page.locator('.app[data-sidebar="false"]').count()) === 1)
    await page.click('[data-testid="toggle-sidebar"]')
    ok('☰ でサイドバーが開く', (await page.locator('.app[data-sidebar="true"]').count()) === 1)
    const before = await page.evaluate(() => window.__qcEditor.getSnapshot().camera.scale)
    await page.evaluate(() => {
      const el = document.querySelector('.board')
      const r = el.getBoundingClientRect()
      const fire = (type, id, x, y) => el.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', clientX: r.left + x, clientY: r.top + y, bubbles: true, isPrimary: id === 1 }))
      fire('pointerdown', 1, 300, 300)
      fire('pointerdown', 2, 400, 300)
      fire('pointermove', 1, 250, 300)
      fire('pointermove', 2, 450, 300)
      fire('pointerup', 1, 250, 300)
      fire('pointerup', 2, 450, 300)
    })
    const after = await page.evaluate(() => window.__qcEditor.getSnapshot().camera.scale)
    ok(`ピンチで拡大 (${before.toFixed(2)} → ${after.toFixed(2)})`, after > before * 1.5)
    await page.screenshot({ path: join(shotDir, 'e2e-tablet.png') })
    await page.context().close()
  }

  // 幅 390px(スマホ): ヘッダーの操作がすべて画面の中で押せ、横にはみ出さない。サイドバーは盤面を覆うシートで、盤面の幅を食わない(③-A68)
  {
    const page = await open('admin1', { viewport: { width: 390, height: 844 }, hasTouch: true })
    const inside = () => page.evaluate(() => {
      const W = window.innerWidth
      const H = window.innerHeight
      const bad = []
      for (const el of document.querySelectorAll('.app__header button, .app__header a')) {
        const r = el.getBoundingClientRect()
        const label = (el.textContent || el.dataset.testid || '').trim().slice(0, 12)
        if (r.width === 0 || r.height === 0) bad.push(`${label}: 大きさが無い`)
        else if (r.left < -0.5 || r.right > W + 0.5 || r.top < -0.5 || r.bottom > H + 0.5) bad.push(`${label}: 画面の外 (${Math.round(r.left)}..${Math.round(r.right)} / ${W})`)
      }
      const names = [...document.querySelectorAll('.app__header button, .app__header a')].map((e) => (e.textContent || '').trim())
      return { bad, names, scrollW: document.documentElement.scrollWidth, W }
    })
    const hdr = await inside()
    ok(`390px 幅でヘッダーの操作(${hdr.names.length} 個)がすべて画面の中にある${hdr.bad.length ? ': ' + hdr.bad.join(' / ') : ''}`, hdr.bad.length === 0 && hdr.names.some((n) => /ボード一覧/.test(n)) && hdr.names.some((n) => n === '版') && hdr.names.some((n) => /一覧を(閉じる|開く)/.test(n)) && hdr.names.some((n) => /接続中/.test(n)))
    ok('ページが横にはみ出さない', hdr.scrollW <= hdr.W)
    const smallTaps = await page.evaluate(() => [...document.querySelectorAll('.app__header button, .app__header a')].filter((e) => e.getBoundingClientRect().height < 43.5).map((e) => `${(e.textContent || '').trim().slice(0, 10)}: ${Math.round(e.getBoundingClientRect().height)}px`))
    ok(`ヘッダーのボタンは高さ 44px 以上の押せる大きさ${smallTaps.length ? ': ' + smallTaps.join(' / ') : ''}`, smallTaps.length === 0)
    const boardBefore = await page.locator('.app__board').boundingBox()
    await page.click('[data-testid="toggle-sidebar"]')
    await page.waitForSelector('.app[data-sidebar="true"]')
    const sheet = await page.locator('.app__sidebar').boundingBox()
    const boardAfter = await page.locator('.app__board').boundingBox()
    ok(`サイドバーは盤面を覆うシート(幅 ${Math.round(sheet?.width ?? 0)}px)で、盤面の幅は変わらない(${Math.round(boardBefore.width)} → ${Math.round(boardAfter.width)})`, !!sheet && sheet.width > 200 && sheet.x >= 0 && sheet.x + sheet.width <= 390 && Math.abs(boardAfter.width - boardBefore.width) < 1 && boardAfter.width >= 380)
    ok('サイドバーを開いても、ヘッダーの「閉じる」が押せる', (await inside()).bad.length === 0)
    await page.click('[data-testid="toggle-sidebar"]')
    await page.waitForFunction(() => document.querySelector('.app[data-sidebar="false"]') !== null)
    ok('もう一度押すとシートが閉じる', (await page.locator('.app__sidebar').isVisible()) === false)
    // 版・接続中の人数のポップアップも、画面の幅に収まる
    for (const [btn, pop] of [['[data-testid="versions-btn"]', '[data-testid="versions-pop"]'], ['[data-testid="peers-btn"]', '[data-testid="peers-pop"]']]) {
      await page.click(btn)
      const box = await (await page.waitForSelector(pop)).boundingBox()
      ok(`ポップアップ ${pop} が 390px の画面に収まる(${Math.round(box.x)}..${Math.round(box.x + box.width)})`, box.x >= 0 && box.x + box.width <= 390)
      await page.click(btn)
    }
    await page.screenshot({ path: join(shotDir, 'e2e-phone.png') })
    await page.context().close()
  }

  // 読み込みの失敗を「何も無い」と読み違えない(③-A141)・入り口の失敗(③-A142)・指での操作(③-A144・A145)・入り口のスクロール(③-A146)。幅 390×844
  {
    const page = await open('admin1', { viewport: { width: 390, height: 844 }, hasTouch: true })
    ok('指の操作の画面は (pointer: coarse) になる', await page.evaluate(() => window.matchMedia('(pointer: coarse)').matches))
    // ③-A144: 押す所は 44px 以上(ボード画面で見えているボタン・リンク・チップ)
    const smallTaps = await page.evaluate(() =>
      [...document.querySelectorAll('.btn, .link, .chip')]
        .filter((e) => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0 && getComputedStyle(e).visibility !== 'hidden')
        .filter((e) => e.getBoundingClientRect().height < 43.5 || e.getBoundingClientRect().width < 43.5)
        .map((e) => `${(e.textContent || e.dataset.testid || '').trim().slice(0, 10)}: ${Math.round(e.getBoundingClientRect().width)}x${Math.round(e.getBoundingClientRect().height)}`)
    )
    ok(`指の操作では .btn・.link・.chip が 44px 以上${smallTaps.length ? ': ' + smallTaps.join(' / ') : ''}`, smallTaps.length === 0)
    // ③-A145: つまみは touch-action:none と広い当たり。pointercancel のあとに動かしても高さは変わらない
    // 当たりの大きさは getBoundingClientRect の幅でなく、外縁の点を elementFromPoint で引いて確かめる(親の overflow で切られた半分は、描かれず当たりにもならない)
    const handle = await page.evaluate(() => {
      const h = document.querySelector('[data-testid="drawer-handle"]')
      const d = document.querySelector('.app__drawer').getBoundingClientRect()
      const r = h.getBoundingClientRect()
      const x = r.left + r.width / 2
      return {
        touchAction: getComputedStyle(h).touchAction,
        height: r.height,
        insideDrawer: r.top >= d.top - 0.5,
        topEdge: document.elementFromPoint(x, r.top + 2) === h,
        bottomEdge: document.elementFromPoint(x, r.bottom - 2) === h
      }
    })
    ok(`ドロワーのつまみは touch-action:none で、上端・下端の点とも当たり(24px 以上: ${handle.height}px)`, handle.touchAction === 'none' && handle.height >= 24 && handle.topEdge && handle.bottomEdge)
    ok('ドロワーのつまみはドロワーの上端の内側にあり、盤面のツールバーのボタンの上を奪わない', handle.insideDrawer)
    const resizer = await page.evaluate(() => {
      const h = document.querySelector('.grid__resizer')
      if (!h) return null
      const r = h.getBoundingClientRect()
      const y = r.top + r.height / 2
      return { touchAction: getComputedStyle(h).touchAction, width: r.width, leftEdge: document.elementFromPoint(r.left + 2, y) === h, rightEdge: document.elementFromPoint(r.right - 2, y) === h }
    })
    ok(`列幅のつまみも touch-action:none で、左端・右端の点とも当たり(24px 以上: ${resizer?.width}px)`, !!resizer && resizer.touchAction === 'none' && resizer.width >= 24 && resizer.leftEdge && resizer.rightEdge)
    // ③-A144: 一括バーとその知らせが出ても、一覧の行が残る
    await page.locator('[data-testid="row-check"]').first().check()
    await page.waitForSelector('[data-testid="bulk-bar"]')
    const scrollH = await page.evaluate(() => Math.round(document.querySelector('.sheet__scroll').getBoundingClientRect().height))
    await page.screenshot({ path: join(shotDir, 'e2e-phone-bulk.png') })
    ok(`一括バーが出ても、一覧の行が残る(.sheet__scroll ${scrollH}px)`, scrollH >= 110)
    await page.locator('[data-testid="bulk-clear"]').click()
    const drawerH = () => page.evaluate(() => Math.round(document.querySelector('.app__drawer').getBoundingClientRect().height))
    const h0 = await drawerH()
    await page.evaluate(() => {
      const h = document.querySelector('[data-testid="drawer-handle"]')
      const r = h.getBoundingClientRect()
      const at = (y) => ({ pointerId: 7, pointerType: 'touch', clientX: r.left + 100, clientY: y, bubbles: true, isPrimary: true })
      h.dispatchEvent(new PointerEvent('pointerdown', at(r.top + 10)))
      window.dispatchEvent(new PointerEvent('pointermove', at(r.top - 40)))
      window.dispatchEvent(new PointerEvent('pointercancel', at(r.top - 40)))
    })
    const h1 = await drawerH()
    await page.evaluate(() => {
      const r = document.querySelector('[data-testid="drawer-handle"]').getBoundingClientRect()
      window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, pointerType: 'touch', clientX: r.left + 100, clientY: r.top - 200, bubbles: true, isPrimary: true }))
    })
    const h2 = await drawerH()
    ok(`ドロワーは縦ドラッグで高さが変わり(${h0} → ${h1})、pointercancel のあとは指が動いても変わらない(${h2})`, h1 > h0 && h2 === h1)

    // ③-A141: 履歴・版・雛形の取得が 401 のとき、「まだありません」でなく理由とログインのリンクが出る
    const lost = { status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'ログインが必要です' }) }
    await page.route(/\/api\/rooms\/[^/]+\/history/, (r) => r.fulfill(lost))
    await page.route(/\/api\/rooms\/[^/]+\/versions/, (r) => r.fulfill(lost))
    await page.route(/\/api\/templates$/, (r) => r.fulfill(lost))
    await page.evaluate((id) => window.__qcEditor.select(id), c1)
    await page.click('[data-testid="toggle-sidebar"]') // 狭い画面ではサイドバー(編集欄・履歴)はシート
    await page.waitForSelector('.app[data-sidebar="true"]')
    await page.click('[data-testid="toggle-history"]')
    await page.waitForSelector('[data-testid="history-error"]')
    ok('変更履歴が 401 で読めないと「もう一度ログイン」が出て、「履歴はまだありません」とは言わない', (await page.locator('[data-testid="history"] [data-testid="login-again"]').count()) === 1 && !/履歴はまだありません/.test(await page.textContent('[data-testid="history"]')))
    await page.click('[data-testid="toggle-sidebar"]') // シートを閉じてから、ヘッダーの版を開く
    await page.waitForSelector('.app[data-sidebar="false"]')
    await page.click('[data-testid="versions-btn"]')
    await page.waitForSelector('[data-testid="versions-error"]')
    ok('版の一覧が 401 で読めないと「もう一度ログイン」が出て、「保存した版はまだありません」とは言わない', (await page.locator('[data-testid="versions-pop"] [data-testid="login-again"]').count()) === 1 && !/保存した版はまだありません/.test(await page.textContent('[data-testid="versions-pop"]')))
    await page.click('[data-testid="versions-btn"]')
    await page.click('[data-testid="tpl-btn"]')
    await page.waitForSelector('[data-testid="tpl-error"]')
    ok('自作の雛形が 401 で読めないと「もう一度ログイン」が出る', (await page.locator('[data-testid="tpl-pop"] [data-testid="login-again"]').count()) === 1)
    await page.screenshot({ path: join(shotDir, 'e2e-phone-errors.png') })
    await page.context().close()
  }
  // 入り口: 状態を確かめられない・一覧が読めないときの出方、画面が低いときのスクロール(③-A142・A146)
  {
    const adminCk = await loginCookie('admin1')
    const [ckName, ckValue] = [adminCk.slice(0, adminCk.indexOf('=')), adminCk.slice(adminCk.indexOf('=') + 1)]
    const withCookie = async (viewport) => {
      const ctx = await browser.newContext({ viewport, hasTouch: true })
      await ctx.addCookies([{ name: ckName, value: ckValue, url: BASE }])
      return ctx
    }
    // me() が 500: ログインの欄に落とさず、理由と再読み込みを出す
    {
      const ctx = await withCookie({ width: 390, height: 844 })
      await ctx.route(/\/api\/auth\/me$/, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{}' }))
      const p = await ctx.newPage()
      await p.goto(`${BASE}/`)
      await p.waitForSelector('[data-testid="error-note"]')
      ok('/api/auth/me が 500 のとき、ログインの欄に落とさず、理由と「再読み込み」を出す', (await p.locator('input[type="password"]').count()) === 0 && (await p.locator('[data-testid="reload"]').count()) === 1 && /ログインの状態を読めませんでした/.test(await p.textContent('[data-testid="error-note"]')))
      await ctx.close()
    }
    // 一覧が 401: 生の英語でなく、ErrorNote とログインのリンク
    {
      const ctx = await withCookie({ width: 390, height: 844 })
      await ctx.route(/\/api\/rooms$/, (r) => (r.request().method() === 'GET' ? r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ error: 'ログインが必要です' }) }) : r.continue()))
      const p = await ctx.newPage()
      await p.goto(`${BASE}/`)
      await p.waitForSelector('[data-testid="error-note"]')
      ok('ボード一覧が 401 のとき、ErrorNote(role=alert)に「もう一度ログイン」が付く', (await p.locator('[data-testid="error-note"][role="alert"] [data-testid="login-again"]').count()) === 1 && !/rooms: 401/.test(await p.textContent('.landing')))
      await ctx.close()
    }
    // ③-A146: 低い画面(390×500)で、ボードが 40 並んでも最後まで届く。上端も切れない
    {
      const ctx = await withCookie({ width: 390, height: 500 })
      const many = Array.from({ length: 40 }, (_, i) => ({ id: `b_fake${i}`, name: `並びの試験${i + 1}`, createdAt: '2026-01-01T00:00:00.000Z' }))
      await ctx.route(/\/api\/rooms$/, (r) => (r.request().method() === 'GET' ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(many) }) : r.continue()))
      const p = await ctx.newPage()
      await p.goto(`${BASE}/`)
      await p.waitForFunction(() => document.querySelectorAll('.rooms li').length === 40)
      const top = await p.evaluate(() => ({ cardTop: document.querySelector('.landing__card').getBoundingClientRect().top, scrollable: document.querySelector('.landing').scrollHeight > document.querySelector('.landing').clientHeight }))
      ok(`低い画面でも入り口の上端が切れず(${Math.round(top.cardTop)}px)、.landing がスクロールできる`, top.cardTop >= -0.5 && top.scrollable)
      const last = p.locator('.rooms li >> nth=39 >> button >> nth=0')
      await last.scrollIntoViewIfNeeded()
      const box = await last.boundingBox()
      ok(`40 番目のボードに scrollIntoView で届き、画面の中に入る(y ${Math.round(box.y)}..${Math.round(box.y + box.height)} / 500)`, box.y >= 0 && box.y + box.height <= 500)
      ok('ページ全体は横にも縦にもはみ出さない(中でスクロールする)', await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.documentElement.scrollHeight <= window.innerHeight))
      await p.screenshot({ path: join(shotDir, 'e2e-landing-low.png') })
      await ctx.close()
    }
  }

  for (const p of [a, b]) {
    await p.evaluate(() => {
      window.__qcEditor.selectNone()
      window.__qcEditor.zoomToFit()
    })
  }
  await a.waitForTimeout(500)
  await a.screenshot({ path: join(shotDir, 'e2e-a.png') })
  await b.screenshot({ path: join(shotDir, 'e2e-b.png') })

  // ---- 依頼カードは確認なしにボードから外れない(③-A60) ------------------------------------
  {
    const id = await a.evaluate(() => {
      const ed = window.__qcEditor
      const s = ed.createShape({ type: 'request-card', x: 3000, y: 3000, partNo: 'Z9-KEEP' })
      return s.id
    })
    const centre = async () => {
      await a.evaluate((i) => { const ed = window.__qcEditor; ed.zoomTo(i); ed.selectNone(); ed.setTool('select') }, id)
      await settle(a)
      return a.evaluate((i) => { const ed = window.__qcEditor; const s = ed.getShape(i); return ed.pageToScreen({ x: s.x + s.w / 2, y: s.y + s.h / 2 }) }, id)
    }
    const archived = () => a.evaluate((i) => !!window.__qcEditor.getShape(i)?.archived, id)
    let at = await centre()
    // 消しゴムでなぞっても、依頼カードは対象にならない
    await a.evaluate(() => window.__qcEditor.setTool('eraser'))
    await a.mouse.move(at.x - 40, at.y)
    await a.mouse.down()
    await a.mouse.move(at.x + 40, at.y, { steps: 8 })
    await a.mouse.up()
    await settle(a)
    ok('消しゴムでなぞっても依頼カードはボードに残る', !(await archived()) && (await a.evaluate((i) => !!window.__qcEditor.getShape(i), id)))
    // Delete は枚数つきの確認を出す。取り消すと外れない・承知すると外れる
    at = await centre()
    await a.evaluate((i) => { document.activeElement?.blur?.(); window.__qcEditor.select(i) }, id)
    let msg = ''
    a.once('dialog', (d) => { msg = d.message(); void d.dismiss() })
    await a.keyboard.press('Delete')
    ok(`Delete は枚数つきの確認を出す: ${msg.slice(0, 24)}…`, /^1 枚の依頼カードをボードから外します/.test(msg))
    ok('確認を取り消すとカードは外れない', !(await archived()))
    a.once('dialog', (d) => void d.accept())
    await a.keyboard.press('Delete')
    ok('確認を承知するとカードがボードから外れる(archived)', await waitFor(archived))
    await a.evaluate((i) => window.__qcEditor.updateShapes([{ id: i, patch: { archived: false } }]), id)
    ok('外したカードを戻せる(後片付け)', !(await archived()))
    // 切り取りは依頼カードでは無効(右クリックのメニューも押せない・Ctrl+X でも外れない)
    await centre()
    await a.evaluate((i) => window.__qcEditor.select(i), id)
    const n = await a.evaluate((i) => window.__qcEditor.cut([i]), id)
    ok('切り取りは依頼カードでは何もしない(0 件・外れない)', n === 0 && !(await archived()))
    // Ctrl+X は、カードだけでも、ほかの図形と混ぜても、切り取らず理由を知らせる(黙って何も起きない、をしない)
    for (const mixed of [false, true]) {
      let cutMsg = ''
      a.once('dialog', (d) => { cutMsg = d.message(); void d.dismiss() })
      await a.evaluate(([i, mix]) => {
        document.activeElement?.blur?.()
        const ed = window.__qcEditor
        if (mix) ed.createShape({ id: 's_cutmix', type: 'rect', x: 3000, y: 3200, w: 40, h: 40 })
        ed.select(mix ? [i, 's_cutmix'] : i)
      }, [id, mixed])
      await a.keyboard.press('Control+x')
      ok(`Ctrl+X は依頼カードを切り取らず、理由を知らせる(${mixed ? '図形と混ぜた選択' : 'カードだけ'})`, /切り取れません/.test(cutMsg) && !(await archived()) && (await a.evaluate(() => !!window.__qcEditor.getShape('s_cutmix')) === mixed))
    }
    await a.evaluate(() => window.__qcEditor.deleteShapes(['s_cutmix']))
    await a.evaluate((i) => window.__qcEditor.select(i), id)
    await a.mouse.click(at.x, at.y, { button: 'right' })
    await a.waitForSelector('[data-testid="context-menu"]')
    ok('右クリックの「切り取り」は依頼カードで押せない', await a.locator('[data-testid="context-menu"] button:has-text("切り取り")').isDisabled())
    await a.keyboard.press('Escape')
    await a.evaluate((i) => { window.__qcEditor.selectNone(); window.__qcEditor.deleteShapes([i]) }, id)
  }

  // 永続化
  const files = await waitFor(() => {
    const f = readdirSync(join(dataDir, 'rooms'))
    return f.some((x) => x.endsWith('.yjs')) ? f : null
  })
  ok(`永続化: ${files.filter((f) => f.endsWith('.yjs'))}`, true)

  // 開き直しても内容が残る(ログインし直して、同じボードへ入る)
  {
    const page = await open('admin1')
    const n = await waitFor(() => page.evaluate(() => { const n = window.__qcEditor.getShapes().length; return n > 0 ? n : null }))
    ok(`再接続で図形が復元される (${n} 件)`, n >= 4)
    ok('再接続でも、カードの受付番号と受付への紐付けが残っている', await waitFor(() => page.evaluate(([id, no, gid]) => { const k = window.__qcEditor.getShape(id); return !!k && k.no === no && k.gembaseId === gid && k.syncState === '' }, [c1, no1, in1.id])))
    await page.context().close()
  }

  // 秘密の扱い: トークン・パスワードは、ログにも、保存したデータにも出ない
  {
    const secrets = [INTAKE_TOKEN, REQUEST_TOKEN, PW]
    ok('サーバーのログにトークン・パスワードが出ていない', secrets.every((s) => !serverLog.includes(s)))
    ok('サーバーのログに「想定外の失敗」や例外が出ていない', !/想定外|TypeError|ReferenceError|UnhandledPromiseRejection/.test(serverLog))
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
    const saved = walk(dataDir)
    ok(`保存したデータ(${saved.length} ファイル: ボード・履歴・版・アップロード)にトークン・パスワードが入っていない`, saved.length > 0 && saved.every((f) => secrets.every((s) => !readFileSync(f).includes(s))))
  }
  // ---- 同期の失敗・待ちは、盤面で札を読まなくても分かる(③-A67) ------------------------------
  {
    // gembase の側で受付が消えたカード = 読み戻しで エラー。同じ盤面に、同期済みのカードがあっても印は付かない
    const mk = await api(`/api/rooms/${roomId}/requests`, { method: 'POST', cookie: await cookieOf(a), body: { project: '試験工事', requester: 'admin1', partNo: 'Z9-FLAG', inspMethod: '外観', dueDate: isoDay(30), priority: '通常', images: [] } })
    ok('印の試験用の依頼を出せる', mk.status === 201)
    const flagId = (await mk.json()).id
    const flagIntake = await waitFor(() => g.intakes().find((r) => itemValue(r, 'target_id') === 'Z9-FLAG') ?? null, 20000, '受付ができる')
    await waitFor(() => a.evaluate((id) => window.__qcEditor.getShape(id)?.syncState === '', flagId), 20000, '同期済み')
    ok('同期済みのカードには印が無い', !(await a.evaluate((id) => window.__qcSyncFlags('error').includes(id) || window.__qcSyncFlags('warn').includes(id) || window.__qcSyncFlags('pending').includes(id), flagId)))
    g.removeIntake(flagIntake.id)
    ok('受付が消えるとカードは エラー になる', await waitFor(() => a.evaluate((id) => window.__qcEditor.getShape(id)?.syncState === 'エラー', flagId), 30000, 'エラー'))
    ok('エラーのカードに、盤面の印(sync-flag-error)が出る', await waitFor(() => a.evaluate((id) => window.__qcSyncFlags('error').includes(id), flagId)))
    // 縮小しても、枠の色が画素に残る(札の文字は読めなくなっても、赤い破線の枠で分かる)
    const reds = async () => {
      await a.evaluate((id) => { const ed = window.__qcEditor; ed.zoomTo(id); ed.selectNone(); ed.setCamera({ scale: 0.15 }) }, flagId)
      await settle(a)
      await a.evaluate((id) => { const ed = window.__qcEditor; const s = ed.getShape(id); const c = ed.pageToScreen({ x: s.x + s.w / 2, y: s.y + s.h / 2 }); const v = ed.getViewport(); ed.setCamera({ x: ed.getSnapshot().camera.x + (v.w / 2 - c.x), y: ed.getSnapshot().camera.y + (v.h / 2 - c.y) }) }, flagId)
      await settle(a)
      return a.evaluate((id) => {
        const ed = window.__qcEditor
        const s = ed.getShape(id)
        const p0 = ed.pageToScreen({ x: s.x, y: s.y })
        const p1 = ed.pageToScreen({ x: s.x + s.w, y: s.y + s.h })
        const rect = document.querySelector('.board').getBoundingClientRect()
        let n = 0
        for (const cv of document.querySelectorAll('.board canvas')) {
          const k = cv.width / rect.width
          const ctx = cv.getContext('2d')
          const x = Math.max(0, Math.floor((p0.x - 4) * k)), y = Math.max(0, Math.floor((p0.y - 8) * k))
          const w = Math.max(1, Math.ceil((p1.x - p0.x + 14) * k)), h = Math.max(1, Math.ceil((p1.y - p0.y + 16) * k))
          const data = ctx.getImageData(x, y, Math.min(w, cv.width - x), Math.min(h, cv.height - y)).data
          for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 200 && data[i] > 150 && data[i + 1] < 120 && data[i + 2] < 100) n++
        }
        return n
      }, flagId)
    }
    const n = await reds()
    ok(`縮小(15%)でも、エラーのカードの赤い枠が描かれている(赤い画素 ${n})`, n >= 15)
    await a.evaluate((id) => window.__qcEditor.zoomTo(id), flagId)
    // 一覧の「要対応 N」と絞り込み
    const att = await waitFor(() => a.evaluate(() => document.querySelector('[data-testid="attention-count"]')?.textContent ?? ''), 20000, '要対応の件数')
    const attN = Number(att.replace(/\D+/g, ''))
    ok(`一覧の見出しに「要対応 N」の件数が出る(${att})`, attN >= 1)
    await a.click('[data-testid="attention-count"]')
    ok('「要対応」を押すと、エラー・下書き・旧番号のカードだけに絞られる', await waitFor(async () => (await a.locator('[data-testid="sheet-row"]').count()) === attN, 10000, '絞り込みの行数'))
    await a.click('[data-testid="attention-count"]')
    ok('もう一度押すと絞り込みが外れる', await waitFor(async () => (await a.locator('[data-testid="sheet-row"]').count()) > attN, 10000, '絞り込み解除'))
    // 納期超過の行は 至急 の印を失わず(帯が 2 本)、間近は色だけでなく太字+下線でも分かる(③-A63 follow-up)
    const flagNo = await a.evaluate((id) => window.__qcEditor.getShape(id).no, flagId)
    const rowInfo = (no) => a.evaluate((n) => {
      const row = [...document.querySelectorAll('[data-testid="sheet-row"]')].find((r) => r.querySelector('td[data-col="no"]')?.textContent?.trim() === n)
      if (!row) return null
      const td = row.querySelector('td[data-col="dueDate"]')
      const el = td.querySelector('input, .grid__ro')
      const cs = getComputedStyle(el)
      return { due: row.dataset.due, priority: row.dataset.priority, band: getComputedStyle(row.querySelector('td:first-child')).boxShadow, weight: Number(cs.fontWeight), deco: cs.textDecorationLine }
    }, no)
    await a.evaluate(([id, d]) => window.__qcEditor.updateShape(id, { priority: '至急', dueDate: d }), [flagId, isoDay(-2)])
    const both = await waitFor(async () => { const v = await rowInfo(flagNo); return v && v.due === 'overdue' && v.priority === '至急' ? v : null }, 15000, '至急かつ納期超過の行')
    ok(`納期超過 + 至急 の行は、帯を 2 本(納期と至急)持つ(${both.band.slice(0, 60)})`, (both.band.match(/rgb\(181, 70, 43\)/g) ?? []).length >= 2)
    await a.evaluate(([id, d]) => window.__qcEditor.updateShape(id, { priority: '通常', dueDate: d }), [flagId, isoDay(1)])
    const soon = await waitFor(async () => { const v = await rowInfo(flagNo); return v && v.due === 'soon' ? v : null }, 15000, '納期間近の行')
    ok(`納期間近のセルは色だけでなく太字+下線(weight ${soon.weight}, ${soon.deco})`, soon.weight >= 600 && /underline/.test(soon.deco))
    await a.evaluate((id) => { window.__qcEditor.selectNone(); window.__qcEditor.deleteShapes([id]) }, flagId)
  }

  // ---- サーバーを再起動したあと、開きっぱなしの画面はログインへ戻る(③-A58) ----------------------
  // 最後に置く(サーバーを止めて起こし直すので、ここから先のログ・保存データの検査はしない)
  {
    const page = await open('admin1')
    // 入力中の文字は、切れる直前に確定される(読み取り専用になっても消えない)
    await page.evaluate(() => {
      const ed = window.__qcEditor
      ed.zoomToFit()
      const t = ed.createShape({ id: 's_typing', type: 'text', x: 20, y: 20, w: 200, text: '' })
      ed.setEditing(t.id)
    })
    await page.waitForSelector('[data-testid="text-editor"]')
    await page.fill('[data-testid="text-editor"]', '切れる直前の入力')
    killServer()
    await waitFor(() => server.exitCode !== null || server.signalCode !== null, 15000, 'サーバーが止まる')
    const bannerText = () => page.evaluate(() => document.querySelector('.board-banner')?.textContent ?? '')
    ok('サーバーが止まると、帯に「この間の変更は保存されません」と出る', await waitFor(async () => /保存されません/.test(await bannerText()), 20000, '帯の文'))
    ok('入力中の文字は切れても残っている(確定されている)', (await page.evaluate(() => window.__qcEditor.getShape('s_typing')?.text)) === '切れる直前の入力')
    // 一覧・サイドバーも「つながるまで編集できない」状態になる(入力欄が生きたまま、打った文字が戻る、をしない)
    ok('切れている間、一覧のセルは入力欄でなく、「+ 依頼」・一括変更は出ず、編集できない旨が出る', await waitFor(async () => (await page.locator('.grid input[data-col], .grid select[data-col]').count()) === 0 && (await page.locator('[data-testid="sheet-add"]').count()) === 0 && (await page.locator('[data-testid="add-card"]').count()) === 0 && (await page.locator('[data-testid="offline-hint"]').count()) >= 1, 10000, '一覧が読み取り専用'))
    // 切れている間のドロップは、置けなかったと知らせる(置けた枚数に数えない)
    await page.evaluate(async () => {
      const dt = new DataTransfer()
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'offline-drop.png', { type: 'image/png' }))
      document.querySelector('.board').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 300, clientY: 300 }))
    })
    const offNote = await waitFor(() => page.evaluate(() => document.querySelector('[data-testid="import-note"]')?.textContent ?? ''), 10000, '切れている間のドロップの知らせ')
    ok('切れている間のドロップは、取り込めなかったファイルと理由が出る', /offline-drop\.png/.test(offNote) && /編集できません/.test(offNote) && !/件は取り込めました/.test(offNote))
    ok('切れている間は編集ツールが使えない(描画ツールを選べず、選択に戻る)', await page.evaluate(() => { const ed = window.__qcEditor; ed.setTool('draw'); return ed.getSnapshot().readonly === true && ed.getSnapshot().tool === 'select' }))
    await startServer()
    // セッションはメモリ上なので、起き直したサーバーは古い Cookie を知らない。再接続が捨てられ続けたら、ログイン画面へ(?next= つき)
    await page.waitForURL(/\/\?next=/, { timeout: 30000 })
    ok('サーバーを起こし直すと、開いたままの画面は数秒でログイン画面へ戻る(?next= つき)', /\/\?next=%2Fb%2F/.test(page.url()))
    await page.context().close()
  }

  exitCode = 0
  console.log(`[e2e] OK  ${checks.length} checks  ${process.env.SHOT_DIR ? `screenshots in ${shotDir}` : '(SHOT_DIR 未指定のため画像は終了時に消えます)'}`)
} catch (e) {
  console.error('[e2e] FAILED', e)
  console.error(`[e2e] ここまでに通った検査: ${checks.length} 件`)
  endLine(`script failing (a check or step threw) ${serverText()}`)
  for (const [i, p] of livePages.entries()) {
    try {
      await p.screenshot({ path: join(shotDir, `e2e-failure-${i}.png`) })
    } catch {}
  }
} finally {
  try {
    browserStopAsked = true
    await browser?.close()
  } catch {}
  killServer()
  if (server && server.exitCode === null) {
    await new Promise((resolve) => {
      server.once('exit', resolve)
      setTimeout(resolve, 5000)
    })
  }
  try {
    await fakeGembase?.close()
  } catch {}
  try {
    await fakeCognito?.close()
  } catch {}
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch (e) {
    console.error('[e2e] 一時フォルダを消せませんでした', root, e.message)
  }
}
process.exit(exitCode)
