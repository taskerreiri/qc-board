import type { Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { canOpenRooms, canWrite, type Auth } from './auth'
import { checkHost, checkOrigin } from './origin'
import type { RoomManager } from './rooms'
import { WS_SESSION_ENDED } from '../../shared/vocab'

/** 生存確認(ping)の間隔。ping に 2 回続けて答えない接続は切る(電源を落とした・スリープした端末の接続が、TCP の時間切れまで残って幽霊のカーソルを出さない) */
export const HEARTBEAT_MS = 30_000
/** 1 通の受信の上限。Yjs の更新は小さい(画像は /api/uploads で別に上げる)ので、既定の 100MiB は広すぎる */
export const WS_MAX_PAYLOAD = 16 * 1024 * 1024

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
export function attachWebSocket(
  server: Server,
  auth: Auth,
  rooms: RoomManager,
  guard: { port: number; publicUrl: string },
  opts: { heartbeatMs?: number } = {}
): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD })
  // 生存確認: 間隔ごとに ping を送る。前の間隔の ping に pong が無いまま 2 回続いたら切る(切ると close が出て、在席・名簿から外れる)
  const unanswered = new WeakMap<WebSocket, number>()
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      const missed = unanswered.get(ws) ?? 0
      if (missed >= 2) {
        ws.terminate()
        continue
      }
      unanswered.set(ws, missed + 1)
      try {
        ws.ping()
      } catch {
        ws.terminate()
      }
    }
  }, opts.heartbeatMs ?? HEARTBEAT_MS)
  heartbeat.unref()
  server.on('close', () => clearInterval(heartbeat))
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
    /** セッションと役を(今の値で)見て、通すか断る。rechecked は、役の取り直しを待ったあと */
    const admit = (rechecked: boolean): void => {
      const user = auth.userFromRequest(req)
      if (!user) {
        // 取り直しで失効・グループ外れと分かった(待つ間のログアウトも)ら 401 を返す。もともとセッションの無い要求は黙って切る
        if (rechecked) rejectUpgrade(socket, 401, 'Unauthorized')
        else socket.destroy()
        return
      }
      // 依頼者は部屋の文書(Yjs)を受け取れない(論点 B2)。依頼はフォームの HTTP だけ
      if (!canOpenRooms(user)) {
        rejectUpgrade(socket, 403, 'Forbidden')
        return
      }
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        ws.on('pong', () => unanswered.set(ws, 0))
        // 上限を超える受信などで ws が error を出す。部屋が開くまでの間に聞き手が居ないとプロセスごと落ちるので、ここで受ける(接続は ws が閉じる)
        ws.on('error', () => undefined)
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
    }
    // 取り直しの時期なら、役を見直してから通す(Host・Origin の検査と、Cookie の署名・セッションの確認より後)
    const due = auth.sidDueForRefresh(req)
    if (due === null) {
      admit(false)
      return
    }
    // 待つ間に相手が切れても、聞き手の無い error でプロセスを落とさない
    socket.on('error', () => undefined)
    auth
      .credentialFor(due)
      .then(() => {
        if (!socket.destroyed) admit(true)
      })
      .catch((err) => {
        console.error(`[ws] upgrade failed (${err instanceof Error ? err.name : typeof err})`)
        socket.destroy()
      })
  })
}
