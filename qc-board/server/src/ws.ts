import type { Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { canOpenRooms, canWrite, type Auth } from './auth'
import { checkHost, checkOrigin } from './origin'
import type { RoomManager } from './rooms'
import { WS_SESSION_ENDED } from '../../shared/vocab'

/** upgrade を断る。応答の 1 行を返してから切る(ブラウザの開発者ツールに 403 と出る) */
function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.on('error', () => undefined)
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy())
}

/**
 * WebSocket 同期: /api/connect/:roomId をログイン済みユーザーだけに開く(閲覧者は読み取り専用)。
 * 認証より先に Host と Origin を見る(同じ端末の別の頁から、Cookie 付きで繋がれるのを断つ)。
 * 接続は sid ごとに覚え、そのセッションが終わったら(ログアウト・期限切れ・失効)切る。
 */
export function attachWebSocket(server: Server, auth: Auth, rooms: RoomManager, guard: { port: number; publicUrl: string }): void {
  const wss = new WebSocketServer({ noServer: true })
  /** sid → 開いている接続 */
  const sockets = new Map<string, Set<WebSocket>>()
  auth.onSessionEnd((sid) => {
    const open = sockets.get(sid)
    sockets.delete(sid)
    for (const ws of open ?? []) ws.close(WS_SESSION_ENDED, 'SESSION_ENDED')
  })
  // 役が下がって部屋を開けなくなったら(グループから管理者が外れた)、開いている接続を閉じる。新しい接続は upgrade の検査で断る(論点 B2)
  auth.onRoleChange((sid, role) => {
    if (canOpenRooms({ name: '', role, sid })) return
    const open = sockets.get(sid)
    sockets.delete(sid)
    for (const ws of open ?? []) ws.close(WS_SESSION_ENDED, 'ROLE_CHANGED')
  })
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
    // 依頼者は部屋の文書(Yjs)を受け取れない(論点 B2)。依頼はフォームの HTTP だけ
    if (!canOpenRooms(user)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      // 部屋を開く前に名簿へ入れる(待っている間にセッションが終わっても、取りこぼさず切れる)
      let mine = sockets.get(user.sid)
      if (!mine) sockets.set(user.sid, (mine = new Set()))
      mine.add(ws)
      ws.once('close', () => {
        const set = sockets.get(user.sid)
        set?.delete(ws)
        if (set?.size === 0) sockets.delete(user.sid)
      })
      rooms
        .get(roomId)
        .then((room) => {
          if (ws.readyState !== ws.OPEN) return // 待っている間にセッションが終わった(切られた)・相手が切った
          if (!room) {
            ws.close(4004, 'NOT_FOUND')
            return
          }
          room.connect(ws, user, !canWrite(user))
        })
        .catch((err) => {
          console.error('[ws] connect failed', err)
          ws.close(1011, 'INTERNAL')
        })
    })
  })
}
