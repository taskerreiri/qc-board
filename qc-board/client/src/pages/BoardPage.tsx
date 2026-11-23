import type { JSX } from 'react'
import { useEffect, useRef, useState } from 'react'
import type { RequestCardShape } from '@shared/shapes'
import { WS_SESSION_ENDED } from '@shared/vocab'
import type { BoardEditor as Editor } from '../canvas/editor'
import { navigate } from '../App'
import { fetchAdminHealth, fetchBoardConfig, listRooms, loginPath, me, type Me } from '../api'
import { adminBannerLines, cardParamRequested, deepLinkStep, parseCardParam, sessionCheckDue } from '../cardView'
import { Board, type BoardStatus } from '../canvas/Board'
import { Sidebar } from '../panel/Sidebar'
import { RequestSheet } from '../panel/RequestSheet'
import { roleLabel } from './Landing'
import { useEditorReadonly, useEditorSnapshot } from '../canvas/hooks'
import { VersionsMenu } from '../canvas/VersionsMenu'

const DRAWER_KEY = 'qc.drawerOpen'
const DRAWER_H_KEY = 'qc.drawerHeight'
const DRAWER_MIN = 160
// 指の操作では、ボタンが 44px・つまみが 24px あるので、一覧の行が残る高さまで下げさせない(③-A144 follow-up)
const DRAWER_MIN_COARSE = 400
const drawerMin = (): number => {
  try {
    return window.matchMedia('(pointer: coarse)').matches ? DRAWER_MIN_COARSE : DRAWER_MIN
  } catch {
    return DRAWER_MIN
  }
}

export function BoardPage({ roomId }: { roomId: string }): JSX.Element {
  const [user, setUser] = useState<Me | null | undefined>(undefined)
  const [title, setTitle] = useState(roomId)
  const [status, setStatus] = useState<BoardStatus>('connecting')
  const [peers, setPeers] = useState(0)
  const [editor, setEditor] = useState<Editor | null>(null)
  // 切れている間は、盤面だけでなく一覧・サイドバーも読み取り専用にする(入力欄が生きたまま、打った文字が戻る、をしない)
  const offlineLocked = useEditorReadonly(editor)
  // gembase の画面の URL の型({id} を受付の $id に置き換える)。読めるまでは空、読めなかったら null(編集欄にその旨を出す)
  const [recordUrl, setRecordUrl] = useState<string | null>('')
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 900)
  const [drawerH, setDrawerH] = useState(() => {
    try {
      const v = Number(localStorage.getItem(DRAWER_H_KEY))
      return v >= drawerMin() ? v : Math.max(260, drawerMin())
    } catch {
      return 260
    }
  })
  // ドロワー上端のドラッグで高さを変える
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault()
    const startY = e.clientY
    const startH = drawerH
    const max = Math.round(window.innerHeight * 0.75)
    const move = (ev: PointerEvent) => setDrawerH(Math.min(max, Math.max(drawerMin(), startH + (startY - ev.clientY))))
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      setDrawerH((h) => {
        try {
          localStorage.setItem(DRAWER_H_KEY, String(h))
        } catch {
          /* ignore */
        }
        return h
      })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    // ブラウザが縦・横のドラッグをスクロールとして取ると pointerup でなく pointercancel が来る。監視を外さないと、次に何かを押すまで指の動きで動き続ける(③-A145)
    window.addEventListener('pointercancel', up)
  }
  const [drawerOpen, setDrawerOpen] = useState(() => {
    try {
      return localStorage.getItem(DRAWER_KEY) !== '0'
    } catch {
      return true
    }
  })

  useEffect(() => {
    me()
      .then((u) => {
        if (!u) navigate(loginPath())
        else setUser(u)
      })
      .catch(() => navigate('/'))
  }, [])

  useEffect(() => {
    if (!user || user.role !== 'admin') return
    fetchBoardConfig()
      .then((c) => setRecordUrl(c.recordUrl))
      .catch(() => setRecordUrl(null))
  }, [user])

  // 壊れて開けない部屋・保存の失敗・gembase との読み戻しの停止を、管理者の画面の上に知らせる(1 分ごとに /api/health/detail を読む)
  const [healthNotes, setHealthNotes] = useState<string[]>([])
  useEffect(() => {
    if (!user || user.role !== 'admin') return
    let alive = true
    const poll = () => {
      void fetchAdminHealth().then((h) => {
        if (alive) setHealthNotes(adminBannerLines(h))
      })
    }
    poll()
    const t = window.setInterval(poll, 60_000)
    return () => {
      alive = false
      window.clearInterval(t)
    }
  }, [user])

  // ログインの期限が切れるとサーバーが接続を WS_SESSION_ENDED で閉じる。ログイン画面へ送り、入り直したらこの頁(?card= を含む)へ戻す。
  // サーバーを再起動するとセッションが消え、再接続の upgrade は応答も close コードも無く捨てられる(ブラウザには 1006)。
  // つながらないまま WS_SESSION_ENDED 以外で 2 回以上閉じられたら、ログインが生きているかを読み、401 ならログイン画面へ送る(③-A58)
  useEffect(() => {
    if (!editor) return
    let streak = 0
    let checking = false
    const onClose = (ev: CloseEvent | null) => {
      if (ev?.code === WS_SESSION_ENDED) {
        navigate(loginPath())
        return
      }
      streak++
      if (!sessionCheckDue(ev?.code, streak) || checking) return
      checking = true
      me()
        .then((u) => {
          if (!u) navigate(loginPath())
        })
        .catch(() => undefined) // サーバーがまだ起きていない: 次の切れでもう一度見る
        .finally(() => {
          checking = false
        })
    }
    const onStatus = ({ status }: { status: string }) => {
      if (status === 'connected') streak = 0
    }
    editor.provider.on('connection-close', onClose)
    editor.provider.on('status', onStatus)
    return () => {
      editor.provider.off('connection-close', onClose)
      editor.provider.off('status', onStatus)
    }
  }, [editor])

  useEffect(() => {
    if (!user || user.role !== 'admin') return
    listRooms()
      .then((rooms) => setTitle(rooms.find((r) => r.id === roomId)?.name ?? roomId))
      .catch(() => undefined)
  }, [roomId, user])

  const toggleDrawer = () => {
    setDrawerOpen((v) => {
      try {
        localStorage.setItem(DRAWER_KEY, v ? '0' : '1')
      } catch {
        /* ignore */
      }
      return !v
    })
  }

  if (!user) return <p className="muted center">読み込み中…</p>
  // 依頼者(管理者でない人)は部屋を開けない(B2。依頼フォームだけ)。接続を始めて 403 のまま「接続中…」を見せ続けず、行き先を示す
  if (user.role !== 'admin') {
    return (
      <div className="landing">
        <div className="landing__card" data-testid="board-requester">
          <h1>依頼フォームから出してください</h1>
          <p className="muted">依頼はフォームから受け付けます。ボードは検査を受け付ける担当の画面です。</p>
          <button className="btn btn--primary" onClick={() => navigate(`/form/${encodeURIComponent(roomId)}`)} data-testid="board-requester-form">
            依頼フォームを開く
          </button>
        </div>
      </div>
    )
  }

  const demo = new URLSearchParams(window.location.search).get('demo') === '1'
  const readonly = false // ここへ来るのは管理者だけ(閲覧者・依頼者は上で断る。部屋を開けない)

  return (
    <div className="app" data-drawer={drawerOpen} data-sidebar={sidebarOpen} style={{ ['--drawer-h' as string]: `${drawerH}px` }}>
      <header className="app__header">
        <button className="link" onClick={() => navigate('/')}>
          ← ボード一覧
        </button>
        <button className="link sidebar-toggle" onClick={() => setSidebarOpen((v) => !v)} data-testid="toggle-sidebar">
          {sidebarOpen ? '☰ 閉じる' : '☰'}
        </button>
        <span className="app__title">{title}</span>
        {readonly && <span className="badge badge--warn">閲覧のみ</span>}
        {!readonly && (
          <button className="link" onClick={() => navigate(`/form/${encodeURIComponent(roomId)}`)}>
            依頼フォーム
          </button>
        )}
        <span className="app__meta">
          <span className={`dot dot--${status}`} />
          {status === 'online' ? (editor ? <Peers editor={editor} /> : `接続中 · 他 ${peers} 人`) : status === 'connecting' ? '接続中…' : '切断'}
          {' · '}
          {user.name}({roleLabel(user.role)})
          <VersionsMenu roomId={roomId} readonly={readonly} />
          <button className="link" onClick={toggleDrawer} data-testid="toggle-drawer">
            {drawerOpen ? '一覧を閉じる' : '一覧を開く'}
          </button>
        </span>
      </header>
      <aside className="app__sidebar">
        {editor ? <Sidebar editor={editor} roomId={roomId} readonly={readonly || offlineLocked} role={user.role} recordUrl={recordUrl} /> : <p className="muted">読み込み中…</p>}
      </aside>
      <main className="app__board">
        <Board
          roomId={roomId}
          userName={user.name}
          readonly={readonly}
          demo={demo}
          onStatus={setStatus}
          onPeers={setPeers}
          onEditor={setEditor}
        />
        {healthNotes.length > 0 && (
          <div className="sync-banner" role="status" data-testid="sync-banner">
            {healthNotes.map((t) => (
              <div key={t}>{t}</div>
            ))}
          </div>
        )}
        {editor && <DeepLink editor={editor} />}
      </main>
      {drawerOpen && (
        <section className="app__drawer">
          <div className="app__drawer-handle" onPointerDown={startResize} title="ドラッグで高さを変更" data-testid="drawer-handle" />
          {editor ? (
            <RequestSheet editor={editor} roomId={roomId} boardName={title} readonly={readonly || offlineLocked} />
          ) : null}
        </section>
      )}
    </div>
  )
}

/**
 * `?card=<shapeId>` で開かれたとき、そのカードの頁へ切り替えて選び、真ん中へ寄せる(接続が済んでから 1 回だけ)。
 * 無ければ「カードが見つかりません」、ボードから外されたカードなら外されている旨と、選ぶボタンを出す(黙って何もしない、をしない)
 */
function DeepLink({ editor }: { editor: Editor }): JSX.Element | null {
  const snap = useEditorSnapshot(editor)
  const search = window.location.search
  const requested = cardParamRequested(search)
  const cardId = parseCardParam(search)
  const [notice, setNotice] = useState<'none' | 'missing' | 'archived'>('none')
  const handled = useRef(false)
  // 「見つかりません」を出してから、利用者が触った・キーを押した・選択を変えた(③-A149)。そうなら、遅れて届いたカードで奪わない
  const acted = useRef(false)
  const selectionAtNotice = useRef('')
  const timer = useRef<number | null>(null)
  const stopTimer = () => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
  }

  useEffect(() => {
    const shape = cardId ? snap.byId.get(cardId) : undefined
    const card = shape?.type === 'request-card' ? (shape as RequestCardShape) : null
    // status が online になるのは最初の同期(provider.synced)が済んでから。それより前に「見つかりません」は言わない(③-A149)
    const step = deepLinkStep({ requested, online: snap.status === 'online', cardId, card, settled: handled.current, notice, acted: acted.current })
    if (step === 'idle') return
    if (step === 'select' || step === 'archived') {
      handled.current = true
      stopTimer()
      // 先に「見つかりません」を出していたなら、遅れて届いたこのカードを選んで消す
      setNotice(step === 'archived' ? 'archived' : 'none')
      if (step === 'select' && card) editor.zoomTo(card.id)
      return
    }
    // 形が不正なら待たずに「無い」。形が合うのに見つからないときは、同期の続きが届くのを少し待ってから「無い」
    if (step === 'missing') {
      handled.current = true
      setNotice('missing')
      return
    }
    if (timer.current === null) {
      timer.current = window.setTimeout(() => {
        timer.current = null
        if (handled.current) return
        handled.current = true
        setNotice('missing')
      }, 1500)
    }
  }, [requested, cardId, snap.status, snap.byId, editor, notice])
  // 「見つかりません」の間に、利用者が触る・キーを押す・選択を変えたら、あとで届いたカードで選択や表示位置を奪わない
  const selectionKey = snap.selection.join(',')
  useEffect(() => {
    if (notice !== 'missing') {
      acted.current = false
      return
    }
    selectionAtNotice.current = selectionKey
    const mark = () => {
      acted.current = true
    }
    window.addEventListener('pointerdown', mark, true)
    window.addEventListener('keydown', mark, true)
    window.addEventListener('wheel', mark, true)
    return () => {
      window.removeEventListener('pointerdown', mark, true)
      window.removeEventListener('keydown', mark, true)
      window.removeEventListener('wheel', mark, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notice])
  useEffect(() => {
    if (notice === 'missing' && selectionKey !== selectionAtNotice.current) acted.current = true
  }, [notice, selectionKey])
  // 画面を離れるときに待ちを残さない
  useEffect(() => stopTimer, [])

  if (notice === 'none') return null
  return (
    <div className="card-banner" role="status" data-testid="deeplink-banner" data-notice={notice}>
      <span>{notice === 'missing' ? 'カードが見つかりません' : 'このカードはボードから外されています'}</span>
      {notice === 'archived' && cardId && (
        <button
          className="btn"
          data-testid="deeplink-show"
          onClick={() => {
            editor.zoomTo(cardId)
            setNotice('none')
          }}
        >
          表示する
        </button>
      )}
      {notice === 'missing' && (
        <button className="btn" data-testid="deeplink-close" onClick={() => setNotice('none')}>
          閉じる
        </button>
      )}
    </div>
  )
}

/** 接続中の人数。クリックで一覧を出し、相手の画面に追従できる */
function Peers({ editor }: { editor: Editor }): JSX.Element {
  const snap = useEditorSnapshot(editor)
  const [open, setOpen] = useState(false)
  return (
    <span className="peers">
      <button className="link" onClick={() => setOpen((v) => !v)} data-testid="peers-btn">
        接続中 · 他 {snap.collaborators.length} 人
      </button>
      {open && (
        <div className="peers__pop" data-testid="peers-pop">
          {snap.collaborators.length === 0 && <span className="muted">他に接続している人はいません</span>}
          {snap.collaborators.map((c) => (
            <div key={c.clientId} className="peers__row">
              <span className="peers__dot" style={{ background: c.color }} />
              <span>{c.name}</span>
              <span className="muted">{snap.pages.find((p) => p.id === c.page)?.name ?? ''}</span>
              <button
                className="chip"
                data-active={snap.following === c.clientId}
                onClick={() => {
                  editor.follow(snap.following === c.clientId ? null : c.clientId)
                  setOpen(false)
                }}
                data-testid={`follow-${c.name}`}
              >
                {snap.following === c.clientId ? '追従中' : '追従'}
              </button>
            </div>
          ))}
        </div>
      )}
    </span>
  )
}
