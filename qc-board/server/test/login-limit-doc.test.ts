/**
 * docs/security.md の「全員が入れなくなる場合と戻し方」の試験(2026-11-28 の決め: 全体の上限 100 回は残し、
 * 止まる場合と戻し方を人が読む所に書く)。文書が一言を落とさないことと、書いた場合分けが実装でそのとおりに動くことを確かめる。
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import express from 'express'
import { AuthError, type Auth } from '../src/auth'
import { authRoutes } from '../src/routes/auth'
import { trustFrontProxy } from '../src/ratelimit'

const security = readFileSync(resolve(import.meta.dirname, '..', '..', 'docs', 'security.md'), 'utf8')

/** `### <見出し>` から次の見出しか区切りまでの本文 */
function subsection(title: string): string {
  const start = security.indexOf(`\n### ${title}`)
  assert.ok(start >= 0, `見出し ${title} が無い`)
  const rest = security.slice(start + 1)
  const next = rest.search(/\n(?:#{2,3} |---)/)
  return next < 0 ? rest : rest.slice(0, next)
}

test('security.md: 全員が入れなくなる場合(前段なしは 1 人、前段ありでも IP 2 つ、IP が 1 つに見える前段)を書く', () => {
  const s = subsection('全員がログインできなくなる場合と戻し方')
  assert.match(s, /前段が無い構成.*1 人/)
  assert.match(s, /13 個以上の利用者名/)
  assert.match(s, /IP が 1 つだけでは全体の上限に届かない/)
  assert.match(s, /時間を合わせれば 2 つの IP/)
  assert.match(s, /前段を通らずに直に届く.*1 人で全体の上限に届く/)
  assert.match(s, /全員が 1 つの IP に見える.*30 回/)
  assert.match(s, /ログイン済みの人はそのまま使える/)
})

test('security.md: 戻し方は、待つ(10 分)か、起動し直す。起動し直しで失うものと、送り手が残れば再び止まることを書く', () => {
  const s = subsection('全員がログインできなくなる場合と戻し方')
  assert.match(s, /待つ.*10 分/)
  assert.match(s, /Stop-ScheduledTask -TaskName QcBoard/)
  assert.match(s, /Start-ScheduledTask -TaskName QcBoard/)
  assert.match(s, /全員のセッションが消える/)
  assert.match(s, /約 1 秒の編集/)
  assert.match(s, /送り手が残っていれば.*また止まる/)
  assert.match(s, /誰が送ったかは記録しない/)
  // 起動し直せないときは、監視を止める保守の手順へ(監視が起動し直してしまわないように)
  assert.match(s, /前の .node. が残っていると起動できない.*QcBoardMonitor.*§4 の「保守で手で止めるとき」/)
  // 資格を gembase に断られたカードは、起動し直してもボード用トークンで送らない
  assert.match(s, /送れていない受付の作成はボード用トークンで送る.*「確認が必要」.*起動し直しても送らない/)
})

test('security.md §10: 全体の上限は残すと決めた(2026-11-28)', () => {
  const row = security.split(/\r?\n/).find((l) => l.startsWith('| 8 | ログインの制限の残り'))
  assert.ok(row, '§10 の 8 の行が無い')
  assert.match(row, /全体の上限は残す\(2026-11-28 の決め\)/)
  assert.match(row, /§2/)
})

test('deploy.md §4: ログインを断られるときの見る所(security.md の節)を指す', () => {
  const deploy = readFileSync(resolve(import.meta.dirname, '..', '..', 'docs', 'deploy.md'), 'utf8')
  const start = deploy.indexOf('\n## 4. 常駐')
  const s4 = deploy.slice(start, deploy.indexOf('\n## 5.', start))
  assert.match(s4, /docs\/security\.md. §2「全員がログインできなくなる場合と戻し方」/)
})

// ---- 書いた場合分けが、実装でそのとおりになること(時計を差し替えて、送る時刻を分で指定する)----

const BASE = Date.parse('2026-11-28T00:00:00Z')

/** パスワードが 'right' なら通り、ほかは失敗になる認証を載せたログインの口 */
async function loginApp(behindProxy: boolean) {
  const auth = {
    async login(username: string, password: string) {
      if (password === 'right') return { cookie: 'sid=x', user: { name: username, role: 'admin' } }
      throw new AuthError('invalid', 'x')
    },
    logout() {},
    require: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  } as unknown as Auth
  const app = express()
  if (behindProxy) app.set('trust proxy', trustFrontProxy)
  app.use(authRoutes(auth, { ipKey: behindProxy }))
  const server: Server = createServer(app)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth/login`
  const login = async (username: string, password: string, ip?: string): Promise<number> => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(ip ? { 'x-forwarded-for': ip } : {}) },
      body: JSON.stringify({ username, password }),
    })
    await r.arrayBuffer()
    return r.status
  }
  let n = 0
  /** 名前を毎回変えて失敗を tries 回送り、数に入った(401 で返った)回数を返す */
  const burst = async (tries: number, ip?: string): Promise<number> => {
    let counted = 0
    for (let i = 0; i < tries; i++) if ((await login(`guess-${n++}`, 'wrong', ip)) === 401) counted++
    return counted
  }
  const close = () => new Promise<void>((done) => void server.close(() => done()))
  return { login, burst, close }
}

async function withClock(run: (at: (minutes: number) => void) => Promise<void>): Promise<void> {
  mock.timers.enable({ apis: ['Date'], now: BASE })
  try {
    await run((minutes) => mock.timers.setTime(BASE + Math.round(minutes * 60_000)))
  } finally {
    mock.timers.reset()
  }
}

const OTHER = '203.0.113.200'

test('前段なし: 8 回ずつなら名前 12 個(96 回)では止まらず、13 個目の失敗で全員が 10 分止まる', () =>
  withClock(async (at) => {
    const app = await loginApp(false)
    try {
      for (let name = 0; name < 12; name++) for (let i = 0; i < 8; i++) assert.equal(await app.login(`name-${name}`, 'wrong'), 401)
      assert.equal(await app.login('legit', 'right'), 200)
      for (let i = 0; i < 4; i++) assert.equal(await app.login('name-12', 'wrong'), 401)
      assert.equal(await app.login('legit', 'right'), 429)
      at(9.9)
      assert.equal(await app.login('legit', 'right'), 429)
      at(10.01)
      assert.equal(await app.login('legit', 'right'), 200)
    } finally {
      await app.close()
    }
  }))

test('前段あり: IP が 1 つでは、どの時刻にまとめて送っても全体の上限に届かない', () =>
  withClock(async (at) => {
    const app = await loginApp(true)
    try {
      for (const minute of [0, 9.99, 10.01, 19.9, 20.01, 30.02, 39.9, 40.02]) {
        at(minute)
        await app.burst(100, '203.0.113.1')
        assert.equal(await app.login('legit', 'right', OTHER), 200, `t=${minute} 分`)
      }
    } finally {
      await app.close()
    }
  }))

test('前段あり: IP が 2 つでも、送る時刻を合わせると全員が止まる', () =>
  withClock(async (at) => {
    const app = await loginApp(true)
    const ips = ['203.0.113.1', '203.0.113.2']
    const both = async (tries: number) => {
      let counted = 0
      for (const ip of ips) counted += await app.burst(tries, ip)
      return counted
    }
    try {
      assert.equal(await both(30), 60)
      assert.equal(await app.login('legit', 'right', OTHER), 200)
      at(19.9)
      assert.equal(await both(29), 58)
      assert.equal(await app.login('legit', 'right', OTHER), 200)
      at(20.01)
      assert.equal(await both(100), 42)
      assert.equal(await app.login('legit', 'right', OTHER), 429)
    } finally {
      await app.close()
    }
  }))

test('前段あり: 前段を通らずに直に届く送り手は、X-Forwarded-For を変えて 1 人で全体の上限に届く', () =>
  withClock(async () => {
    // 試験の送り手は 127.0.0.1 から直に繋ぐので、付けた X-Forwarded-For がそのまま IP の鍵になる
    const app = await loginApp(true)
    try {
      for (let ip = 1; ip <= 3; ip++) assert.equal(await app.burst(30, `203.0.113.${ip}`), 30)
      assert.equal(await app.login('legit', 'right', OTHER), 200)
      assert.equal(await app.burst(30, '203.0.113.4'), 10)
      assert.equal(await app.login('legit', 'right', OTHER), 429)
    } finally {
      await app.close()
    }
  }))

test('前段あり: 全員が 1 つの IP に見えると、30 回の失敗で全員が止まる', () =>
  withClock(async () => {
    const app = await loginApp(true)
    try {
      assert.equal(await app.burst(30, '203.0.113.9'), 30)
      assert.equal(await app.login('legit', 'right', '203.0.113.9'), 429)
    } finally {
      await app.close()
    }
  }))

test('起動し直し(口を作り直す)で数は消える。送り手が残っていれば同じ回数でまた止まる', () =>
  withClock(async () => {
    const first = await loginApp(false)
    try {
      assert.equal(await first.burst(100), 100)
      assert.equal(await first.login('legit', 'right'), 429)
    } finally {
      await first.close()
    }
    const restarted = await loginApp(false)
    try {
      assert.equal(await restarted.login('legit', 'right'), 200)
      assert.equal(await restarted.burst(100), 100)
      assert.equal(await restarted.login('legit', 'right'), 429)
    } finally {
      await restarted.close()
    }
  }))
