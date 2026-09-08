import { useMemo } from 'react'
import { LINE_H, SLIP_H, SLIP_W, type ImageShape, type InspectionLineShape, type InspectionSlipShape, type RequestCardShape, type Shape } from '@shared/shapes'
import type { BoardEditor } from '../canvas/editor'
import { useEditorSnapshot } from '../canvas/hooks'

/** ボード上の依頼カード一覧(リアクティブ) */
export function useCards(editor: BoardEditor): RequestCardShape[] {
  const snap = useEditorSnapshot(editor)
  return useMemo(() => snap.allShapes.filter((s): s is RequestCardShape => s.type === 'request-card'), [snap.allShapes])
}

/**
 * ボード上の検査連絡票一覧(リアクティブ)。
 * useCards は 1 文字も変えていない。あちらは一覧・集計・CSV・kintone の唯一の入力で、
 * 新しい型を混ぜると行数を数えている検証が一斉に落ちるため。
 */
export function useSlips(editor: BoardEditor): InspectionSlipShape[] {
  const snap = useEditorSnapshot(editor)
  return useMemo(() => snap.allShapes.filter((s): s is InspectionSlipShape => s.type === 'inspection-slip'), [snap.allShapes])
}

/** ある連絡票に属する明細行(order 昇順)。順序は z ではなく order で決める */
export function useLines(editor: BoardEditor, slipId: string | null): InspectionLineShape[] {
  const snap = useEditorSnapshot(editor)
  return useMemo(() => {
    if (!slipId) return []
    return snap.allShapes
      .filter((s): s is InspectionLineShape => s.type === 'inspection-line' && s.slipId === slipId)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  }, [snap.allShapes, slipId])
}

/** 画面中央に検査連絡票(様式-4)を作り、空の明細を 1 行添えて選択する */
export function addSlipAtCenter(editor: BoardEditor): void {
  const el = document.querySelector('.board') as HTMLElement | null
  const w = el?.clientWidth ?? 800
  const h = el?.clientHeight ?? 600
  const c = editor.screenToPage({ x: w / 2, y: h / 2 })
  const s = editor.createShape<InspectionSlipShape>({
    type: 'inspection-slip',
    x: c.x - SLIP_W / 2,
    y: c.y - SLIP_H / 2,
    formType: '4',
    requestedAt: today(),
    reqBy: editor.userName
  })
  editor.createShape<InspectionLineShape>({
    type: 'inspection-line',
    slipId: s.id,
    order: 0,
    x: s.x + SLIP_W + 16,
    y: s.y
  })
  editor.select(s.id)
}

/** A モード(帳票)の明細表の寸法。ShapeView の描画と揃える */
const SLIP_HEAD_H = 134
const TABLE_HEAD_H = 20
const ROW_H = 22
const FOOT_H = 16

/** n 行がちょうど収まる連絡票の高さ */
export function slipHeightFor(n: number): number {
  return Math.max(SLIP_H, SLIP_HEAD_H + TABLE_HEAD_H + n * ROW_H + FOOT_H)
}

/** 明細行を 1 行足す。order は同じ連絡票の最大 + 1(同時追加でも行が消えない) */
export function addLine(editor: BoardEditor, slip: InspectionSlipShape, siblings: InspectionLineShape[]): void {
  const order = siblings.reduce((m, l) => Math.max(m, l.order), -1) + 1
  const s = editor.createShape<InspectionLineShape>({
    type: 'inspection-line',
    slipId: slip.id,
    order,
    // B モード(明細 1 行 = カード 1 枚)で重ならないよう、連絡票の右横に段積みする
    x: slip.x + slip.w + 16,
    y: slip.y + order * (LINE_H + 8)
  })
  // 収まらない行は「+N 行」と示すだけで描かれないので、入るように連絡票を伸ばす。
  // 描画側を伸ばすのではなく図形の高さを直すのは、外接矩形がずれると
  // PNG 書き出し・全体表示・ミニマップから下が切れるため
  const need = slipHeightFor(siblings.length + 1)
  if (slip.h < need) editor.updateShape<InspectionSlipShape>(slip.id, { h: need })
  editor.select(s.id)
}

/** ボード上の画像図形一覧(リアクティブ) */
export function useImages(editor: BoardEditor): ImageShape[] {
  const snap = useEditorSnapshot(editor)
  return useMemo(() => snap.allShapes.filter((s): s is ImageShape => s.type === 'image'), [snap.allShapes])
}

/** 単一選択されている図形(なければ null) */
export function useSingleSelection(editor: BoardEditor): Shape | null {
  const snap = useEditorSnapshot(editor)
  return snap.selection.length === 1 ? (snap.byId.get(snap.selection[0]!) ?? null) : null
}

export function focusShape(editor: BoardEditor, id: string): void {
  editor.zoomTo(id)
}

export function updateCard(editor: BoardEditor, id: string, patch: Partial<RequestCardShape>): void {
  editor.updateShape<RequestCardShape>(id, patch)
}

/** 画面中央に依頼カードを作って選択する */
export function addCardAtCenter(editor: BoardEditor): void {
  const snap = editor.getSnapshot()
  void snap
  const el = document.querySelector('.board') as HTMLElement | null
  const w = el?.clientWidth ?? 800
  const h = el?.clientHeight ?? 600
  const c = editor.screenToPage({ x: w / 2, y: h / 2 })
  const s = editor.createShape<RequestCardShape>({
    type: 'request-card',
    x: c.x - 110,
    y: c.y - 66,
    requester: editor.userName,
    requestedAt: today()
  })
  editor.select(s.id)
}

function today(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
