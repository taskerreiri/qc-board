/**
 * server/src/index.ts を本当に起動する試験の道具(startup.test.ts・routes-access.test.ts)。本物のネットワーク・本番の設定には触れない。
 */
import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import { createFakeCognito, type FakeUser } from './cognito-fake'
import { close, listen } from './http-helper'

/** 周りの環境変数(QC_*・PORT など)に左右されない、起動用の環境 */
export function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const k of Object.keys(env)) if (k.startsWith('QC_') || k.startsWith('KINTONE') || k === 'PORT') delete env[k]
  return { ...env, ...extra }
}

/**
 * サーバーの起動を待つ上限(waitFor と、起動して終了を待つ spawnSync)。固まりを止めるための物で、速さの確かめではない。
 * この PC では起動 1 回が混んでいない時でも数十秒かかることがある(2026-11-28 実測で最長 90 秒台の試験)(③-A183)
 */
export const SERVER_START_GUARD_MS = 300_000

export async function freePort(): Promise<number> {
  const s = createServer()
  const port = await listen(s)
  await close(s)
  return port
}

/** 子プロセスの出力に marker が出るまで待つ。先に終わったら、出力を付けて投げる */
export async function waitFor(child: ChildProcess, logs: string[], marker: string): Promise<void> {
  const deadline = Date.now() + SERVER_START_GUARD_MS
  while (Date.now() < deadline) {
    if (logs.join('').includes(marker)) return
    if (child.exitCode !== null) throw new Error(`サーバーが先に終了した(${child.exitCode}): ${logs.join('')}`)
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`起動の表示が出なかった: ${logs.join('')}`)
}

/** 作り物の Cognito を localhost の HTTP で立てる(窓口 = / への POST、JWKS = /jwks.json)。起動したサーバーが本物の fetch で叩く */
export async function fakeCognitoOverHttp(users: Record<string, FakeUser>) {
  const server = createServer()
  const port = await listen(server)
  const base = `http://127.0.0.1:${port}`
  const cognito = createFakeCognito({ endpoint: `${base}/`, jwksUri: `${base}/jwks.json` })
  for (const [name, user] of Object.entries(users)) cognito.users.set(name, user)
  server.on('request', (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', async () => {
      const init: RequestInit = { method: req.method ?? 'GET', headers: req.headers as Record<string, string> }
      if (req.method === 'POST') init.body = Buffer.concat(chunks).toString('utf8')
      try {
        const reply = await cognito.fetchImpl(`${base}${req.url}`, init)
        res.writeHead(reply.status, { 'content-type': reply.headers.get('content-type') ?? 'application/json' }).end(await reply.text())
      } catch {
        res.writeHead(500).end('{}')
      }
    })
  })
  return { server, base, cognito }
}
