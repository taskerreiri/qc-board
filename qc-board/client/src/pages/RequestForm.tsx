import type { JSX } from 'react'
import { useEffect, useRef, useState } from 'react'
import { INSP_METHODS, type SyncState } from '@shared/vocab'
import { navigate } from '../App'
import { UploadAbortedError, fetchCardState, listRooms, me, submitRequest, uploadImage, type CardState, type Me, type RequestInput } from '../api'
import { attachProgressLabel, formSignature, isFatalPollError, isSyncStuck, missingAttachmentIds, networkFailureNote, newSubmissionId, pickSubmissionId, clearSubmissionMemo, loadSubmissionMemo, resumeAttachNote, saveSubmissionMemo, pollCardNumber, syncBadge, type AttachProgress } from '../cardView'
import { loadImageSize } from '../canvas/useImage'
import { expandFiles } from '../canvas/pdf'
import { ErrorNote } from '../ErrorNote'

type Attached = { id: string; name: string; w: number; h: number; src: string }
type FormValues = Omit<RequestInput, 'images' | 'submissionId'>

const EMPTY_FORM: FormValues = {
  project: '',
  requester: '',
  dept: '',
  partNo: '',
  inspMethod: '',
  weldNo: '',
  lot: '',
  qty: '',
  title: '',
  dueDate: '',
  priority: '通常',
  note: ''
}

/**
 * 依頼フォーム(/form/:roomId)。依頼者はボードを開かずにここから依頼を出す。
 * スマホ・タブレットでも使えるよう 1 カラムの縦並び。送信するとボードにカードと図面が現れる。
 */
/** sessionStorage は、無効・プライベート窓で触るだけで投げることがある。投げたら無し */
function sessionStore(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

export function RequestForm({ roomId }: { roomId: string }): JSX.Element {
  const [user, setUser] = useState<Me | null | undefined>(undefined)
  const [boardName, setBoardName] = useState('')
  const [form, setForm] = useState<FormValues>(EMPTY_FORM)
  const [images, setImages] = useState<Attached[]>([])
  const [busy, setBusy] = useState(false)
  // 添付の変換・アップロードの最中(③-A66)。この間は送信を止める(上がった分だけが付いて完了画面になるのを防ぐ)
  const [attaching, setAttaching] = useState<AttachProgress | null>(null)
  // 今の添付の実行(中止すると番号が進み、前の実行の続きは何も書かない)と、その通信の中止用
  const attachRun = useRef(0)
  const attachAbort = useRef<AbortController | null>(null)
  const [error, setError] = useState<unknown>('')
  // 提出の印。成功するまで(失敗しても)同じ物で送る: 応答だけ途中で切れて「もう一度」を押しても、サーバーが同じ依頼を返し、二重に受け付けない
  // 再読み込みの前に送っていた印が sessionStorage に残っていれば、それを引き継ぐ(③-A168。同じ中身で送れば同じ印)
  const [initial] = useState(() => loadSubmissionMemo(sessionStore(), roomId))
  const submission = useRef(initial?.id ?? newSubmissionId())
  // 直前の送信が失敗したときの中身。そのあと欄や添付を直して送るなら新しい印にする(同じ印だと、前のカードの返事で済んでしまい、直しが届かない)
  const failedSig = useRef<string | null>(initial?.sig ?? null)
  // 前の送信の覚えが残っていた(再読み込み)。成功するか「続けて依頼」までは、添付つきの送り直しに注意を出す
  const [resumed, setResumed] = useState(initial !== null)
  const [done, setDone] = useState<{ id: string; no: string; syncState: string } | null>(null)
  // 完了画面: 番号がまだ付いていないときの、カードの今の状態と、読み取りの終わり方
  const [live, setLive] = useState<CardState | null>(null)
  const [pollEnd, setPollEnd] = useState<'timeout' | 'error' | null>(null)
  const [pollError, setPollError] = useState<unknown>(null)
  const [pollRun, setPollRun] = useState(0)

  useEffect(() => {
    me()
      .then((u) => {
        if (!u) navigate(`/?next=${encodeURIComponent(`/form/${roomId}`)}`)
        else {
          setUser(u)
          // 依頼者の既定はログイン名(入れ替わっていれば触らない)
          setForm((f) => (f.requester === '' ? { ...f, requester: u.name } : f))
          // ボードの名前は管理者にだけ出す。依頼者は部屋の一覧を読めず(論点 B2)、部屋の id も題に出さない
          if (u.role === 'admin') {
            listRooms()
              .then((rooms) => setBoardName(rooms.find((r) => r.id === roomId)?.name ?? ''))
              .catch(() => undefined)
          }
        }
      })
      .catch(() => navigate('/'))
  }, [roomId])

  const set = <K extends keyof FormValues>(k: K, v: FormValues[K]) => setForm((f) => ({ ...f, [k]: v }))

  // 完了画面で番号が付いていなければ、3 秒ごとに最大 2 分、カードの状態を読む。画面を離れる・番号が付く・やり直すと止める。
  // 同期がエラー・下書きになったら(待っても番号は付かない)そこで止め、その理由(syncError)を見せる
  const waiting = done !== null && done.no === ''
  const doneId = done?.id ?? ''
  const startsStuck = done !== null && isSyncStuck(done)
  useEffect(() => {
    if (!waiting) return
    setLive(null)
    setPollEnd(null)
    setPollError(null)
    const read = () => fetchCardState(roomId, doneId)
    if (startsStuck) {
      // 送った時点でもう進まない状態。待たずに、理由だけ 1 回読む
      let off = false
      read()
        .then((v) => {
          if (!off) setLive(v)
        })
        .catch((e) => {
          if (!off) setPollError(e)
        })
      return () => {
        off = true
      }
    }
    return pollCardNumber({
      read,
      onUpdate: (v) => {
        setLive(v)
        setPollError(null) // 一時的な失敗のあとに読めたら、前の失敗の知らせは消す
      },
      onDone: setLive,
      stuck: isSyncStuck,
      onStuck: setLive,
      onTimeout: () => setPollEnd('timeout'),
      onError: (e) => {
        setPollError(e)
        if (isFatalPollError(e)) setPollEnd('error')
      }
    })
  }, [waiting, doneId, roomId, pollRun, startsStuck])

  const attach = async (files: FileList | null) => {
    if (!files || files.length === 0 || attaching) return
    setError('')
    const run = ++attachRun.current
    const ctl = new AbortController()
    attachAbort.current = ctl
    const current = () => run === attachRun.current
    setAttaching({ phase: 'convert', done: 0, total: 0, failed: 0 })
    try {
      const { files: expanded, skipped, failed, truncated } = await expandFiles(Array.from(files))
      if (!current()) return
      const notes = [
        ...failed.map((f) => `「${f.name}」: ${f.reason}`),
        ...truncated.map((t) => `「${t.name}」は全 ${t.total} ページのうち先頭 ${t.imported} ページだけ添付しました`),
        ...(skipped.length > 0 ? [`画像・PDF 以外は添付できません: ${skipped.map((n) => `「${n}」`).join('、')}`] : [])
      ]
      let done = 0
      const lost: string[] = []
      for (const file of expanded) {
        if (!current()) return
        setAttaching({ phase: 'upload', done, total: expanded.length, failed: lost.length })
        try {
          const up = await uploadImage(file, { signal: ctl.signal })
          if (!current()) return
          let w = 400
          let h = 300
          try {
            const nat = await loadImageSize(up.src)
            w = nat.w
            h = nat.h
          } catch {
            /* サイズ不明なら既定 */
          }
          setImages((list) => [...list, { id: up.id, name: file.name, w, h, src: up.src }])
        } catch (e) {
          if (e instanceof UploadAbortedError || !current()) return
          lost.push(`「${file.name}」: ${e instanceof Error ? e.message : String(e)}`)
        }
        done++
      }
      if (lost.length > 0) notes.push(`${lost.length} 枚を添付できませんでした(付いていません)`, ...lost)
      if (notes.length > 0) setError(notes.join(' / '))
    } finally {
      if (current()) setAttaching(null)
    }
  }

  // 「中止」: 待つのをやめて送信できるようにする。上げ終えた分だけが付いたままで、止まった 1 枚は付かない
  const cancelAttach = () => {
    attachRun.current++
    attachAbort.current?.abort()
    setAttaching(null)
    setError('添付を中止しました(上げ終えた図面だけが付いています)')
  }

  const submit = async () => {
    if (attaching) return
    setBusy(true)
    setError('')
    const sig = formSignature(form, images)
    submission.current = pickSubmissionId(submission.current, failedSig.current, sig)
    saveSubmissionMemo(sessionStore(), roomId, { id: submission.current, sig })
    try {
      const r = await submitRequest(roomId, { ...form, images: images.map(({ id, name, w, h }) => ({ id, name, w, h })), submissionId: submission.current })
      failedSig.current = null
      clearSubmissionMemo(sessionStore(), roomId)
      setResumed(false)
      setDone({ id: r.id, no: r.no, syncState: r.syncState })
    } catch (e) {
      failedSig.current = sig
      // 添付のファイルが失われていたら(掃除された・消えた)、その添付だけを外して、入力はそのまま残す
      const lost = missingAttachmentIds(e)
      if (lost.length > 0) setImages((list) => list.filter((im) => !lost.includes(im.id)))
      setError(networkFailureNote(e) ?? e)
    } finally {
      setBusy(false)
    }
  }

  // 続けて依頼する: 工事名・依頼者・依頼部門はそのまま、品物ごとに変わる欄だけ空にする
  const reset = () => {
    setForm({ ...EMPTY_FORM, project: form.project, requester: form.requester, dept: form.dept })
    setImages([])
    setDone(null)
    submission.current = newSubmissionId()
    failedSig.current = null
    clearSubmissionMemo(sessionStore(), roomId)
    setResumed(false)
  }

  if (!user) return <p className="muted center">読み込み中…</p>

  if (done) {
    const shownNo = done.no || live?.no || ''
    const state = live ?? { syncState: done.syncState, syncError: '' }
    const badge = shownNo === '' ? syncBadge({ syncState: state.syncState as SyncState, syncError: state.syncError }) : null
    // 番号が付かないまま進まない(エラー・下書き)。待たせず、理由を見せて、ボードのカードを直すよう伝える
    const stuck = shownNo === '' && isSyncStuck(state)
    return (
      <div className="landing">
        <div className="landing__card form-done" data-testid="form-done">
          <h1>受け付けました</h1>
          {shownNo !== '' ? (
            <>
              <p className="form-done__no" data-testid="form-no">
                {shownNo}
              </p>
              <p className="muted">受付番号です。問い合わせの際はこの番号をお伝えください。</p>
            </>
          ) : (
            <div className="form-done__wait" data-testid="form-wait">
              {stuck ? (
                <>
                  <p className="form-done__wait-msg">受付番号はまだ付いていません</p>
                  <p className="error form-done__reason" data-testid="form-stuck">
                    {state.syncError.trim() || badge?.text || ''}
                  </p>
                  <p className="muted">ボードでこの依頼のカードを開いて、内容を直してください。</p>
                </>
              ) : (
                <>
                  <p className="form-done__wait-msg">受付番号は gembase から付きしだい表示します</p>
                  {pollEnd === null && <p className="muted">番号を確認しています…(最長 2 分)</p>}
                  {badge && (
                    <p className="form-done__state" data-tone={badge.tone} data-testid="form-state">
                      {badge.text}
                    </p>
                  )}
                </>
              )}
              {pollEnd === 'timeout' && (
                <div className="stack">
                  <p className="error" data-testid="form-timeout">
                    まだ番号が付いていません。しばらくしてから、ボードでカードを確認してください。
                  </p>
                  <button className="btn" onClick={() => setPollRun((n) => n + 1)} data-testid="form-recheck">
                    もう一度確認する
                  </button>
                </div>
              )}
              <ErrorNote error={pollError} testId="form-poll-error" />
            </div>
          )}
          <div className="stack">
            <button className="btn btn--primary btn--lg" onClick={reset} data-testid="form-again">
              続けて依頼する
            </button>
            <button className="btn btn--lg" onClick={() => navigate(`/b/${encodeURIComponent(roomId)}`)}>
              ボードを開く
            </button>
            <button className="link" onClick={() => navigate('/')}>
              ← ボード一覧
            </button>
          </div>
        </div>
      </div>
    )
  }

  const isUt = form.inspMethod === 'UT'
  return (
    <div className="landing landing--top">
      <form
        className="landing__card form"
        data-testid="request-form"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className="who">
          <span>
            <b>検査依頼</b>{boardName ? ` → ${boardName}` : ''}
          </span>
          <span className="muted">{user.name}</span>
        </div>
        <ErrorNote error={error} testId="form-error" />

        <label className="field">
          <span>
            工事名<b className="req"> *</b>
          </span>
          <input value={form.project} onChange={(e) => set('project', e.target.value)} placeholder="例: 試験工事" data-field="project" required autoFocus />
        </label>
        <div className="form__row">
          <label className="field">
            <span>
              依頼者<b className="req"> *</b>
            </span>
            <input value={form.requester} onChange={(e) => set('requester', e.target.value)} data-field="requester" required />
          </label>
          <label className="field">
            <span>依頼部門</span>
            <input value={form.dept} onChange={(e) => set('dept', e.target.value)} data-field="dept" />
          </label>
        </div>
        <label className="field">
          <span>
            品番<b className="req"> *</b>
          </span>
          <input value={form.partNo} onChange={(e) => set('partNo', e.target.value)} placeholder="例: A-1234" data-field="partNo" required />
        </label>
        <div className="form__row">
          <label className="field">
            <span>
              検査方法<b className="req"> *</b>
            </span>
            <select value={form.inspMethod} onChange={(e) => set('inspMethod', e.target.value)} data-field="inspMethod" required>
              <option value="">選択してください</option>
              {INSP_METHODS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>
              溶接線{isUt && <b className="req"> *</b>}
            </span>
            <input
              value={form.weldNo}
              onChange={(e) => set('weldNo', e.target.value)}
              placeholder={isUt ? '例: W-01(UT は必須)' : '例: W-01'}
              data-field="weldNo"
              required={isUt}
            />
          </label>
        </div>
        <div className="form__row">
          <label className="field">
            <span>ロット</span>
            <input value={form.lot} onChange={(e) => set('lot', e.target.value)} data-field="lot" />
          </label>
          <label className="field">
            <span>数量</span>
            <input value={form.qty} onChange={(e) => set('qty', e.target.value)} inputMode="decimal" placeholder="例: 3" data-field="qty" />
          </label>
        </div>
        <label className="field">
          <span>件名</span>
          <input value={form.title} onChange={(e) => set('title', e.target.value)} placeholder="例: 外径寸法の確認" data-field="title" />
        </label>
        <div className="form__row">
          <label className="field">
            <span>
              希望納期<b className="req"> *</b>
            </span>
            <input type="date" value={form.dueDate} onChange={(e) => set('dueDate', e.target.value)} data-field="dueDate" required />
          </label>
          <label className="field">
            <span>優先度</span>
            <select value={form.priority} onChange={(e) => set('priority', e.target.value as '通常' | '至急')} data-field="priority">
              <option>通常</option>
              <option>至急</option>
            </select>
          </label>
        </div>
        <label className="field">
          <span>検査項目・備考</span>
          <textarea rows={4} value={form.note} onChange={(e) => set('note', e.target.value)} placeholder="測ってほしい箇所、判定基準、気になる点など" data-field="note" />
        </label>
        <label className="field">
          <span>図面・写真(PNG・JPEG・GIF・WebP の画像か PDF、複数可)</span>
          <input type="file" accept="image/*,application/pdf" multiple disabled={attaching !== null} onChange={(e) => void attach(e.target.files)} data-testid="form-files" />
        </label>
        {images.length > 0 && (
          <ul className="gallery" data-testid="form-gallery">
            {images.map((im) => (
              <li key={im.id} className="gallery__item">
                <img src={im.src} alt="" />
                <div className="gallery__meta">
                  <span className="gallery__name">{im.name}</span>
                  <button type="button" className="link" onClick={() => setImages((l) => l.filter((x) => x.id !== im.id))}>
                    ✕
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {attaching !== null && (
          <button type="button" className="btn" onClick={cancelAttach} data-testid="form-attach-cancel">
            中止(待たずに送る)
          </button>
        )}
        {resumeAttachNote(resumed, images.length) !== '' && (
          <p className="sheet__msg sheet__msg--warn" role="status" data-testid="form-resume-note">
            {resumeAttachNote(resumed, images.length)}
          </p>
        )}
        <button className="btn btn--primary btn--lg" type="submit" disabled={busy || attaching !== null} data-testid="form-submit">
          {busy ? '送信中…' : (attachProgressLabel(attaching) ?? '依頼を送る')}
        </button>
        <button type="button" className="link" onClick={() => navigate('/')}>
          ← ボード一覧
        </button>
      </form>
    </div>
  )
}
