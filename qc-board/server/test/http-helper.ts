/**
 * 試験用の小さな HTTP 呼び出し。Host・Origin を好きな値で送る(組み込みの fetch は付けられない・付け替えられないことがある)。
 */
import { request, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'

export interface Reply {
  status: number
  headers: IncomingHttpHeaders
  text: string
  json(): unknown
}

export interface CallOptions {
  method?: string
  path?: string
  headers?: Record<string, string>
  body?: unknown
  /** JSON として送る生の文字列(壊れた JSON の試験用)。body より優先 */
  rawJson?: string
}

export function call(port: number, options: CallOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...options.headers }
    let payload: string | undefined
    if (options.rawJson !== undefined || options.body !== undefined) {
      payload = options.rawJson ?? JSON.stringify(options.body)
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(Buffer.byteLength(payload))
    }
    const req = request({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path ?? '/', headers, agent: false }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: () => JSON.parse(text) })
      })
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end(payload)
  })
}

export async function listen(server: Server): Promise<number> {
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  return (server.address() as AddressInfo).port
}

export async function close(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((ok) => server.close(() => ok()))
}

export type Attempt = { kind: 'open' } | { kind: 'rejected'; status: number } | { kind: 'dropped' }

/** WebSocket の upgrade を 1 回試す。open / 403 などで断られた(rejected)/ 黙って切られた(dropped) */
export function wsAttempt(port: number, opts: { origin?: string; host?: string; cookie?: string; roomId?: string }): Promise<Attempt> {
  return new Promise((resolve) => {
    const headers: Record<string, string> = {}
    if (opts.host !== undefined) headers['Host'] = opts.host
    if (opts.cookie !== undefined) headers['Cookie'] = opts.cookie
    const wsOpts: { headers: Record<string, string>; origin?: string } = { headers }
    if (opts.origin !== undefined) wsOpts.origin = opts.origin
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/connect/${opts.roomId ?? 'r1'}`, wsOpts)
    ws.on('open', () => {
      resolve({ kind: 'open' })
      ws.close()
    })
    ws.on('unexpected-response', (_req, res) => {
      resolve({ kind: 'rejected', status: res.statusCode ?? 0 })
      res.resume()
      ws.terminate()
    })
    ws.on('error', () => resolve({ kind: 'dropped' }))
  })
}
