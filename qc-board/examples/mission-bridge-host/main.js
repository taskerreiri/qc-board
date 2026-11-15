// Mission Bridge(Electron)側の組み込み例: メインプロセス
// 前提: QC Board がこの PC で動いている(docs/deploy.md)。QC_BOARD_URL にボードの公開 URL(.env の QC_PUBLIC_URL)を渡す。
// ログインの代理(自動ログイン)は無い。利用者がボードの画面で、gembase のアカウントでログインする。
const { app, BaseWindow, WebContentsView } = require('electron')

const QC_BOARD_URL = process.env.QC_BOARD_URL
if (!QC_BOARD_URL) throw new Error('QC_BOARD_URL にボードの公開 URL を渡してください(例: .env の QC_PUBLIC_URL と同じ値)')

/** QC Board をウィンドウ内の一領域に表示する。boardId を渡せばそのボード、無ければボードを選ぶ画面 */
async function openQcBoard(win, { boardId } = {}) {
  const view = new WebContentsView({ webPreferences: { contextIsolation: true } })
  win.contentView.addChildView(view)
  const layout = () => {
    const { width, height } = win.getContentBounds()
    // 例: 左 260px は Mission Bridge 自身のナビ、右側全面に QC Board
    view.setBounds({ x: 260, y: 0, width: width - 260, height })
  }
  layout()
  win.on('resize', layout)
  await view.webContents.loadURL(boardId ? `${QC_BOARD_URL}/b/${encodeURIComponent(boardId)}` : `${QC_BOARD_URL}/`)
  return view
}

app.whenReady().then(async () => {
  const win = new BaseWindow({ width: 1500, height: 950 })
  await openQcBoard(win)
})
app.on('window-all-closed', () => app.quit())
