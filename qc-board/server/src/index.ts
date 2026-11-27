import express from 'express'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Auth, loadOrCreateSecret } from './auth'
import { AUTO_ARCHIVE_DAYS, BACKUP_DIR, BACKUP_INTERVAL_H, BACKUP_KEEP, BEHIND_HTTPS_PROXY, CLIENT_DIR, DATA_DIR, GEMBASE_PULL_SEC, GEMBASE_RETRY_SEC, PORT, PORT_GIVEN, PORT_REQUIRED_MESSAGE, REQUESTER_REQUESTS_PER_HOUR, UPLOAD_DIR, UPLOAD_ORPHAN_HOURS, VERSION, checkNumericEnv, resolveHost, resolvePublicUrl } from './config'
import { sweepTemp } from './atomic-write'
import { BackupStatus, errorName } from './backup-status'
import { createGembaseClient } from './gembase/client'
import { ClientKeyError, loadClientKey } from './gembase/client-key'
import { readGembaseConfig, type GembaseConfig } from './gembase/config'
import { createBoardSync, realSetTimer } from './gembase/sync'
import { healthRoutes } from './health'
import { backup } from './maintenance'
import { originGuard } from './origin'
import { HourlyQuota } from './quota'
import { trustFrontProxy } from './ratelimit'
import { RoomManager } from './rooms'
import { securityHeaders } from './security'
import { sweepOrphanUploads } from './upload-sweep'
import { adminRoutes } from './routes/admin'
import { authRoutes } from './routes/auth'
import { errorHandler } from './routes/error'
import { intakeStateRoutes } from './routes/intake-state'
import { roomRoutes } from './routes/rooms'
import { templateRoutes } from './routes/templates'
import { uploadRoutes } from './routes/uploads'
import { versionRoutes } from './routes/versions'
import { attachWebSocket } from './ws'


// ---- 起動の前提: gembase・Cognito の設定が揃っていること(オープンモードは無い)----
function refuseToStart(why: string): never {
  console.error(`[qc-board] 起動できません: ${why}`)
  process.exit(2)
}
if (!PORT_GIVEN) refuseToStart(PORT_REQUIRED_MESSAGE)
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) refuseToStart('環境変数 PORT が 1〜65535 の整数ではありません')
const numericProblem = checkNumericEnv(process.env)
if (numericProblem) refuseToStart(numericProblem)
let gembase: GembaseConfig
let publicUrl: string
let host: string
try {
  host = resolveHost(process.env)
  gembase = readGembaseConfig()
  publicUrl = resolvePublicUrl(process.env, gembase, PORT)
} catch (e) {
  // 設定の不足を文にした物。トークンの値は入っていない
  refuseToStart(e instanceof Error ? e.message : 'gembase の設定を読めません')
}

await mkdir(UPLOAD_DIR, { recursive: true })
// 前の起動が書込の途中で止まって取り残した一時ファイル(templates.json など)を片付ける(部屋のフォルダは RoomManager.init が片付ける)
await sweepTemp(DATA_DIR)

const rooms = new RoomManager(join(DATA_DIR, 'rooms'))
await rooms.init()
// Cookie の署名鍵(バックアップに入れない)と、clientKey の鍵(バックアップに入る)は別のファイル
const secret = await loadOrCreateSecret(join(DATA_DIR, 'secret'))
// 鍵が壊れている・消えていて送信待ちが残っているときは、黙って新しい鍵を作らず止まる(二重の受付を作らない)
const clientKey = await loadClientKey(DATA_DIR).catch((e: unknown) => refuseToStart(e instanceof ClientKeyError ? e.message : 'data/client-key を読めません'))
const auth = Auth.init({
  secret,
  cognito: { ...gembase.cognito, endpoint: gembase.cognitoEndpoint, jwksUri: gembase.cognitoJwksUri },
  secureCookie: BEHIND_HTTPS_PROXY
})
// 期限が切れたセッションを定期に捨てる(その人の WebSocket もここで切れる)
setInterval(() => auth.sweepExpired(), 60_000).unref()
// 要求を出さない人・WebSocket を開いたままの人の役も見直す(5 分ごと。取り直しの時期の来たセッションだけ Cognito に聞く)
auth.startRoleSweep()

// ---- gembase との同期: 受付を作る・変更を送る・状態を読み戻す(開始は、待ち受けを始めたあと)----
const gembaseClient = createGembaseClient({ apiBase: gembase.apiBase })
const sync = createBoardSync({
  rooms,
  gembase: gembaseClient,
  auth,
  config: { intakeToken: gembase.intakeToken, requestToken: gembase.requestToken, publicUrl, retrySec: GEMBASE_RETRY_SEC, pullSec: GEMBASE_PULL_SEC },
  clientKey,
  now: Date.now,
  setTimer: realSetTimer
})

// ---- 定期保守: バックアップ・自動アーカイブ ----------------------------------
// 最後の試行・最後の成功を覚える(定期も手動も)。成功が長く無ければ /api/health が degraded になり、詳細は管理者の /api/health/detail に出る
const backupStatus = new BackupStatus({ enabled: Boolean(BACKUP_DIR) && BACKUP_INTERVAL_H > 0, intervalHours: BACKUP_INTERVAL_H })
async function runBackup(): Promise<string | null> {
  if (!BACKUP_DIR) return null
  try {
    // 部屋のコピーは、開いている部屋の保存を済ませ、コピーの間は書込を止めて取る
    const dest = await backup(DATA_DIR, BACKUP_DIR, BACKUP_KEEP, { quiesce: () => rooms.quiesce() })
    backupStatus.recordSuccess()
    console.log(`[backup] ${dest}`)
    return dest
  } catch (err) {
    backupStatus.recordFailure(err)
    throw err
  }
}
// 失敗の文(絶対パス入り)はログにも出さず、種類の名前だけ(状態は health に出る)
const onBackupFailed = (err: unknown): void => console.error('[backup] failed', errorName(err))
if (BACKUP_DIR && BACKUP_INTERVAL_H > 0) {
  setInterval(() => runBackup().catch(onBackupFailed), BACKUP_INTERVAL_H * 3600_000).unref()
  setTimeout(() => runBackup().catch(onBackupFailed), 5000).unref()
}
// どのボードにも結びつかない添付(依頼者が上げたまま、依頼を出さなかった物)を、一定時間のあとに掃除する。1 時間ごと
{
  const tick = (): void => {
    sweepOrphanUploads(
      { uploadDir: UPLOAD_DIR, ownerDir: join(DATA_DIR, 'upload-owners'), roomsDir: join(DATA_DIR, 'rooms'), templatesFile: join(DATA_DIR, 'templates.json') },
      UPLOAD_ORPHAN_HOURS * 3600_000
    )
      .then((n) => n && console.log(`[uploads] 結びつかない添付を ${n} 件消しました`))
      // 参照の元を読めなければ何も消さない。文(絶対パス入り)は出さず種類だけ
      .catch((err) => console.error('[uploads] sweep failed', errorName(err)))
  }
  setInterval(tick, 3600_000).unref()
  setTimeout(tick, 60_000).unref()
}
if (AUTO_ARCHIVE_DAYS > 0) {
  const tick = () =>
    rooms
      .autoArchiveAll(AUTO_ARCHIVE_DAYS)
      .then((n) => n && console.log(`[archive] ${n} 件を自動アーカイブ`))
      .catch((err) => console.error('[archive] failed', err))
  setInterval(tick, 3600_000).unref()
  setTimeout(tick, 3000).unref()
}

const app = express()
// Windows の常駐(run.ps1・npm start)は NODE_ENV を設定しない。既定の development のままだと、万一の例外応答にスタックトレースが出る
app.set('env', 'production')
app.disable('x-powered-by')
// 前段があるとき: X-Forwarded-* を読むのは、直前の相手が端末内・LAN のアドレス(前段)のときだけ
if (BEHIND_HTTPS_PROXY) app.set('trust proxy', trustFrontProxy)
// Host と Origin の検査(同じ端末の別の頁から Cookie 付きで届く操作を断つ)。静的配信を含む全部の要求に掛けるので一番手前に置く
app.use(originGuard(publicUrl, PORT))
// CSP などのセキュリティヘッダ。前段(Caddy)が居ない社内 LAN 構成でも効くよう、アプリ自身が付ける
app.use(securityHeaders(BEHIND_HTTPS_PROXY))
// 死活監視用(ロードバランサ・Docker の HEALTHCHECK が叩く。認証不要で、ok は「プロセスが生きている」。
// 壊れた部屋・gembase の不調は degraded と件数で知らせ、ok は落とさない。詳細は管理者だけの /api/health/detail)
app.use(healthRoutes(auth, { rooms, sync, backup: backupStatus, version: VERSION }))
// ログインの失敗を IP でも数えるのは、前段があるときだけ(前段が無ければ、全員が 127.0.0.1)
app.use(authRoutes(auth, { ipKey: BEHIND_HTTPS_PROXY }))
app.use(roomRoutes(auth, rooms, { sync, recordUrl: gembase.recordUrl, requestQuota: new HourlyQuota(REQUESTER_REQUESTS_PER_HOUR) }))
app.use(intakeStateRoutes(auth, rooms, { gembase: gembaseClient, sync }))
app.use(templateRoutes(auth))
app.use(versionRoutes(auth, rooms))
app.use(adminRoutes(auth, rooms, runBackup))
app.use(uploadRoutes(auth))

// ---- 静的配信(ビルド済みクライアント) -------------------------------
if (existsSync(CLIENT_DIR)) {
  app.use(express.static(CLIENT_DIR))
  app.get(/^\/(?!api\/).*/, (_req, res) => {
    // root を分けて渡す(置き場の絶対パスに「.」で始まるフォルダがあると、絶対パスのままでは 404 になる)
    res.sendFile('index.html', { root: CLIENT_DIR })
  })
} else {
  app.get('/', (_req, res) => {
    res
      .type('text')
      .send('client がビルドされていません。開発時は `npm run dev` で Vite (5173) からアクセスしてください。')
  })
}

// 全部の道の最後。想定外の例外・壊れた URL・大きすぎる本体に、固定の文だけを返す(スタックトレースを出さない)
app.use(errorHandler)

const server = createServer(app)
attachWebSocket(server, auth, rooms, { port: PORT, publicUrl })

// 巡回の開始。落ちていた間の送信待ちも、この一巡で同じ clientKey で送り直す
void sync.start().catch((err) => console.error('[sync] 起動時の巡回に失敗', err instanceof Error ? err.name : typeof err))

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    // 飛んでいる送信は最大 3 秒だけ待つ(待たずに閉じても、送信待ちの印が残るので次の起動で同じ clientKey で送り直せる)
    Promise.race([sync.stop(), new Promise<void>((resolve) => setTimeout(resolve, 3000).unref())])
      .then(() => rooms.closeAll())
      .finally(() => process.exit(0))
  })
}

// 既定は 127.0.0.1(この端末の中だけ)。QC_HOST を変えない限り、LAN・ほかの端末からは繋がらない
server.listen(PORT, host, () => {
  // 起動の表示。gembase は apiBase のホスト名だけ、cognito はプール ID だけ(トークン・クライアント ID は出さない)
  console.log(
    `[qc-board] ${publicUrl}  host=${host}  port=${PORT}  gembase=${new URL(gembase.apiBase).hostname}  cognito=${gembase.cognito.userPoolId}  data=${DATA_DIR}  auth=cognito  backup=${BACKUP_DIR || 'off'}  autoArchive=${AUTO_ARCHIVE_DAYS || 'off'}  httpsProxy=${BEHIND_HTTPS_PROXY ? 'on' : 'off'}`
  )
})
