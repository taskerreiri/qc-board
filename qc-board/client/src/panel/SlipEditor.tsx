import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import { FORM_LABELS, checkDeadline11, defectScore } from '@shared/inspection'
import { REQUEST_STATUSES, canTransition, todayString, type InspectionSlipShape, type RequestStatus } from '@shared/shapes'
import { fetchHistory, type HistoryEntry } from '../api'
import type { BoardEditor as Editor } from '../canvas/editor'
import { SafetyInfo } from './SafetyInfo'
import { makeField, type StringKeys } from './formFields'
import { addLine, useLines } from './useCards'

/**
 * 検査連絡票(様式-4)のヘッダ編集フォーム。明細行は一覧だけ出し、編集は LineEditor に渡す。
 *
 * 締切(希望検査日の前日 11:00)は**警告に留めて送信は止めない**。
 * 紙の注記が「対応できない場合もあります」であり、受付を禁じていないため。
 */
export function SlipEditor({
  editor,
  roomId,
  slip,
  readonly
}: {
  editor: Editor
  roomId: string
  slip: InspectionSlipShape
  readonly: boolean
}): JSX.Element {
  const p = slip
  const update = (patch: Partial<InspectionSlipShape>) => editor.updateShape<InspectionSlipShape>(slip.id, patch)
  const field = makeField(p, readonly, update)
  const lines = useLines(editor, slip.id)
  const [history, setHistory] = useState<HistoryEntry[] | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  useEffect(() => {
    if (!showHistory) return
    fetchHistory(roomId, slip.id).then(setHistory).catch(() => setHistory([]))
  }, [showHistory, roomId, slip.id, slip.updatedAt])

  const deadline = checkDeadline11(p.desiredDate, new Date())
  const live = lines.filter((l) => !l.voided)

  /** 押印欄。「自分」を押すとログイン名が入る。検査員だけは検査実施日も同時に埋める */
  const stamp = (label: string, key: StringKeys<InspectionSlipShape>, alsoInspectedAt = false) => (
    <label className="field field--stamp" key={String(key)}>
      <span>{label}</span>
      <span className="stamp">
        <input
          value={String(p[key] ?? '')}
          disabled={readonly}
          onChange={(e) => update({ [key]: e.target.value } as Partial<InspectionSlipShape>)}
          data-field={String(key)}
        />
        {!readonly && (
          <button
            className="chip"
            title="自分の名前を入れる"
            data-stamp={String(key)}
            onClick={() =>
              update(
                alsoInspectedAt && !p.inspectedAt
                  ? ({ [key]: editor.userName, inspectedAt: todayString() } as Partial<InspectionSlipShape>)
                  : ({ [key]: editor.userName } as Partial<InspectionSlipShape>)
              )
            }
          >
            自分
          </button>
        )}
      </span>
    </label>
  )

  return (
    <div className="editor" data-testid="slip-editor">
      <div className="panel__head">
        <h2>{p.no || '(採番待ち)'}</h2>
        {!readonly && p.status !== '取消' && (
          <button className="btn btn--danger" onClick={() => update({ status: '取消' })} title="連絡票は消さずに取消状態にします" data-testid="slip-cancel">
            取消
          </button>
        )}
      </div>
      <div className="badges">
        <span className="badge">様式-{p.formType} {FORM_LABELS[p.formType]}</span>
        {p.archived && <span className="badge">アーカイブ済み</span>}
      </div>
      {!readonly && p.archived && (
        <button className="btn" onClick={() => update({ archived: false })}>
          ボードに戻す
        </button>
      )}
      {deadline.known && !deadline.inTime && (
        <p className="hint" data-testid="slip-deadline">
          {deadline.message}
        </p>
      )}

      <label className="field">
        <span>状態</span>
        <select value={p.status} disabled={readonly} onChange={(e) => update({ status: e.target.value as RequestStatus })} data-field="status">
          {REQUEST_STATUSES.filter((s) => canTransition(p.status, s)).map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      {field('依頼日', 'requestedAt', { type: 'date' })}
      {field('工事名', 'projectName')}
      {field('構造物', 'structure')}
      {field('ブロック', 'block')}
      {field('希望検査日', 'desiredDate', { type: 'date' })}
      {field('希望時刻', 'desiredTime', { type: 'time' })}
      {field('検査場所', 'place')}

      <SafetyInfo slip={p} readonly={readonly} onChange={update} />
      {field('安全に関する記事', 'safetyNote', { rows: 2 })}

      <div className="panel__head">
        <h3>確認・依頼元</h3>
      </div>
      {stamp('技術担当', 'techBy')}
      {field('依頼元(班)', 'reqTeam')}
      {stamp('依頼者', 'reqBy')}
      {stamp('立会者', 'reqWitness')}

      <div className="panel__head">
        <h3>品質保証</h3>
      </div>
      {field('検査実施日', 'inspectedAt', { type: 'date' })}
      {stamp('課長', 'qaManager')}
      {stamp('担当', 'qaBy')}
      {stamp('検査員', 'qaInspector', true)}

      <div className="panel__head">
        <h3>明細 {live.length > 0 && `(${live.length})`}</h3>
        {!readonly && (
          <button className="btn" onClick={() => addLine(editor, p, lines)} data-testid="add-line">
            + 行
          </button>
        )}
      </div>
      {lines.length === 0 ? (
        <p className="muted">明細がありません。「+ 行」で部材を足してください。</p>
      ) : (
        <ul className="lines" data-testid="slip-lines">
          {lines.map((l) => (
            <li key={l.id}>
              <button className="lines__item" data-voided={l.voided} onClick={() => editor.select(l.id)} data-line={l.id}>
                <span className="lines__no">{l.order + 1}</span>
                <span className="lines__name">{l.memberNo || '(部材番号なし)'}</span>
                <span className="lines__kind">{l.kind}</span>
                <span className="lines__score">{defectScore(l) || ''}</span>
                <span className="lines__judgment" data-judgment={l.judgment}>
                  {l.judgment === '未判定' ? '' : l.judgment}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="panel__head">
        <h3>変更履歴</h3>
        <button className="link" onClick={() => setShowHistory((v) => !v)} data-testid="slip-toggle-history">
          {showHistory ? '閉じる' : '表示'}
        </button>
      </div>
      {showHistory && (
        <ul className="history" data-testid="slip-history">
          {history === null && <li className="muted">読み込み中…</li>}
          {history?.length === 0 && <li className="muted">履歴はまだありません</li>}
          {history?.map((h, i) => (
            <li key={i}>
              <span className="history__when">
                {new Date(h.ts).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </span>
              <b>{h.user}</b>
              <span>{describeSlip(h)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const SLIP_FIELD_LABEL: Record<string, string> = {
  status: '状態',
  formType: '様式',
  no: '受付番号',
  requestedAt: '依頼日',
  projectName: '工事名',
  structure: '構造物',
  block: 'ブロック',
  desiredDate: '希望検査日',
  desiredTime: '希望時刻',
  place: '検査場所',
  safetyNote: '安全記事',
  techBy: '技術担当',
  reqTeam: '依頼元',
  reqBy: '依頼者',
  reqWitness: '立会者',
  inspectedAt: '検査実施日',
  qaManager: '品証課長',
  qaBy: '品証担当',
  qaInspector: '検査員',
  archived: 'アーカイブ'
}

const SAFETY_LABEL: Record<string, string> = {
  s_scaffold: '足場',
  s_lap: 'ラップ作業',
  s_light: '照明',
  s_around: '周辺情報',
  s_fall: '落下物',
  s_changed: '状況変化',
  s_sheet: '確認シート'
}

function describeSlip(h: HistoryEntry): string {
  if (h.action === 'create') return '作成'
  if (h.action === 'delete') return '削除'
  const parts = Object.entries(h.fields)
    .filter(([k]) => !['x', 'y', 'w', 'h', 'z', 'rotation'].includes(k))
    .map(([k, v]) => {
      const label = SAFETY_LABEL[k] ?? SLIP_FIELD_LABEL[k] ?? k
      const val = typeof v === 'boolean' ? (v ? 'はい' : 'いいえ') : Array.isArray(v) ? `${v.length} 件` : String(v ?? '')
      return `${label}: ${val || '(空)'}`
    })
  if (parts.length === 0) return '移動・サイズ変更'
  return parts.join(' / ')
}
