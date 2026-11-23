import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import { PRIORITIES, sortedLocked, type ImageShape, type Priority, type RequestCardShape } from '@shared/shapes'
import { deskHref } from '@shared/links'
import { INSP_METHODS, type IntakeAction } from '@shared/vocab'
import { fetchHistory, sendCard, setIntakeState, type HistoryEntry, type Role } from '../api'
import type { BoardEditor as Editor } from '../canvas/editor'
import { intakeActions, loadFailure, recordHref, syncBadge, syncNote } from '../cardView'
import { ErrorNote } from '../ErrorNote'
import { focusShape, updateCard } from './useCards'

/** 差戻し・取消の理由の長さの上限(サーバーも同じ値で断る) */
const REASON_MAX = 2000

/** 画面で編集できる文字の欄(カードの欄名) */
type TextKey = 'project' | 'requester' | 'dept' | 'partNo' | 'weldNo' | 'lot' | 'qty' | 'title' | 'assignee' | 'deskUrl'

/**
 * 依頼カードの編集フォーム(サイドバー)。欄は gembase の受付との写しの並び(ボードだけの欄は最後)。
 * 状態(表示・受付)は読むだけで、動かせるのは admin の 確定・差戻し・取消 だけ。図面の紐付け、変更履歴もここ
 */
export function CardEditor({
  editor,
  roomId,
  card,
  readonly,
  role,
  recordUrl,
  linking,
  onStartLink,
  onCancelLink,
  onUnlink
}: {
  editor: Editor
  roomId: string
  card: RequestCardShape
  readonly: boolean
  role: Role
  /** gembase の画面の URL の型({id} を受付の $id に置き換える)。まだ読めていなければ空、読めなかったら null */
  recordUrl: string | null
  linking: boolean
  onStartLink: () => void
  onCancelLink: () => void
  onUnlink: (imageId: string) => void
}): JSX.Element {
  const p = card
  const update = (patch: Partial<RequestCardShape>) => updateCard(editor, card.id, patch)
  const [history, setHistory] = useState<HistoryEntry[] | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  // 読めなかったことは、「履歴はまだありません」と区別して出す(③-A141)
  const [historyError, setHistoryError] = useState<unknown>(null)
  useEffect(() => {
    if (!showHistory) return
    fetchHistory(roomId, card.id)
      .then((h) => {
        setHistory(h)
        setHistoryError(null)
      })
      .catch((e) => setHistoryError(loadFailure('変更履歴', e)))
  }, [showHistory, roomId, card.id, card.updatedAt])

  // 受付の操作(差戻し・取消は理由の欄を開いてから送る)
  const [pending, setPending] = useState<IntakeAction | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<unknown>(null)
  const actions = intakeActions(p, role)
  const actionsKey = actions.join(',')
  // 状態が変わって、開いていた操作がもうできないときは理由の欄を閉じる
  useEffect(() => {
    if (pending !== null && !actionsKey.split(',').includes(pending)) setPending(null)
  }, [pending, actionsKey])
  const runAction = async (to: IntakeAction, why?: string) => {
    setBusy(true)
    setActionError(null)
    try {
      await setIntakeState(roomId, card.id, to, why)
      setPending(null)
      setReason('')
    } catch (e) {
      setActionError(e)
    } finally {
      setBusy(false)
    }
  }

  // 「gembase へ送る」(ボードで作って止めているカード。member 以上)
  const canSend = p.sendHeld && p.gembaseId === '' && !p.archived && !readonly && (role === 'member' || role === 'admin')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<unknown>(null)
  const runSend = async () => {
    setSending(true)
    setSendError(null)
    try {
      await sendCard(roomId, card.id)
    } catch (e) {
      setSendError(e)
    } finally {
      setSending(false)
    }
  }
  /** 仕分け済みの受付では、両方向の欄は読むだけ(朝の画面で直す)。ボードだけの欄は直せる */
  const locked = (key: string): boolean => readonly || sortedLocked(p, key)

  const field = (label: string, key: TextKey, opts: { placeholder?: string; required?: boolean } = {}) => (
    <label className="field">
      <span>
        {label}
        {opts.required && <b className="req"> *</b>}
      </span>
      <input
        value={String(p[key])}
        placeholder={opts.placeholder ?? ''}
        disabled={locked(key)}
        onChange={(e) => update({ [key]: e.target.value } as Partial<RequestCardShape>)}
        data-field={key}
      />
    </label>
  )
  const linked = p.linkedShapeIds
    .map((id) => editor.getShape(id))
    .filter((s): s is ImageShape => !!s && s.type === 'image')

  const gembaseLink = recordUrl === null ? null : recordHref(recordUrl, p.gembaseId)
  const deskLink = deskHref(p.deskUrl)
  const badge = syncBadge(p)
  const note = syncNote(p)
  // gembase の語彙に無い検査方法(読み戻した値など)も、選択肢から消さずに見せる
  const methodOptions = p.inspMethod !== '' && !(INSP_METHODS as readonly string[]).includes(p.inspMethod) ? [p.inspMethod, ...INSP_METHODS] : INSP_METHODS

  return (
    <div className="editor" data-testid="card-editor">
      <div className="panel__head">
        <h2 data-testid="card-no">{p.no || '(採番待ち)'}</h2>
        <span className="qc-card__status" data-status={p.status} data-testid="card-status">
          {p.status}
        </span>
      </div>
      <div className="badges">
        {p.priority === '至急' && <span className="badge badge--urgent">至急</span>}
        {p.archived && <span className="badge">アーカイブ済み</span>}
        {p.intakeState !== '' && p.intakeState !== '確定' && (
          <span className="badge badge--intake" data-intake={p.intakeState} data-testid="intake-badge">
            {p.intakeState}
          </span>
        )}
        {badge && (
          <span className="badge badge--sync" data-tone={badge.tone} data-testid="sync-badge">
            {badge.text}
          </span>
        )}
      </div>
      {note && (
        <p className="hint hint--sync" data-testid="sync-note">
          {note}
        </p>
      )}
      {recordUrl === null && p.gembaseId !== '' && (
        <p className="hint" data-testid="record-url-error">
          gembase の設定を読めませんでした
        </p>
      )}
      {(gembaseLink || deskLink) && (
        <div className="editor__links">
          {gembaseLink && (
            <a className="btn" href={gembaseLink} target="_blank" rel="noopener noreferrer" data-testid="open-gembase">
              gembase で開く
            </a>
          )}
          {deskLink && (
            // 机のアプリを呼び出す pdfdesk:// の URL。新しい頁は開かない(開くと、アプリを呼んだあとに空の頁が残る)
            <a className="btn" href={deskLink} data-testid="open-desk">
              机で開く
            </a>
          )}
        </div>
      )}
      {canSend && (
        <div className="intake-actions" data-testid="send-box">
          <div className="intake-actions__row">
            <button className="btn btn--primary" disabled={sending} onClick={() => void runSend()} data-testid="send-gembase">
              {sending ? '送信中…' : 'gembase へ送る'}
            </button>
          </div>
          <ErrorNote error={sendError} testId="send-error" />
        </div>
      )}
      {p.sortedAt !== '' && (
        <p className="hint" data-testid="sorted-note">
          仕分け済みの受付です。工事名・品番などは朝の画面で直してください(件名・担当・机の URL はここで直せます)
        </p>
      )}
      {!readonly && p.archived && (
        <button className="btn" onClick={() => update({ archived: false })}>
          ボードに戻す
        </button>
      )}

      {actions.length > 0 && (
        <div className="intake-actions" data-testid="intake-actions">
          <div className="intake-actions__row">
            {actions.map((a) => (
              <button
                key={a}
                className={`btn${a === '取消' ? ' btn--danger' : ''}`}
                data-active={pending === a}
                disabled={busy}
                data-testid={`intake-${a}`}
                onClick={() => {
                  setActionError(null)
                  if (a === '確定') {
                    setPending(null)
                    void runAction(a)
                  } else setPending(a)
                }}
              >
                {a}
              </button>
            ))}
          </div>
          {pending !== null && (
            <div className="intake-actions__reason" data-testid="intake-reason-box">
              <label className="field">
                <span>
                  {pending}の理由<b className="req"> *</b>
                </span>
                <textarea
                  rows={3}
                  value={reason}
                  maxLength={REASON_MAX}
                  disabled={busy}
                  onChange={(e) => setReason(e.target.value)}
                  data-testid="intake-reason"
                  autoFocus
                />
              </label>
              <div className="intake-actions__row">
                <button className="btn btn--primary" disabled={busy || reason.trim() === ''} onClick={() => void runAction(pending, reason.trim())} data-testid="intake-send">
                  {busy ? '送信中…' : `${pending}にする`}
                </button>
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() => {
                    setPending(null)
                    setActionError(null)
                  }}
                  data-testid="intake-cancel"
                >
                  やめる
                </button>
              </div>
            </div>
          )}
          <ErrorNote error={actionError} testId="intake-error" />
        </div>
      )}

      {field('工事名', 'project', { placeholder: '例: 試験工事', required: true })}
      {field('依頼者', 'requester', { required: true })}
      {field('依頼部門', 'dept')}
      {field('品番', 'partNo', { placeholder: '例: A-1234', required: true })}
      <label className="field">
        <span>
          検査方法<b className="req"> *</b>
        </span>
        <select value={p.inspMethod} disabled={locked('inspMethod')} onChange={(e) => update({ inspMethod: e.target.value })} data-field="inspMethod">
          <option value="">選択してください</option>
          {methodOptions.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
      {field('溶接線', 'weldNo', { placeholder: p.inspMethod === 'UT' ? '例: W-01' : '', required: p.inspMethod === 'UT' })}
      <div className="editor__pair">
        {field('ロット', 'lot')}
        {field('数量', 'qty')}
      </div>
      <label className="field">
        <span>
          希望納期<b className="req"> *</b>
        </span>
        <input type="date" value={p.dueDate} disabled={locked('dueDate')} onChange={(e) => update({ dueDate: e.target.value })} data-field="dueDate" />
      </label>
      <label className="field">
        <span>優先度</span>
        <select value={p.priority} disabled={locked('priority')} onChange={(e) => update({ priority: e.target.value as Priority })} data-field="priority">
          {PRIORITIES.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>備考・検査項目</span>
        <textarea rows={3} value={p.note} disabled={locked('note')} onChange={(e) => update({ note: e.target.value })} data-field="note" />
      </label>

      <div className="panel__head">
        <h3>ボードだけの欄</h3>
        <span className="muted">gembase には送りません</span>
      </div>
      {field('件名', 'title')}
      {field('担当検査員', 'assignee')}
      {field('机の URL', 'deskUrl', { placeholder: 'pdfdesk://open?page_key=…' })}
      {p.deskUrl.trim() !== '' && !deskLink && (
        <p className="hint" data-testid="desk-url-invalid">
          机が作る形(pdfdesk://open?page_key=…)ではないので、リンクにしません
        </p>
      )}
      <div className="field">
        <span>依頼日</span>
        <span className="grid__ro" data-field="requestedAt">
          {p.requestedAt || '-'}
        </span>
      </div>

      <div className="panel__head">
        <h3>関連図面 {linked.length > 0 && `(${linked.length})`}</h3>
        {!readonly &&
          (linking ? (
            <button className="btn" onClick={onCancelLink}>
              中止
            </button>
          ) : (
            <button className="btn" onClick={onStartLink} data-testid="start-link">
              図面を紐付け
            </button>
          ))}
      </div>
      {linking && <p className="hint">キャンバス上の図面、または下の一覧の図面をクリックしてください。</p>}
      {linked.length > 0 && (
        <ul className="linked" data-testid="linked-images">
          {linked.map((img) => {
            const src = img.src || null
            return (
              <li key={img.id}>
                <button className="linked__thumb" onClick={() => focusShape(editor, img.id)} title="図面へ移動">
                  {src ? <img src={src} alt="" /> : <div className="gallery__ph" />}
                </button>
                <span className="gallery__name">{img.name || '画像'}</span>
                {!readonly && (
                  <button className="link" onClick={() => onUnlink(img.id)} title="紐付けを外す">
                    ✕
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}

      <div className="panel__head">
        <h3>変更履歴</h3>
        <button className="link" onClick={() => setShowHistory((v) => !v)} data-testid="toggle-history">
          {showHistory ? '閉じる' : '表示'}
        </button>
      </div>
      {showHistory && (
        <ul className="history" data-testid="history">
          {historyError !== null && (
            <li>
              <ErrorNote error={historyError} testId="history-error" />
            </li>
          )}
          {history === null && historyError === null && <li className="muted">読み込み中…</li>}
          {history?.length === 0 && historyError === null && <li className="muted">履歴はまだありません</li>}
          {history?.map((h, i) => (
            <li key={i}>
              <span className="history__when">{new Date(h.ts).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
              <b>{h.user}</b>
              <span>{describe(h)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const FIELD_LABEL: Record<string, string> = {
  status: '状態',
  intakeState: '受付の状態',
  syncState: '同期',
  title: '件名',
  project: '工事名',
  dept: '部門',
  partNo: '品番',
  inspMethod: '検査方法',
  weldNo: '溶接線',
  lot: 'ロット',
  qty: '数量',
  requester: '依頼者',
  requestedAt: '依頼日',
  note: '備考',
  assignee: '担当',
  deskUrl: '机の URL',
  dueDate: '納期',
  priority: '優先度',
  archived: 'アーカイブ',
  linkedShapeIds: '関連図面',
  no: '受付番号',
  sendHeld: '送らずに止める',
  sortedAt: '仕分け',
  closedAt: '完了・取消の時刻',
  x: '位置',
  y: '位置',
  w: '大きさ',
  h: '大きさ',
  rotation: '回転',
  z: '重なり'
}

function describe(h: HistoryEntry): string {
  if (h.action === 'create') return '作成'
  if (h.action === 'delete') return '削除'
  const parts = Object.entries(h.fields)
    .filter(([k]) => !['x', 'y', 'w', 'h', 'z', 'rotation'].includes(k))
    .map(([k, v]) => `${FIELD_LABEL[k] ?? k}: ${Array.isArray(v) ? `${v.length} 件` : typeof v === 'boolean' ? (v ? 'はい' : 'いいえ') : String(v ?? '')}`)
  if (parts.length === 0) return '移動・サイズ変更'
  return parts.join(' / ')
}
