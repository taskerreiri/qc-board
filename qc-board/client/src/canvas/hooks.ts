import { createContext, useContext, useSyncExternalStore } from 'react'
import type { BoardEditor } from './editor'
import type { EditorSnapshot } from './types'

export const EditorContext = createContext<BoardEditor | null>(null)

export function useEditor(): BoardEditor {
  const e = useContext(EditorContext)
  if (!e) throw new Error('EditorContext がありません')
  return e
}

const NO_SUBSCRIBE = (): (() => void) => () => undefined

/** エディタがまだ無い間は false。切れている間の読み取り専用(接続が戻れば false)を、パネルが読む(③-A58 follow-up) */
export function useEditorReadonly(editor: BoardEditor | null): boolean {
  return useSyncExternalStore(editor ? editor.subscribe : NO_SUBSCRIBE, () => (editor ? editor.getSnapshot().readonly : false))
}

/** エディタのスナップショットを購読する。セレクタは毎回呼ばれるので軽く保つ */
export function useEditorSnapshot(editor: BoardEditor): EditorSnapshot {
  return useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getSnapshot)
}
