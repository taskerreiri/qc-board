import type { Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { canWrite, type Auth } from './auth'
import { checkHost, checkOrigin } from './origin'
import type { RoomManager } from './rooms'

/** upgrade を断る。応答の 1 行を返してから切る(ブラウザの開発者ツールに 403 と出る) */
function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.on('error', () => undefined)
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy())
}

/**
 * WebSocket 同期: /api/connect/:roomId をログイン済みユーザーだけに開く(閲覧者は読み取り専用)。
 * 認証より先に Host と Origin を見る(同じ端末の別の頁から、Cookie 付きで繋がれるのを断つ)。
 */
export function attachWebSocket(server: Server, auth: Auth, rooms: RoomManager, guard: { port: number; publicUrl: string }): void {
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    if (!checkHost(req, guard.port) || !checkOrigin(req, guard.publicUrl)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    // 壊れた URL・壊れたパーセント符号で例外を投げてプロセスごと落とさない
    let roomId: string
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const m = url.pathname.match(/^\/api\/connect\/([^/]+)$/)
      if (!m) {
        socket.destroy()
        return
      }
      roomId = decodeURIComponent(m[1]!)
    } catch {
      socket.destroy()
      return
    }
    const user = auth.userFromRequest(req)
    if (!user) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      rooms
        .get(roomId)
        .then((room) => {
          if (!room) {
            ws.close(4004, 'NOT_FOUND')
            return
          }
          room.connect(ws, user.name, !canWrite(user))
        })
        .catch((err) => {
          console.error('[ws] connect failed', err)
          ws.close(1011, 'INTERNAL')
        })
    })
  })
}
