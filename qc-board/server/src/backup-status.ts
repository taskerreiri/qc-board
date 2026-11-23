/**
 * 定期バックアップの見え方(③-A56)。失敗してもログに 1 行出るだけで、「毎日取れているつもりで 2 週間取れていない」が起きた。
 * 最後の試行(いつ・成功か・失敗の種類)と最後の成功を持ち、成功が長く無ければ degraded にする。
 */
const HOUR_MS = 3600_000

export interface LastBackup {
  /** 最後の試行の時刻(ISO) */
  at: string
  ok: boolean
  /** 失敗したときの種類(fs の errno の名前 ENOSPC など。無ければ例外の型の名前)。例外の文(絶対パスが入る)は持たない */
  errorName: string | null
}

export interface BackupHealth {
  /** QC_BACKUP_DIR が設定され、定期実行が有効 */
  enabled: boolean
  lastBackup: LastBackup | null
  /** 最後の成功の時刻(ISO)。まだ無ければ null */
  lastOkAt: string | null
  /** 有効なのに、成功が窓(24 時間と「間隔 + 1 時間」の長い方)を超えて無い(起動からも数える) */
  degraded: boolean
}

export function errorName(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code)) return code
  return err instanceof Error ? err.name : typeof err
}

export class BackupStatus {
  private last: LastBackup | null = null
  private lastOkMs: number | null = null
  private readonly startedMs: number
  private readonly windowMs: number
  private readonly now: () => number

  constructor(
    private readonly opts: { enabled: boolean; intervalHours: number; now?: () => number }
  ) {
    this.now = opts.now ?? Date.now
    this.startedMs = this.now()
    this.windowMs = Math.max(24 * HOUR_MS, (opts.intervalHours + 1) * HOUR_MS)
  }

  recordSuccess(): void {
    const t = this.now()
    this.lastOkMs = t
    this.last = { at: new Date(t).toISOString(), ok: true, errorName: null }
  }

  recordFailure(err: unknown): void {
    this.last = { at: new Date(this.now()).toISOString(), ok: false, errorName: errorName(err) }
  }

  health(): BackupHealth {
    const since = this.lastOkMs ?? this.startedMs
    return {
      enabled: this.opts.enabled,
      lastBackup: this.last,
      lastOkAt: this.lastOkMs === null ? null : new Date(this.lastOkMs).toISOString(),
      degraded: this.opts.enabled && this.now() - since > this.windowMs
    }
  }
}
