/**
 * 状態・語彙の定数 1 か所。クライアント(表示)とサーバー(gembase との写し)の両方から参照する。
 * gembase 側の語彙の写し元は inspection-dx の gembase-apps/intake.json (a644948)。
 */

/** ボードに出す 7 つの表示。受付と依頼の状態から丸めた結果で、ボードでは動かせない */
export const DISPLAY_STATES = ['受付', '準備中', '実施中', '完了', '保留', '差戻し', '取消'] as const
export type DisplayState = (typeof DISPLAY_STATES)[number]

/** gembase の受付(intake)の状態 */
export const INTAKE_STATES = ['要確認', '確定', '差戻し', '取消'] as const
export type IntakeState = (typeof INTAKE_STATES)[number]

/** 検査方法(intake.items.insp_method の選択肢) */
export const INSP_METHODS = ['外観', 'UT', 'RT', 'PT', 'MT', 'LT', '寸法', '塗装', '機能', 'その他'] as const
export type InspMethod = (typeof INSP_METHODS)[number]

/** 保存済みのカードの古い状態 → 今の表示 */
export const LEGACY_STATUS: Readonly<Record<string, DisplayState>> = { 未受付: '受付', 検査中: '実施中' }

/** gembase との同期の状態。'' は同期済み */
export const SYNC_STATES = ['', '下書き', '送信待ち', '更新待ち', '旧番号', 'エラー'] as const
export type SyncState = (typeof SYNC_STATES)[number]

/**
 * 机(PDF-Desk)の頁を開く深いリンクの接頭辞。カードの deskUrl は、この後ろに encodeURIComponent(頁キー) を付けた形だけをリンクにする(shared/links.ts の isDeskUrl)。
 * 写した元: inspection-dx src/desk/vocab.mjs @ fe06ff4
 */
export const DESK_URL_PREFIX = 'pdfdesk://open?page_key='

/** gembase の画面など、ボードが組み立てる URL を画面でリンクにしてよい scheme。机の URL(DESK_URL_PREFIX の 1 つの形だけ)とは別に決める */
export const LINK_SCHEMES: readonly string[] = ['http:', 'https:']

/** セッションが終わった(ログアウト・期限切れ・失効)ときにサーバーが WebSocket を閉じるコード。画面はこれを見たらログインへ戻す */
export const WS_SESSION_ENDED = 4001

/**
 * ボードから動かせる受付の操作(確定・差戻し・取消)と、その操作ができる今の受付の状態。
 * 依頼の状態(割当・配布・実施…)と、仕分け後の受付はボードでは動かさない(朝の画面の仕事)
 */
export const INTAKE_ACTIONS = {
  確定: ['要確認', '差戻し'],
  差戻し: ['要確認', '確定'],
  取消: ['要確認', '確定', '差戻し']
} as const satisfies Record<string, readonly IntakeState[]>
export type IntakeAction = keyof typeof INTAKE_ACTIONS
