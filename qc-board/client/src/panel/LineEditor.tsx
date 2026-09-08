import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import { JUDGMENTS, LINE_KINDS, defectCount, defectScore, type Judgment, type LineKind } from '@shared/inspection'
import { todayString, type InspectionLineShape, type InspectionSlipShape } from '@shared/shapes'
import { fetchHistory, type HistoryEntry } from '../api'
import type { BoardEditor as Editor } from '../canvas/editor'
import { DefectCounter } from './DefectCounter'
import { makeField } from './formFields'

/**
 * 検査連絡票の明細行(部材 1 本)の編集フォーム。
 *
 * 是正処置と判定は「誰が・いつ」を 1 回の update で一緒に書く。
 * 2 回に分けると監査履歴が 2 行に割れ、片方だけ同期が届いた瞬間に
 * 「日付だけ入っていて記入者が空」という状態がボード上に見えるため。
 */
export function LineEditor({
  editor,
  roomId,
  line,
  slip,
  readonly,
  onBack
}: {
  editor: Editor
  roomId: string
  line: InspectionLineShape
  slip: InspectionSlipShape | null
  readonly: boolean
  onBack: () => void
}): JSX.Element {
  const p = line
  const update = (patch: Partial<InspectionLineShape>) => editor.updateShape<InspectionLineShape>(line.id, patch)
  const field = makeField(p, readonly, update)
  const [history, setHistory] = useState<HistoryEntry[] | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  useEffect(() => {
    if (!showHistory) return
    fetchHistory(roomId, line.id).then(setHistory).catch(() => setHistory([]))
  }, [showHistory, roomId, line.id, line.updatedAt])

  const score = defectScore(p)
  const count = defectCount(p)

  return (
    <div className="editor" data-testid="line-editor">
      <div className="panel__head">
        <h2>明細 {p.order + 1}</h2>
        {slip && (
          <button className="link" onClick={onBack} data-testid="line-back">
            {slip.no || '連絡票'} へ
          </button>
        )}
      </div>
      <div className="badges">
        <span className="badge" data-testid="line-score">
          欠陥 {count} 件 / {score} 点
        </span>
        {p.judgment !== '未判定' && (
          <span className={p.judgment === '適合' ? 'badge badge--ok' : 'badge badge--urgent'}>{p.judgment}</span>
        )}
        {p.voided && <span className="badge">取消</span>}
        {p.archived && <span className="badge">アーカイブ済み</span>}
      </div>
      {!readonly && p.voided && (
        <button className="btn" onClick={() => update({ voided: false })} data-testid="line-restore">
          取消を戻す
        </button>
      )}

      <label className="field">
        <span>区分</span>
        <select value={p.kind} disabled={readonly} onChange={(e) => update({ kind: e.target.value as LineKind })} data-field="kind">
          {LINE_KINDS.map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      </label>
      {field('部材番号', 'memberNo', { placeholder: '例: G1-3' })}
      {field('溶接完了日', 'weldFinishedAt', { type: 'date' })}
      {field('検査実施長', 'inspectedLength', { placeholder: '例: 12.5m' })}

      <div className="panel__head">
        <h3>欠陥</h3>
        <span className="muted">押すと 1 件ずつ増えます</span>
      </div>
      <DefectCounter line={p} readonly={readonly} onChange={update} />

      <div className="panel__head">
        <h3>判定</h3>
      </div>
      <div className="result-row" data-testid="judgment-row">
        {JUDGMENTS.map((j) => (
          <button
            key={j}
            className="chip"
            data-active={p.judgment === j}
            data-judgment={j}
            disabled={readonly}
            onClick={() => update({ judgment: j as Judgment })}
          >
            {j}
          </button>
        ))}
      </div>

      <div className="panel__head">
        <h3>不適合箇所 是正処置</h3>
        {p.correctedAt && (
          <span className="muted">
            {p.correctedBy} · {p.correctedAt}
          </span>
        )}
      </div>
      <label className="field field--row">
        <input
          type="checkbox"
          checked={p.corrected}
          disabled={readonly}
          data-field="corrected"
          onChange={(e) =>
            update(
              e.target.checked
                ? { corrected: true, correctedAt: todayString(), correctedBy: editor.userName }
                : { corrected: false, correctedAt: '', correctedBy: '' }
            )
          }
        />
        <span>是正処置済み(チェックで記入者と日付が入ります)</span>
      </label>
      {field('備考', 'remark', { rows: 2 })}

      {!readonly && !p.voided && (
        <button className="btn btn--danger" onClick={() => update({ voided: true })} title="行は消さずに取消にします" data-testid="line-void">
          この行を取消
        </button>
      )}

      <div className="panel__head">
        <h3>変更履歴</h3>
        <button className="link" onClick={() => setShowHistory((v) => !v)} data-testid="line-toggle-history">
          {showHistory ? '閉じる' : '表示'}
        </button>
      </div>
      {showHistory && (
        <ul className="history" data-testid="line-history">
          {history === null && <li className="muted">読み込み中…</li>}
          {history?.length === 0 && <li className="muted">履歴はまだありません</li>}
          {history?.map((h, i) => (
            <li key={i}>
              <span className="history__when">
                {new Date(h.ts).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </span>
              <b>{h.user}</b>
              <span>{describeLine(h)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const LINE_FIELD_LABEL: Record<string, string> = {
  kind: '区分',
  memberNo: '部材番号',
  weldFinishedAt: '溶接完了日',
  inspectedLength: '検査実施長',
  judgment: '判定',
  corrected: '是正処置',
  correctedAt: '是正日',
  correctedBy: '是正記入者',
  remark: '備考',
  voided: '取消',
  archived: 'アーカイブ',
  order: '行番号',
  slipId: '連絡票'
}

function describeLine(h: HistoryEntry): string {
  if (h.action === 'create') return '作成'
  if (h.action === 'delete') return '削除'
  const parts = Object.entries(h.fields)
    .filter(([k]) => !['x', 'y', 'w', 'h', 'z', 'rotation'].includes(k))
    .map(([k, v]) => {
      const label = k.startsWith('d_') ? `欠陥 ${k.slice(2)}` : LINE_FIELD_LABEL[k] ?? k
      const val = typeof v === 'boolean' ? (v ? 'はい' : 'いいえ') : Array.isArray(v) ? `${v.length} 件` : String(v ?? '')
      return `${label}: ${val}`
    })
  if (parts.length === 0) return '移動・サイズ変更'
  return parts.join(' / ')
}
