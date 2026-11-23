import { Router } from 'express'
import type { Auth } from './auth'
import type { BackupHealth } from './backup-status'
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
  /** 定期バックアップの最後の試行と最後の成功(管理者だけ。公開の応答には degraded に畳んで入る) */
  backup: BackupHealth
}

export interface HealthSource {
  rooms: Pick<RoomManager, 'health' | 'openCount'>
  sync: { health(): SyncHealth }
  /** 定期バックアップの状態。無ければ(試験など)バックアップは無効とみなす */
  backup?: { health(): BackupHealth }
  version: string
}

export function detailHealth(src: HealthSource): DetailHealth {
  const store = src.rooms.health()
  const sync = src.sync.health()
  const backup = src.backup?.health() ?? { enabled: false, lastBackup: null, lastOkAt: null, degraded: false }
  return {
    ok: true,
    version: src.version,
    degraded: store.failed.length > 0 || store.persistFailing || !sync.ok || backup.degraded,
    rooms: src.rooms.openCount(),
    roomFailures: store.failed.length,
    roomRecovered: store.recovered.length,
    persistFailures: store.persistFailures,
    roomStore: store,
    sync,
    backup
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
