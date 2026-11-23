/**
 * 依頼カードの見せ方(札・リンク・受付の操作・深いリンク)。画面の部品から切り離した純関数で、server/test から試験する。
 * React・Konva・DOM には触れない(番号待ちの読み取りだけ、時計を差し込める)。
 */
import type { RequestCardShape } from '../../shared/shapes'
import { webHref } from '../../shared/links'
import { ApiError } from './api'
import { INTAKE_ACTIONS, WS_SESSION_ENDED, type IntakeAction, type IntakeState } from '../../shared/vocab'

// ---- 依頼フォームの提出の印 ------------------------------------------------------------
/** 提出ごとの印。サーバーが受け付ける形(英数・_・-、8〜64 文字)。フォームを開いたときに作り、成功するまで同じ物で送る */
export function newSubmissionId(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return `sub_${c.randomUUID()}`
  const bytes = new Uint8Array(16)
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  return `sub_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

// ---- 提出の印を sessionStorage に覚える(③-A168) ----------------------------------------------
// 応答が届かないまま再読み込みしても、同じ中身で送り直せば同じ印になる(サーバーが同じ依頼を返し、二重に受け付けない)。
// 覚えるのは送ったときの印と中身の署名だけ。読み書きの失敗(プライベート窓・容量・無効)は黙って無かったことにする
export interface SubmissionMemo {
  id: string
  sig: string
}
const SUBMISSION_ID_FORMAT = /^[A-Za-z0-9_-]{8,64}$/
const memoKey = (roomId: string): string => `qcb.submission.${roomId}`

export function loadSubmissionMemo(storage: Pick<Storage, 'getItem'> | null, roomId: string): SubmissionMemo | null {
  try {
    const raw = storage?.getItem(memoKey(roomId))
    if (!raw) return null
    const v = JSON.parse(raw) as Partial<SubmissionMemo> | null
    if (v && typeof v.id === 'string' && SUBMISSION_ID_FORMAT.test(v.id) && typeof v.sig === 'string') return { id: v.id, sig: v.sig }
  } catch {
    /* 読めない・壊れた値は無かったことにする */
  }
  return null
}

export function saveSubmissionMemo(storage: Pick<Storage, 'setItem'> | null, roomId: string, memo: SubmissionMemo): void {
  try {
    storage?.setItem(memoKey(roomId), JSON.stringify(memo))
  } catch {
    /* 覚えられなくても送信はできる(再読み込みで印が変わるだけ) */
  }
}

export function clearSubmissionMemo(storage: Pick<Storage, 'removeItem'> | null, roomId: string): void {
  try {
    storage?.removeItem(memoKey(roomId))
  } catch {
    /* 同上 */
  }
}

// ---- 読み込みの失敗を「何も無い」と読み違えない(③-A141・③-A142) ----------------------------
/**
 * 一覧・状態の読み込みが失敗したときに ErrorNote へ渡す物。status を持つ ApiError はそのまま(401 は入り直すリンクが付く)で、
 * 文が状態番号だけ(サーバーの文が無い)なら what を添えた文にする。ApiError でない失敗(網断など)は「読めなかった・通信を確かめて」の文にする
 */
export function loadFailure(what: string, e: unknown): Error {
  if (e instanceof ApiError) {
    return /^\d+$/.test(e.message) ? new ApiError(e.status, `${what}を読めませんでした(${e.status})`, e.errors, e.missing) : e
  }
  return new Error(`${what}を読めませんでした。通信を確かめて、もう一度試してください`)
}

/**
 * 再読み込みの前の送信が終わったか分からないまま(覚えが残っている)、添付つきで送り直すときの注意。
 * 添付は上げ直すと id が変わり、中身の印も変わるので、同じ提出の印にならず、受け付け済みなら二重になりうる。
 * 添付が無ければ同じ中身は同じ印になる(③-A168)ので、出さない。無ければ空
 */
export function resumeAttachNote(hasMemo: boolean, imageCount: number): string {
  if (!hasMemo || imageCount === 0) return ''
  return '前の送信が届いたか分からないまま、画面が読み込み直されました。添付のある依頼は、同じ依頼がもう受け付けられていても二重になることがあります。送る前に、統括に受け付けられていないか確認してください'
}

/** 送信する中身(欄と、添付の id の並び)の印。見た目の名前・大きさは含めない */
export function formSignature(form: object, images: ReadonlyArray<{ id: string }>): string {
  return JSON.stringify({ form, images: images.map((i) => i.id) })
}

/**
 * 今回送る提出の印。直前の送信が失敗していて(failedSig があり)、中身がそのときと変わっていたら新しい印にする
 * (直して送った中身を、前の依頼のカードの返事で黙って済ませない)。変わっていなければ同じ印(応答が切れただけの再送は重ねない)
 */
export function pickSubmissionId(current: string, failedSig: string | null, sig: string): string {
  return failedSig === null || failedSig === sig ? current : newSubmissionId()
}

/**
 * 送信が「応答が届かない」で失敗したときの文(サーバーの断り = ApiError ではないとき)。受け付けられている場合があるので、
 * 同じ印でもう一度送れば、重ねずに結果を確かめられると伝える。サーバーの断りなら null(その文をそのまま出す)
 */
export function networkFailureNote(e: unknown): string | null {
  if (e === null || e === undefined || e === '' || e instanceof ApiError) return null
  return '応答が届きませんでした。依頼は受け付けられている場合があります。もう一度「送信」を押すと、重複せずに確かめます'
}

/** 添付のアップロードが断られたときの文。429 はサーバーの文に、待てば再開できる時間(Retry-After の秒)を添える */
export function uploadFailureMessage(status: number, retryAfter: string | null, serverError: string | null): string {
  if (status === 429) {
    const sec = Number(retryAfter)
    const wait = retryAfter !== null && Number.isFinite(sec) && sec > 0 ? (sec < 60 ? `${Math.ceil(sec)} 秒` : sec < 3600 ? `${Math.ceil(sec / 60)} 分` : `${Math.ceil(sec / 3600)} 時間`) : ''
    return `${serverError ?? 'アップロードの上限を超えました'}${wait ? `(あと約 ${wait}で再開できます)` : ''}`
  }
  if (status === 401) return 'ログインが切れました。もう一度ログインしてください'
  if (status === 413) return serverError ?? '画像が大きすぎます'
  return serverError ?? `アップロードに失敗しました(${status})`
}

/** 依頼の送信が「添付のファイルが失われている」で断られたときの、失われた添付の id。それ以外は空 */
export function missingAttachmentIds(e: unknown): string[] {
  return e instanceof ApiError ? e.missing : []
}

// ---- gembase との読み戻しが止まっているときの知らせ ---------------------------------------
/** /api/health の sync の、画面が使う部分(サーバーの SyncHealth の一部) */
export interface SyncHealthView {
  /** false = 失敗が猶予(5 分)を超えて続いている。知らせはこのときだけ出す */
  ok: boolean
  lastPullOkAt: string | null
  pullFailing: boolean
  pullFailKind: string | null
  requestFailing: boolean
  requestFailKind: string | null
}

const clock = (iso: string): string => {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/**
 * 読み戻しが止まっているときに、部屋の上に出す文。読めていれば null。
 * 受付を読めないとき(ボード用トークンの失効・gembase の停止)は最後に読めた時刻つき。依頼の状態だけ読めないときは別の文
 */
export function syncBannerText(h: SyncHealthView | null | undefined): string | null {
  if (!h || h.ok) return null
  if (h.pullFailing) {
    const last = h.lastPullOkAt ? `最後の成功 ${clock(h.lastPullOkAt)}` : 'まだ読めていません'
    return `gembase と読み戻せていません(${last})。カードの状態が古い可能性があります`
  }
  if (h.requestFailing) return '依頼の状態を読めていません。カードの状態が古い可能性があります'
  return null
}

/** 管理者だけの /api/health/detail の、画面が使う部分 */
export interface AdminHealthView {
  degraded: boolean
  roomStore: {
    failed: Array<{ id: string; kind: 'corrupt' | 'unreadable'; reason: string; quarantine: string }>
    persistFailures: number
    persistFailing: boolean
  }
  sync: SyncHealthView
  /** 定期バックアップ(古いサーバーの応答には無い) */
  backup?: {
    degraded: boolean
    lastBackup: { at: string; ok: boolean; errorName: string | null } | null
    lastOkAt: string | null
  }
}

/**
 * 管理者の画面の上に出す知らせ(1 件 1 文)。壊れて開けない部屋(再起動まで閉じたまま)・読めないだけの部屋・保存の失敗・
 * gembase の読み戻し(猶予を過ぎたとき)・定期バックアップが長く成功していないこと。何も無ければ空
 */
export function adminBannerLines(h: AdminHealthView | null | undefined): string[] {
  if (!h) return []
  const lines: string[] = []
  for (const f of h.roomStore.failed) {
    lines.push(
      f.kind === 'corrupt'
        ? `ボード ${f.id} のデータが壊れていて開けません。再起動するまで開かないままです(壊れた物の写し: ${f.quarantine || '作れませんでした'})。docs/deploy.md の「壊れたボード」を見て戻してください`
        : `ボード ${f.id} のファイルを今は読めません(${f.reason})。しばらくしてやり直します`
    )
  }
  if (h.roomStore.persistFailing) {
    lines.push(`ボードの保存に失敗しています(これまでに ${h.roomStore.persistFailures} 回)。直した内容がディスクに残っていない可能性があります。ディスクの空き・ほかのソフトがファイルを使っていないかを確かめてください`)
  }
  const sync = syncBannerText(h.sync)
  if (sync) lines.push(sync)
  if (h.backup?.degraded) {
    const ok = h.backup.lastOkAt ? `最後の成功 ${new Date(h.backup.lastOkAt).getMonth() + 1}/${new Date(h.backup.lastOkAt).getDate()} ${clock(h.backup.lastOkAt)}` : 'まだ成功していません'
    const last = h.backup.lastBackup
    const why = last && !last.ok ? `。直近の試行は失敗(${last.errorName ?? '原因不明'})` : ''
    lines.push(`定期バックアップが長く成功していません(${ok}${why})。バックアップ先の空き・書込の権限を確かめてください`)
  }
  return lines
}

// ---- 同期の札 ------------------------------------------------------------------
export type BadgeTone = 'info' | 'warn' | 'error'
export interface SyncBadge {
  text: string
  tone: BadgeTone
}

/**
 * gembase との同期の札。同期済み(syncState が空)で syncError も空なら null。
 * 同期済みでも syncError があれば、その文を札にする(「ほかで変わったので読み直しました」など、読み直し・巻き戻しの知らせ)
 */
export function syncBadge(card: Pick<RequestCardShape, 'syncState' | 'syncError'>): SyncBadge | null {
  const err = card.syncError.trim()
  switch (card.syncState) {
    case '下書き':
      return { text: '未送信（入力が足りません）', tone: 'warn' }
    case '送信待ち':
      return { text: 'gembase へ送信待ち', tone: 'info' }
    case '更新待ち':
      return { text: '更新待ち', tone: 'info' }
    case '旧番号':
      return { text: '旧番号（gembase に未登録）', tone: 'warn' }
    case 'エラー':
      return { text: err === '' ? 'エラー' : err, tone: 'error' }
    default:
      return err === '' ? null : { text: err, tone: 'warn' }
  }
}

/**
 * 札の下に添える理由。札が固定の文のとき(下書き・送信待ち・更新待ち・旧番号)に syncError があれば返す。
 * エラーと同期済みは、札が syncError そのものを出しているので空
 */
export function syncNote(card: Pick<RequestCardShape, 'syncState' | 'syncError'>): string {
  if (card.syncState === '' || card.syncState === 'エラー') return ''
  return card.syncError.trim()
}

// ---- gembase の画面へのリンク ---------------------------------------------------
/**
 * 受付を gembase の画面で開く URL。recordUrl の `{id}` を受付の $id(URL 用に符号化)に置き換え、http(s) の絶対 URL のときだけ返す。
 * $id が空・型に {id} が無い・http(s) でないときは null(リンクを出さない)
 */
export function recordHref(recordUrl: string, gembaseId: string): string | null {
  const id = String(gembaseId ?? '').trim()
  if (id === '' || !String(recordUrl ?? '').includes('{id}')) return null
  return webHref(recordUrl.split('{id}').join(encodeURIComponent(id)))
}

// ---- 受付の操作 ---------------------------------------------------------------
/** 受付の今の状態で、その役割が押せる操作(確定・差戻し・取消)。admin だけ。表は shared/vocab.ts の INTAKE_ACTIONS(サーバーと同じ物) */
export function intakeActions(card: Pick<RequestCardShape, 'intakeState'>, role: string): IntakeAction[] {
  if (role !== 'admin' || card.intakeState === '') return []
  const from: IntakeState = card.intakeState
  return (Object.keys(INTAKE_ACTIONS) as IntakeAction[]).filter((a) => (INTAKE_ACTIONS[a] as readonly string[]).includes(from))
}

// ---- 深いリンク(?card=) --------------------------------------------------------
const CARD_PARAM = /^s_[A-Za-z0-9]{1,40}$/

/** `?card=<shapeId>` の shapeId。形が `s_` ＋英数字 1〜40 字のときだけ返し、ほかは null */
export function parseCardParam(search: string): string | null {
  const v = new URLSearchParams(search).get('card')
  return v !== null && CARD_PARAM.test(v) ? v : null
}

/** `card=` が付いているか(値の形が不正でも true)。付いているのに parseCardParam が null なら「カードが見つかりません」を出す */
export function cardParamRequested(search: string): boolean {
  return new URLSearchParams(search).has('card')
}

/** `?card=` の次の一手(③-A149)。決める材料だけを受け取る純関数で、BoardPage の DeepLink が effect で使う */
export type DeepLinkStep = 'idle' | 'select' | 'archived' | 'missing' | 'wait'
export function deepLinkStep(a: {
  requested: boolean
  /** 接続が済み、最初の同期(provider.synced)も終わっている。この前に「見つかりません」は言わない */
  online: boolean
  cardId: string | null
  /** ボードにある依頼カード(無ければ null) */
  card: { archived: boolean } | null
  /** もう結論を出した(選んだ・外されていると言った・見つからないと言った) */
  settled: boolean
  notice: 'none' | 'missing' | 'archived'
  /** 「見つかりません」を出してから、利用者が選んだ・触った・動かした(遅れて届いたカードで選択や表示位置を奪わない) */
  acted: boolean
}): DeepLinkStep {
  if (!a.requested || !a.online) return 'idle'
  if (a.card) {
    // 「見つかりません」と言ったあとでカードが届いたら、選び直す(ほかの人が作った・遅れて届いた)。それ以外は 1 回だけ
    if (a.settled && (a.notice !== 'missing' || a.acted)) return 'idle'
    return a.card.archived ? 'archived' : 'select'
  }
  if (a.settled) return 'idle'
  return a.cardId === null ? 'missing' : 'wait'
}

// ---- 番号待ちの読み取り(依頼フォームの完了画面) --------------------------------------
export interface PollClock {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realClock: PollClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

/** 番号待ちの間隔・上限(ミリ秒) */
export const POLL_INTERVAL_MS = 3_000
export const POLL_MAX_MS = 120_000

export interface PollOptions<T extends { no: string }> {
  read: () => Promise<T>
  /** 読めるたびに呼ぶ(番号がまだ空でも) */
  onUpdate?: (v: T) => void
  /** 番号が付いた。ここで読み取りは終わる */
  onDone: (v: T) => void
  /** 上限まで読んでも付かなかった */
  onTimeout: () => void
  /** 番号が付かないまま変わらない状態(isSyncStuck)を読んだ。ここで読み取りは終わり、タイムアウトにはしない */
  onStuck?: (v: T) => void
  /** 読みの失敗。isFatalPollError なら読み取りを止め、ほかは次も読む */
  onError?: (e: unknown) => void
  intervalMs?: number
  maxMs?: number
  clock?: PollClock
  fatal?: (e: unknown) => boolean
  /** 番号が付かないまま待っても変わらない状態か(既定は何も止めない)。依頼フォームは isSyncStuck を渡す */
  stuck?: (v: T) => boolean
}

/** 読み取りを続けても直らない失敗: ログインが切れた(401)・権利が無い(403)・カードが無い(404)。通信の失敗や 5xx は含めない(次も読む) */
export function isFatalPollError(e: unknown): boolean {
  const s = (e as { status?: unknown } | null)?.status
  return s === 401 || s === 403 || s === 404
}

/**
 * 待っても番号が付かない同期の状態: エラー(gembase が断った)と下書き(入力が足りない)。
 * どちらも人が直すまで進まないので、番号待ちはここで止め、理由(syncError)を見せる。送信待ち・更新待ちは待てば進む
 */
export function isSyncStuck(card: { syncState: string }): boolean {
  return card.syncState === 'エラー' || card.syncState === '下書き'
}

/**
 * カードの番号が付くのを、intervalMs ごとに最大 maxMs 読む(setInterval ではなく、読み終えてから次を予約する)。
 * 戻り値の stop() で予約を消し、読みの最中の結果も捨てる(画面を離れたあとに状態を書かない)。
 */
export function pollCardNumber<T extends { no: string }>(opts: PollOptions<T>): () => void {
  const clock = opts.clock ?? realClock
  const interval = opts.intervalMs ?? POLL_INTERVAL_MS
  const max = opts.maxMs ?? POLL_MAX_MS
  const fatal = opts.fatal ?? isFatalPollError
  const start = clock.now()
  let stopped = false
  let handle: unknown = null

  const stop = (): void => {
    stopped = true
    if (handle !== null) clock.clearTimeout(handle)
    handle = null
  }
  const schedule = (): void => {
    handle = clock.setTimeout(() => {
      handle = null
      void tick()
    }, interval)
  }
  const tick = async (): Promise<void> => {
    let v: T
    try {
      v = await opts.read()
    } catch (e) {
      if (stopped) return
      opts.onError?.(e)
      if (fatal(e)) return stop()
      return next()
    }
    if (stopped) return
    opts.onUpdate?.(v)
    if (v.no !== '') {
      stop()
      opts.onDone(v)
      return
    }
    if (opts.stuck?.(v)) {
      stop()
      opts.onStuck?.(v)
      return
    }
    next()
  }
  /** 次を読んでも上限を超えるなら、ここで打ち切る */
  const next = (): void => {
    if (clock.now() - start + interval > max) {
      stop()
      opts.onTimeout()
      return
    }
    schedule()
  }

  schedule()
  return stop
}

// ---- 接続が切れたとき(③-A58) ------------------------------------------------------------
/** 切れている間の帯の文。編集は止めてあり、切れている間の変更は保存されない(再読込で消える) */
export const OFFLINE_NOTE = 'サーバーとの接続が切れました。再接続を試みています。切れている間は編集できません(この間の変更は保存されません)'

/**
 * 接続の切れが続いたとき、ログインが生きているか(/api/auth/me)を確かめに行くか。
 * サーバーを再起動するとセッションが消え、再接続は応答も close コードも無く捨てられる(ブラウザには 1006 などで見える)ので、
 * 4001 以外で 2 回続いて切れたら確かめる(1 回の瞬断では確かめない)。4001 は別の経路(すぐログインへ)
 */
export function sessionCheckDue(closeCode: number | undefined, consecutiveCloses: number): boolean {
  return closeCode !== WS_SESSION_ENDED && consecutiveCloses >= 2
}

// ---- 依頼カードをボードから外す前の確認(③-A60) ---------------------------------------------
/** 削除で実際にボードから外れる依頼カードの枚数(ロック中は外れない) */
export function requestCardsToRemove(ids: string[], byId: ReadonlyMap<string, { type: string; locked?: boolean }>): number {
  return ids.filter((id) => {
    const s = byId.get(id)
    return s?.type === 'request-card' && !s.locked
  }).length
}

/** 確認の文。外してもカードの履歴と gembase の受付は残るが、受付に結んだ「ボードで見る」の行き先は消える */
export function removeCardsMessage(count: number): string {
  return `${count} 枚の依頼カードをボードから外します。gembase の受付は残りますが、朝の画面の「ボードで見る」からは開けなくなります。よろしいですか?`
}

// ---- 依頼フォームの添付(③-A66) ----------------------------------------------------------------
/** 添付の進み具合。convert = PDF を画像にしている間、upload = 1 枚ずつ上げている間(done は処理を終えた枚数。失敗も含む) */
export interface AttachProgress {
  phase: 'convert' | 'upload'
  done: number
  total: number
  failed: number
}

/** 添付の進みの文(送信ボタンに出す)。添付していなければ null。この間は送信を止める */
export function attachProgressLabel(p: AttachProgress | null): string | null {
  if (!p) return null
  if (p.phase === 'convert') return '図面を準備しています…'
  return `図面を上げています(${p.done}/${p.total}${p.failed > 0 ? `・失敗 ${p.failed} 枚` : ''})`
}

// ---- 同期の失敗・待ちを盤面で見せる印(③-A67) ---------------------------------------------------
export type SyncFlag = 'error' | 'warn' | 'pending'

/**
 * 盤面のカードに重ねる印の種類。札(下端の小さな文字)は縮小で読めないので、枠の形と色で見せる。
 * error = エラー(破線の赤)、warn = 下書き・旧番号(破線の黄)、pending = 送信待ち・更新待ち(点線の青)。同期済みは null
 */
export function syncFlag(card: Pick<RequestCardShape, 'syncState' | 'syncError'>): SyncFlag | null {
  switch (card.syncState) {
    case 'エラー':
      return 'error'
    case '下書き':
    case '旧番号':
      return 'warn'
    case '送信待ち':
    case '更新待ち':
      return 'pending'
    default:
      return null
  }
}

/** 送信待ち・更新待ちが、これより長く続いたら「送れていない」とみなす(ミリ秒)。gembase の読み戻しの猶予(5 分)に合わせる */
export const PENDING_STUCK_MS = 5 * 60_000

/** 印の中の字。色だけで見分けない(エラーは !、下書き・旧番号は ?、待ちは字なし) */
export const FLAG_GLYPH: Record<SyncFlag, string> = { error: '!', warn: '?', pending: '' }

/**
 * 統括の手が要るカード: エラーと、長く送れていない送信待ち・更新待ち(最後の編集から PENDING_STUCK_MS を超えた物)。
 * 下書き(入力中・送る前)と旧番号は数えない(盤面の印は出る)。ボードから外したカードは数えない
 */
export function needsAction(card: Pick<RequestCardShape, 'syncState' | 'archived' | 'updatedAt'>, now: number): boolean {
  if (card.archived) return false
  if (card.syncState === 'エラー') return true
  return (card.syncState === '送信待ち' || card.syncState === '更新待ち') && now - card.updatedAt > PENDING_STUCK_MS
}

// ---- 依頼カードの切り取り(③-A60 follow-up) ---------------------------------------------------
/** Ctrl+X を依頼カード(を含む選択)に使ったときの知らせ。切り取らず、外すときは Delete(確認つき) */
export const CUT_CARD_NOTE = '依頼カードは切り取れません(貼り付けると未送信の別カードができます)。ボードから外すときは Delete を使ってください(確認が出ます)。'

/** 接続が切れている間に、パネル(一覧・サイドバー)へ出す一言 */
export const OFFLINE_PANEL_HINT = '接続が切れているため、つながるまで編集できません(この間の変更は保存されません)'
