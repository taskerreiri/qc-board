import type { JSX } from 'react'
import { useEffect, useState } from 'react'
import { navigate } from '../App'
import { createRoom, listRooms, login, logout, me, type Me, type RoomMeta } from '../api'
import { loadFailure } from '../cardView'
import { ErrorNote } from '../ErrorNote'
import { getUserName, setUserName } from '../user'

export function Landing(): JSX.Element {
  const [user, setUser] = useState<Me | null>(null)
  // 今のログインを確かめ終えるまでは、ログインの欄もボードの一覧も出さない(入っている人にログインの欄が一瞬出るのを避ける)
  const [checked, setChecked] = useState(false)
  const [name, setName] = useState(getUserName)
  const [password, setPassword] = useState('')
  const [rooms, setRooms] = useState<RoomMeta[]>([])
  const [newRoom, setNewRoom] = useState('')
  const [error, setError] = useState<unknown>('')
  // ログインの状態を確かめられなかった(サーバーの不調・網断)。ログインの欄に落とさず、再読み込みを促す(③-A142)
  const [meFailed, setMeFailed] = useState(false)

  useEffect(() => {
    me()
      .then((u) => {
        setUser(u)
        if (u) setName(u.name)
      })
      .catch((e) => {
        setMeFailed(true)
        setError(loadFailure('ログインの状態', e))
      })
      .finally(() => setChecked(true))
  }, [])

  // 部屋の一覧は管理者だけが読める(依頼者は依頼フォームだけ。論点 B2)。依頼者には読みに行かない
  const isAdmin = user?.role === 'admin'
  useEffect(() => {
    if (!isAdmin) return
    listRooms().then(setRooms).catch((e) => setError(loadFailure('ボードの一覧', e)))
  }, [isAdmin])

  const doLogin = async () => {
    setError('')
    try {
      const u = await login(name, password)
      setUserName(u.name)
      setUser(u)
      // パスワードは入れた直後に捨てる(画面の状態に残さない)
      setPassword('')
      const next = new URLSearchParams(window.location.search).get('next')
      if (next && next.startsWith('/')) navigate(next)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const doLogout = async () => {
    setError('')
    try {
      await logout()
    } catch (e) {
      // 出られていない(サーバーの不調・網断)。ログイン中のまま、理由を出す
      setError(new Error('ログアウトできませんでした。通信を確かめて、もう一度試してください'))
      return
    }
    setUser(null)
    setRooms([])
    setPassword('')
  }

  const create = async () => {
    const n = newRoom.trim()
    if (!n) return
    try {
      const meta = await createRoom(n)
      setRooms((r) => [...r, meta])
      setNewRoom('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const canWrite = isAdmin // ボードを作る欄は管理者だけ(依頼者には出さない)

  return (
    <div className="landing">
      <div className="landing__card">
        <h1>QC Board</h1>
        <p className="landing__lead">
          {!checked ? '' : user ? (isAdmin ? 'ボードを選んでください。' : '依頼は、統括から受け取った依頼フォームのリンクから出します。') : 'gembase と同じアカウントでログインします'}
        </p>
        <ErrorNote error={error} />

        {!checked ? (
          <p className="muted">確認しています…</p>
        ) : meFailed ? (
          <button className="btn btn--lg" onClick={() => window.location.reload()} data-testid="reload">
            再読み込み
          </button>
        ) : !user ? (
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              doLogin()
            }}
          >
            <label className="field">
              <span>ユーザー名</span>
              <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="username" autoFocus />
            </label>
            <label className="field">
              <span>パスワード</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
            </label>
            <button className="btn btn--primary btn--lg" type="submit" disabled={!name.trim() || !password}>
              ログイン
            </button>
          </form>
        ) : (
          <>
            <div className="who">
              <span>
                <b>{user.name}</b> <span className="role">{roleLabel(user.role)}</span>
              </span>
              <button className="link" onClick={doLogout}>
                ログアウト
              </button>
            </div>
            {isAdmin && <h2>ボード</h2>}
            <ul className="rooms">
              {rooms.map((r) => (
                <li key={r.id} className="rooms__row">
                  <button onClick={() => navigate(`/b/${encodeURIComponent(r.id)}`)}>{r.name}</button>
                  {canWrite && (
                    <button className="btn rooms__form" onClick={() => navigate(`/form/${encodeURIComponent(r.id)}`)} data-testid={`form-link-${r.id}`}>
                      依頼を出す
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {canWrite && (
              <div className="field field--row">
                <input
                  value={newRoom}
                  onChange={(e) => setNewRoom(e.target.value)}
                  placeholder="新しいボード名"
                  onKeyDown={(e) => e.key === 'Enter' && create()}
                />
                <button className="btn" onClick={create} disabled={!newRoom.trim()}>
                  作成
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

export function roleLabel(role: Me['role']): string {
  return role === 'admin' ? '管理者' : role === 'viewer' ? '閲覧のみ' : 'メンバー'
}
