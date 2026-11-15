import type { JSX } from 'react'
import { ApiError, loginPath } from './api'

/** 画面の操作が失敗したときの知らせ。サーバーの文をそのまま出し、401(ログインが切れた)なら入り直すリンクを添える */
export function ErrorNote({ error, testId = 'error-note' }: { error: unknown; testId?: string }): JSX.Element | null {
  if (error === null || error === undefined || error === '') return null
  const e = error instanceof ApiError ? error : null
  const message = e ? e.message : error instanceof Error ? error.message : String(error)
  return (
    <div className="error" role="alert" data-testid={testId}>
      {e && e.errors.length > 1 ? (
        <ul className="error__list">
          {e.errors.map((t, i) => (
            <li key={i}>{t}</li>
          ))}
        </ul>
      ) : (
        <span>{message}</span>
      )}
      {e?.status === 401 && (
        <>
          {' '}
          <a className="link" href={loginPath()} data-testid="login-again">
            もう一度ログイン
          </a>
        </>
      )}
    </div>
  )
}
