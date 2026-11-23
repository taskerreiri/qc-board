import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join, resolve } from 'node:path'

/** 数の環境変数。無い・空(前後の空白だけ)なら既定値。数として読めなければ NaN(起動時に checkNumericEnv が断る) */
function numEnv(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name]?.trim()
  return raw === undefined || raw === '' ? fallback : Number(raw)
}

/**
 * 待ち受けポート。既定は持たない(既定ポートの直書きは、ほかのサーバーとぶつかる)。無い・空なら NaN にし、起動時に PORT_REQUIRED_MESSAGE で止める。
 * 文は scripts/windows/run.ps1 の Stop-Setup と同じ(常駐も手で起動も、同じ案内になる)
 */
export const PORT_REQUIRED_MESSAGE = '.env に PORT がありません。~/.claude/PORTS.md から採番して .env に書いてください(. C:/dev/tools/ports.ps1; Get-FreePort -Band proj で空きを調べ、台帳に書く)'
export const PORT_GIVEN = (process.env['PORT']?.trim() ?? '') !== ''
export const PORT = PORT_GIVEN ? Number(process.env['PORT']!.trim()) : NaN

/** 環境変数から読む設定(既定値つき。PORT は除く) */
export const DATA_DIR = resolve(process.env['QC_DATA_DIR'] ?? 'data')
export const UPLOAD_DIR = join(DATA_DIR, 'uploads')
export const CLIENT_DIR = resolve('dist/client')
export const BACKUP_DIR = process.env['QC_BACKUP_DIR'] ? resolve(process.env['QC_BACKUP_DIR']) : ''
export const BACKUP_KEEP = numEnv(process.env, 'QC_BACKUP_KEEP', 14)
export const BACKUP_INTERVAL_H = numEnv(process.env, 'QC_BACKUP_INTERVAL_HOURS', 24)
/** gembase への送信を送り直す間隔(秒)。送れなかった受付の再送と、起動後の定期の見直しに使う */
export const GEMBASE_RETRY_SEC = Number(process.env['QC_GEMBASE_RETRY_SEC'] ?? 30)
/** gembase の受付・依頼の状態をカードへ読み戻す間隔(秒) */
export const GEMBASE_PULL_SEC = Number(process.env['QC_GEMBASE_PULL_SEC'] ?? 60)
export const AUTO_ARCHIVE_DAYS = numEnv(process.env, 'QC_AUTO_ARCHIVE_DAYS', 0)
/** 依頼者(管理者でない人)1 人あたり、1 時間に上げてよい添付の回数と合計の大きさ(MB)、出してよい依頼フォームの件数 */
export const REQUESTER_UPLOADS_PER_HOUR = numEnv(process.env, 'QC_REQUESTER_UPLOADS_PER_HOUR', 300)
export const REQUESTER_UPLOAD_MB_PER_HOUR = numEnv(process.env, 'QC_REQUESTER_UPLOAD_MB_PER_HOUR', 500)
export const REQUESTER_REQUESTS_PER_HOUR = numEnv(process.env, 'QC_REQUESTER_REQUESTS_PER_HOUR', 30)
/** どのボードにも結びつかない添付を消すまでの時間(時間)。既定 168(7 日。フォームを開いたまま翌日以降に出す人がいる) */
export const UPLOAD_ORPHAN_HOURS = numEnv(process.env, 'QC_UPLOAD_ORPHAN_HOURS', 168)
/** HTTPS の前段(Caddy / ALB など)の後ろで動かすとき 1。Cookie に Secure を付け、X-Forwarded-* を信用する */
export const BEHIND_HTTPS_PROXY = process.env['QC_BEHIND_HTTPS_PROXY'] === '1'
export const VERSION = (() => {
  try {
    return String((JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version?: string }).version ?? '')
  } catch {
    return ''
  }
})()

/**
 * 数の環境変数の検査。問題があれば、変数名だけを入れた文を返す(値は入れない)。なければ null。
 * QC_BACKUP_KEEP が 0 や負だと作ったばかりの世代まで消し、数でない値は NaN でバックアップ・自動アーカイブが黙って止まる。
 */
export function checkNumericEnv(env: Record<string, string | undefined>): string | null {
  const keep = numEnv(env, 'QC_BACKUP_KEEP', 14)
  if (!Number.isInteger(keep) || keep < 1) return '環境変数 QC_BACKUP_KEEP が 1 以上の整数ではありません'
  const interval = numEnv(env, 'QC_BACKUP_INTERVAL_HOURS', 24)
  if (!Number.isFinite(interval) || interval < 0) return '環境変数 QC_BACKUP_INTERVAL_HOURS が 0 以上の数ではありません'
  const days = numEnv(env, 'QC_AUTO_ARCHIVE_DAYS', 0)
  if (!Number.isFinite(days) || days < 0) return '環境変数 QC_AUTO_ARCHIVE_DAYS が 0 以上の数ではありません'
  const uploads = numEnv(env, 'QC_REQUESTER_UPLOADS_PER_HOUR', 300)
  if (!Number.isInteger(uploads) || uploads < 1) return '環境変数 QC_REQUESTER_UPLOADS_PER_HOUR が 1 以上の整数ではありません'
  const uploadMb = numEnv(env, 'QC_REQUESTER_UPLOAD_MB_PER_HOUR', 500)
  if (!Number.isFinite(uploadMb) || uploadMb <= 0) return '環境変数 QC_REQUESTER_UPLOAD_MB_PER_HOUR が 0 より大きい数ではありません'
  const requests = numEnv(env, 'QC_REQUESTER_REQUESTS_PER_HOUR', 30)
  if (!Number.isInteger(requests) || requests < 1) return '環境変数 QC_REQUESTER_REQUESTS_PER_HOUR が 1 以上の整数ではありません'
  const orphan = numEnv(env, 'QC_UPLOAD_ORPHAN_HOURS', 168)
  if (!Number.isFinite(orphan) || orphan < 1) return '環境変数 QC_UPLOAD_ORPHAN_HOURS が 1 以上の数ではありません'
  return null
}

/** アップロード ID・添付 ID に許す文字 */
export const SAFE_ID = /^[A-Za-z0-9_.-]{1,120}$/

/** 待ち受け先の既定。同じ端末の中だけ(LAN・ほかの端末からは繋がらない) */
export const DEFAULT_HOST = '127.0.0.1'

/**
 * 待ち受け先(環境変数 QC_HOST)。無い・空なら DEFAULT_HOST。IP アドレスかホスト名の形でなければ、黙って全部の口で待ち受けにせず投げる。
 * 公開 URL(resolvePublicUrl)の既定は、これではなく http://127.0.0.1:<PORT>。
 */
export function resolveHost(env: Record<string, string | undefined>): string {
  const raw = env['QC_HOST']?.trim()
  if (!raw) return DEFAULT_HOST
  const isHostName = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(raw)
  if (isIP(raw) === 0 && !isHostName) throw new Error('環境変数 QC_HOST が待ち受け先(IP アドレスかホスト名)の形ではありません')
  return raw
}

/**
 * この図面ボードの公開 URL(末尾の / なし)。優先順位: 環境変数 QC_PUBLIC_URL > config/gembase.json の publicUrl > http://127.0.0.1:<PORT>。
 * 書込の Origin 検査と、gembase へ書く board_url の元になる。QC_PUBLIC_URL が URL として読めなければ黙って別の値にせず投げる。
 */
export function resolvePublicUrl(
  env: Record<string, string | undefined>,
  gembase: { publicUrl?: string | undefined },
  port: number
): string {
  const trimSlashes = (s: string): string => s.replace(/\/+$/, '')
  const fromEnv = env['QC_PUBLIC_URL']?.trim()
  if (fromEnv) {
    let ok = false
    try {
      const u = new URL(fromEnv)
      ok = u.protocol === 'http:' || u.protocol === 'https:'
    } catch {
      /* ok は false のまま */
    }
    if (!ok) throw new Error('環境変数 QC_PUBLIC_URL が http か https の URL ではありません')
    return trimSlashes(fromEnv)
  }
  const fromFile = gembase.publicUrl?.trim()
  if (fromFile) return trimSlashes(fromFile)
  return `http://127.0.0.1:${port}`
}
