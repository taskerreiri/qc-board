import { Router } from 'express'
import type { Auth } from './auth'
import type { SyncHealth } from './gembase/sync-context'
import type { RoomManager } from './rooms'

/** 認証なしで返す物。プロセスが生きている(HTTP が返る)ことと、件数・degraded の真偽だけ。部屋の id・理由・時刻は入れない */
export interface PublicHealth {
  /** プロセスが生きている。壊れた部屋・gembase の不調では false にしない(アップグレードの待ち合わせなどが、これを理由に止まらないよう) */
  ok: true
  version: string
  /** 部屋の読込・保存か gembase の読み戻しに、気づくべき不調がある(詳細は管理者の /api/health/detail) */
  degraded: boolean
  rooms: number
  roomFailures: number
  roomRecovered: number
  persistFailures: number
}

export interface DetailHealth extends PublicHealth {
  roomStore: ReturnType<RoomManager['health']>
  sync: SyncHealth
}

export interface HealthSource {
  rooms: Pick<RoomManager, 'health' | 'openCount'>
  sync: { health(): SyncHealth }
  version: string
}

export function detailHealth(src: HealthSource): DetailHealth {
  const store = src.rooms.health()
  const sync = src.sync.health()
  return {
    ok: true,
    version: src.version,
    degraded: store.failed.length > 0 || store.persistFailing || !sync.ok,
    rooms: src.rooms.openCount(),
    roomFailures: store.failed.length,
    roomRecovered: store.recovered.length,
    persistFailures: store.persistFailures,
    roomStore: store,
    sync
  }
}

export function publicHealth(src: HealthSource): PublicHealth {
  const { ok, version, degraded, rooms, roomFailures, roomRecovered, persistFailures } = detailHealth(src)
  return { ok, version, degraded, rooms, roomFailures, roomRecovered, persistFailures }
}

/**
 * 死活監視。`GET /api/health`(認証不要)は publicHealth だけ。部屋の id・壊れた物の写しの名前・errno・失敗の種類と時刻は、
 * 管理者のセッションがある `GET /api/health/detail` にだけ出す
 */
export function healthRoutes(auth: Auth, src: HealthSource): Router {
  const r = Router()
  r.get('/api/health', (_req, res) => {
    res.json(publicHealth(src))
  })
  r.get('/api/health/detail', auth.require('admin'), (_req, res) => {
    res.json(detailHealth(src))
  })
  return r
}
