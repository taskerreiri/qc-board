# QC Board

> このリポジトリには UI操作レクチャー資料(`docs/ui-guide/`)と `ui-kit/` も同居している。
> QC Board のファイルはすべてこの `qc-board/` 配下にあり、コマンドはこのフォルダで実行する。

品質管理室が各部門から紙で受け取っている検査依頼をデジタル化するための業務アプリ。
**ブラウザから多人数で同時に書き込めるホワイトボード**を土台に、依頼カード・スプレッドシート式の一覧・図面の紐付けを載せている。
受付と依頼の**正本は gembase**。ボードは、gembase と同じアカウントでログインして、受付を作る・欄を直す・確定/差戻し/取消をする入口で、gembase の状態をカードへ読み戻す。

## この PC で動かす(常駐)

検査の窓口になる PC の中で動かし、その PC のブラウザで `http://127.0.0.1:<PORT>/` を開いて使う。待ち受けは既定で `127.0.0.1` だけ(`QC_HOST`)。
タスクスケジューラ(`QcBoard`)で常駐させる手順は `docs/deploy.md`、スクリプトは `scripts/windows/`(`run.ps1`・`install-task.ps1`・`uninstall-task.ps1`)。
gembase への接続の設定は `config/README.md`。`PORT` は決め打ちせず、`~/.claude/PORTS.md` の proj 帯から採番して `.env` に書く。死活監視は `GET /api/health`。
`docs/aws.md` と `deploy/`(Docker・Caddy・CloudFormation)は、クラウドに置く場合の参考で、現在の運用ではない。

## 単一ファイル版(standalone/qc-board.html)

ボードの機能をバニラ JS の HTML 1 ファイルで再現した、**gembase に繋がらない**デモ。ダブルクリックで開くだけで動く(サーバー不要、外部ライブラリなし)。
保存は localStorage、同時編集は同じブラウザの別タブ間だけ(BroadcastChannel)、認証・通知・バックアップは無し(受付番号は仮番号)。
本体との差分はファイル先頭のコメントと入口画面の「この版の制約」にまとめてある。動作確認は `node scripts/smoke-standalone.mjs`。

## 構成

```
client/   ブラウザ側 (Vite + React 19 + TypeScript)。キャンバスは自作(Konva で描画、Yjs で同期)。client/src/canvas/ に閉じ込める
server/   同期サーバー (Node.js + express + ws + Yjs)。ボードごとに 1 ルーム、Yjs のバイナリ更新をファイル保存。gembase・Cognito との通信もここ
shared/   両者で共有する図形定義(ペン・文字・付箋・矢印・図形・画像・検査依頼カード)・語彙・リンクの判定
scripts/  E2E・セキュリティ検証(作り物の gembase・Cognito で 2 ブラウザの同期を検証)と、Windows 常駐の道具(scripts/windows/)
```

主なファイル(どこを直せばよいか):

```
client/src/canvas/
  editor.ts             BoardEditor: Yjs 文書・スナップショット・選択・ツール・表・トリミング・レーザー・在席
  types.ts              エディタの公開型(Snapshot, Collaborator, Style, ToolId など)
  geometry.ts           矢印の吸着、外接矩形、スナップの計算(純粋関数)
  clone.ts / ids.ts     図形の複製(貼り付け・雛形の挿入で共用)と id 採番
  tableOps.ts / imageCrop.ts / laser.ts   表の編集、画像の切り抜き、レーザー配信(editor から呼ぶ純粋関数・小クラス)
  tools.ts              ツール定義、ドラッグ中の仮図形、ペン軌跡、雛形化
  Board.tsx             Konva ステージ。ポインタ操作を図形の作成・選択・移動に変換
  useKeyboardShortcuts.ts / useImageImport.ts / usePinchZoom.ts   キーボード、画像の取り込み、ピンチズーム
  exportPng.ts          PNG 書き出し
  shapes/ShapeView.tsx  図形ごとの描画
  その他 *.tsx          ツールバー、スタイルパネル、ページバー、コメント、検索、ミニマップ、版、雛形、トリミング、レーザー
client/src/panel/
  Sidebar.tsx / CardEditor.tsx        サイドバー(ギャラリー・紐付け)とカード編集フォーム(履歴つき)
  RequestSheet.tsx / sheetColumns.ts / SheetCell.tsx / sheetRange.ts / Summary.tsx   一覧、列定義、セル、範囲コピー/貼り付け、集計ビュー
server/src/
  index.ts              起動・定期保守・ルーターの組み立て
  config.ts             環境変数の読み取り(PORT・QC_HOST・QC_PUBLIC_URL ほか)
  origin.ts             Host・Origin の検査と、もう一方の loopback 名への転送
  routes/*.ts           auth / rooms(依頼フォーム・カードの状態・設定)/ intake-state(確定・差戻し・取消)/ templates / versions / admin / uploads
  gembase/*.ts          gembase との連携(client・config・mapping・create・push・pull・sync)。カードと受付の写しは mapping.ts だけが知る
  ws.ts                 WebSocket 接続(Host・Origin を確かめて管理者だけを通す。セッションが終わった・管理者でなくなった接続は閉じる)
  rooms.ts              ルーム(Yjs 文書、履歴、版、アーカイブ)
  auth.ts               Cognito でのログイン・セッション・トークンの取り直し
  maintenance.ts / security.ts / ratelimit.ts
```

- 同時編集: Yjs(CRDT)+ y-websocket 互換の自前サーバー。競合解決は Yjs、取り消しは自分の変更のみ対象
- キャンバス: 自作。選択・移動・拡縮・回転、ペン(perfect-freehand)、蛍光、消しゴム、文字、付箋、矢印、四角、楕円、画像、依頼カード、
  範囲選択、複製、ズーム・パン、他の人のカーソルと選択範囲の表示。移動時のスナップ(端・中心、Alt で無効)、矢印の端点を図形に吸着(図形を動かすと追従)、
  描いている途中の線を相手にもリアルタイム表示。文字装飾(太字・斜体・下線・揃え・サイズ)、グループ化(Ctrl+G / Ctrl+Shift+G)、
  ロック(Ctrl+L。移動・変形・削除を禁止)、複数ページ(左下のページバー。相手の人数表示、名前変更、空ページの削除)、
  コメント(💬 ツールで図形や場所に付ける。返信・解決・削除。解決済みは右下 💬 で表示切替)。
  コピー/切り取り/貼り付け(ページ・ボードをまたいで可、文字を貼ると文字図形に)、矢印キーで微調整(Shift で 10px)、
  整列・等間隔配置、重なり順(最前面/前へ/後ろへ/最背面)、右クリックメニュー、図形の種類(四角・角丸・三角・ひし形・六角)、
  線種(実線・破線・点線)、矢頭(なし/終点/両端)と直線ツール、図形内ラベル(ダブルクリック)、ページや選択範囲の PNG 保存、
  ボード内検索(Ctrl+F)、相手の画面への追従(接続中の人数をクリック)。
  区画(F キー。名前付きの領域で、動かすと中の図形も一緒に動く。常に背面)、ミニマップ(右下。クリックで移動)、
  版の履歴(ヘッダーの「版」。名前を付けて保存し復元。復元前の状態も自動保存)、雛形(ツールバー下の「雛形」。検査工程フロー・5W1H・なぜなぜ分析・4M 変化点・PDCA・特性要因図・不良対策シート)、
  表(B キー。セルをダブルクリックで編集、Tab で次のセル、行・列の追加/削除、1 行目を見出しに)、レーザーポインター(P キー。なぞった軌跡が、同じボードを開いている全員に光って消える)、
  自作の雛形(図形を選んで右クリック「選択範囲を雛形として保存」。管理者全員の雛形メニューに出る。登録・一覧・削除は管理者だけで、どの管理者も削除できる)、画像のトリミング(画像を選んで「トリミング」→ 範囲を決めて適用。「解除」で元に戻る)。
  **使用ライブラリはすべて MIT(Konva / react-konva / Yjs / perfect-freehand)で、ライセンス費用・透かし・キーは無い**
- 認証: gembase と同じ Cognito のアカウントでログインする(`USER_PASSWORD_AUTH`)。グループで役割が決まる: `inspection-admin`・`gembase-admin` → 管理者、`requester` → 依頼者。どちらでもない人は入れない。
  パスワードはこのサーバーに保存しない。セッションはサーバーのメモリ(12 時間)で、再起動するとログインし直し。グループの変更・無効化は、アクセストークンの取り直し(残り 5 分未満。操作のときと 5 分ごとの巡回)で反映する。Cognito に繋がらない間は反映されない(`docs/security.md` §2)
- 役割ごとにできること: **ボード(部屋)を開けるのは管理者だけ**。依頼者(requester)が使うのは依頼フォームだけで、読めるのは自分が出したカードと自分が上げた添付だけ。コードに残る `viewer`(閲覧者)の役は、どのグループにも付けない(読み取り専用の利用者は作られない)
- ログインの失敗の制限: 10 分で、利用者名ごとに 8 回、全部の名前の合計で 100 回(前段があるときは IP ごとに 30 回も)失敗すると 10 分止める。成功で忘れるのは、その利用者の回数だけ。Cognito に聞いている最中の試行も上限に足す(同時に送っても超えない)
- 画像: `PUT /api/uploads/:id` でサーバーに保存し、カードやボードは同じ URL を参照する(ログイン必須)。管理者はどれも読め、依頼者は自分が上げた物だけ読み書きできる。図面・写真は端末の外へ出さない(gembase には送らない)
- 受付番号: gembase が付ける(`receipt_no`)。送信前・送信待ちのカードは空で、付いたらカードに入る
- 依頼フォーム: `/form/<ボードID>` で依頼者がボードを開かずに依頼を出せる(工事名・品番・検査方法・溶接線・ロット・数量・部門・件名・希望納期・優先度・備考・図面添付)。
  送信するとボードにカードと図面が置かれ、gembase に受付ができて受付番号が表示される(10 秒待っても付かなければ「送信待ち」で、付いたらカードに入る)。スマホ・タブレット対応
- 状態(表示用・ボードでは動かせない): 受付 / 準備中 / 実施中 / 完了 / 保留 / 差戻し / 取消。gembase の受付と依頼の状態から丸めた結果。優先度: 通常 / 至急(カードに赤帯)
- 受付の操作(管理者): カードの編集画面から 確定 / 差戻し / 取消(差戻し・取消は理由が要る)。gembase が断れば理由を出し、カードは変えない
- ボードで作ったカード: キャンバス・一覧の「+ 依頼」・複製・貼り付け・雛形・取り消しで現れたカードは、`下書き` のまま gembase へ送らない。内容を確かめてカードの編集画面の「gembase へ送る」(管理者)を押すと、押した人のトークンで受付を作る。依頼フォームのカードは押さなくても送る
- 受付の作成を断られたカード: 送った人の権限では gembase が受付を作れなかった(401・403)カードは、「確認が必要」で止まる(ボード用トークンでは送らず、自動で送り直さない)。管理者がアカウントと権限を確かめて「gembase へ送る」を押すと、押した人の権限で送り直す。依頼者の画面には「確認が必要です。担当にお問い合わせください」と出る
- 仕分け済みの受付: 朝の画面で仕分けた受付(`sorted_at` あり)のカードは、工事名・品番・検査方法などの gembase と写し合う欄を読むだけにする(朝の画面で直す)。件名・担当・机の URL はボードで直せる
- 同期: カードの欄の変更は、2 秒まとめて、**直した人のトークン**で gembase の受付へ送る。送れなかった物は「送信待ち」「更新待ち」として残り、戻れば自動で送る。`gembase が変更を断りました`・`ほかで変わったので読み直しました` などの理由はカードに出る
- 削除: 画面は依頼カードを物理削除せず、アーカイブにする(Delete キーも同じ)。記録として残る。サーバーが削除を戻すのは受付に紐付いたカードだけで、受付がまだ無いカードは、改造した画面などから直に消せる(変更履歴には残る)。版の復元は、その版に無いカードをボードから外す(復元前の状態は版として自動で残る)
- アーカイブ: 完了・取消のカードを一覧の「アーカイブ」でボードから外す。一覧(チェックで表示)には残る
- 変更履歴: 誰がいつ何を変えたかをサーバーが `data/rooms/<id>.log.jsonl` に追記(5MB で 5 世代ローテーション)。カード編集画面の「変更履歴」と `GET /api/rooms/:id/history` で参照(管理者だけ)
- 状態の丸め: gembase の受付と依頼の状態から 7 つの表示に丸める。規則は `server/src/gembase/mapping.ts` の `displayState` 1 箇所
- バックアップ: `QC_BACKUP_DIR`(この PC のローカルのフォルダ)を設定すると起動 5 秒後と `QC_BACKUP_INTERVAL_HOURS`(既定 24)ごとに `data/` をコピー(`QC_BACKUP_KEEP` 世代保持、既定 14、1 以上の整数)。`<日時>` は日本時間で `+0900` を付ける(例 `2026-11-24T05-30-00+0900`)。コピーは `<日時>.partial` へ行い、全部できたときだけ `<日時>` に改名する(途中で失敗した半端な世代は残らず、世代数にも数えない)。サーバーから取るときは、部屋(`rooms/`)だけ、開いている部屋の保存を済ませ、コピーの間は `.yjs` と履歴の書込を止めて取る(`.tmp-` の一時ファイルは入れない)。失敗・成功が 24 時間(間隔が長ければ 間隔 + 1 時間)無いことは、管理者の `/api/health/detail` の `backup`(最後の試行・最後の成功)と管理者の画面の知らせに出て、認証なしの `/api/health` は `degraded` になる。`data/secret` は入れず、`data/client-key` は入れる。手動は `npm run backup`(保存先は 引数 > `QC_BACKUP_DIR` > `backups`)、管理者 API `POST /api/admin/backup`
- 自動アーカイブ: `QC_AUTO_ARCHIVE_DAYS=N` で、完了・取消になってから(読み戻しがそれを見た時刻 `closedAt` から)N 日経ったカードを毎時アーカイブ。既定は 0(しない)。手動は `POST /api/admin/archive {days}`
- PDF 図面: ドロップ・貼り付け・依頼フォーム添付で PDF をページごとに画像化して取り込む(ブラウザ側で変換、最大 10 ページ)
- タブレット: 900px 以下でサイドバーを折りたたみ(☰)、2 本指でピンチズーム
- 依頼一覧: 下部ドロワーのスプレッドシート。セル直接編集(↑↓ Enter で行移動、Esc で解除)、行のチェックで一括変更(優先度・担当・アーカイブ)、
  並べ替え、検索、状態・部門・納期超過・依頼日の期間で絞り込み、納期超過(赤)・2 日以内(黄)・至急(左帯)の強調、
  表示列の選択と列幅のドラッグ変更(保存される)、CSV 出力(Excel で開ける。先頭が `=` `+` `-` `@` のセルは式として実行されないよう `'` を付ける)、
  セル範囲のコピー/貼り付け(Shift+クリック / Shift+矢印で範囲を選び、Ctrl+C でタブ区切り、Ctrl+V で Excel からの複数行貼り付け。1 値を範囲に貼ると全セルに入る。読み取り専用列や移れない状態は飛ばす)
- 集計: 一覧の「集計」タブに対応中件数、納期超過、至急、平均リードタイムのタイルと、部門別・担当別・納期超過の内訳
- 図面の紐付け: 依頼カードから「図面を紐付け」→ ギャラリーかキャンバスの画像をクリック
- カードから gembase・机へ: 受付が付いたカードは「gembase で開く」で受付の画面へ。カードの「机の URL」が机の形(`pdfdesk://open?page_key=…`)なら「机で開く」になる(ほかの形はリンクにしない)
- gembase からボードへ: gembase の受付の `board_url`(`<公開 URL>/b/<ボード>?card=<カード>`)を開くと、そのカードが選ばれた状態でボードが開く
- データ保存先: `data/`(環境変数 `QC_DATA_DIR` で変更可)。ボードは `rooms/<id>.yjs`(控え `<id>.yjs.bak`、版 `<id>.versions/`、変更履歴 `<id>.log.jsonl`)、添付は `uploads/`、自作の雛形は `templates.json`

## 開発

```bash
npm install
cp config/gembase.example.json config/gembase.json   # 値を入れる(config/README.md)。.env に PORT とトークン 2 つを書く
npm run dev          # server と Vite(5173)を同時起動。server には PORT・トークンを環境変数で渡す(dev は .env を読まない)
npm run typecheck
npm run test:unit    # 単体・結合の試験
npm run backup       # data/ を <QC_BACKUP_DIR か backups>/<日時>/ にコピー(QC_BACKUP_KEEP 世代、既定 14)。npm run backup -- <保存先> <世代数> でも
```

`npm start` と常駐(`scripts/windows/run.ps1`)は `.env` を読み込んで起動する(`node --env-file-if-exists=.env`)。試験・検証のスクリプトは `.env` を読まず、必要な環境変数を自分で渡す(手元の `.env` が試験に混ざらない)。

### 環境変数一覧

秘密(トークン)は `.env` に書く(Git 管理外)。gembase の接続先など秘密でない物は `config/gembase.json`。詳細は `config/README.md`。

| 変数 | 既定 | 意味 |
|---|---|---|
| `PORT` | (必須。既定なし) | 待ち受けポート。無ければ、`npm start`・`npm run dev`・常駐(`run.ps1`)のどれも「`.env` に PORT がありません」と出して終了コード 2 で止まる。`~/.claude/PORTS.md` から採番する |
| `QC_HOST` | 127.0.0.1 | 待ち受け先。既定では、この端末の外から繋がらない |
| `QC_PUBLIC_URL` | http://127.0.0.1:<PORT> | この図面ボードの公開 URL。書込の `Origin` 検査と、gembase へ書く `board_url` の元 |
| `QC_GEMBASE_CONFIG` | config/gembase.json | gembase の接続先の設定ファイル |
| `QC_GEMBASE_INTAKE_TOKEN` | | ボード用トークン(`intake` の view / add / edit) |
| `QC_GEMBASE_REQUEST_TOKEN` | | 依頼の状態を読むトークン(`request` の view) |
| `QC_GEMBASE_RETRY_SEC` / `QC_GEMBASE_PULL_SEC` | 30 / 60 | gembase への送り直しの間隔 / 状態を読み戻す間隔(秒) |
| `QC_COGNITO_ENDPOINT` / `QC_COGNITO_JWKS_URI` | | **試験専用**(Cognito を作り物に差し替える)。本番の `.env` に書かない |
| `QC_DATA_DIR` | data | ボード・画像・履歴の保存先 |
| `QC_REQUESTER_UPLOADS_PER_HOUR` / `QC_REQUESTER_UPLOAD_MB_PER_HOUR` / `QC_REQUESTER_REQUESTS_PER_HOUR` | 300 / 500 / 30 | 依頼者(管理者でない人)1 人あたり、1 時間に上げてよい添付の回数・合計 MB と、出してよい依頼フォームの件数。超えると 429(管理者には掛けない)。回数は 1 以上の整数、MB は 0 より大きい数 |
| `QC_UPLOAD_ORPHAN_HOURS` | 168(7 日) | どのボード・版・雛形にも結びつかない添付を消すまでの時間(1 以上)。1 時間ごとに掃除する。ボードの保存ファイルを 1 つでも読めなければ何も消さない |
| `QC_BACKUP_DIR` / `QC_BACKUP_KEEP` / `QC_BACKUP_INTERVAL_HOURS` | 無効 / 14 / 24 | 定期バックアップ。KEEP は 1 以上の整数、INTERVAL・`QC_AUTO_ARCHIVE_DAYS` は 0 以上の数(数として読めなければ起動を止める) |
| `QC_AUTO_ARCHIVE_DAYS` | 0(無効) | 完了・取消カードの自動アーカイブまでの日数 |
| `QC_BEHIND_HTTPS_PROXY` | | HTTPS の前段を置くときだけ `1`(Cookie に Secure。直前の相手が端末内・LAN のアドレスのときだけ `X-Forwarded-*` を読む。ログインの失敗を IP でも数える) |
| `QC_FRAME_ANCESTORS` | 自分自身のみ | 別のサイトの iframe に載せるときだけ、そのオリジン |

## 本番相当で動かす(この PC に常駐)

詳しい導入手順(タスクスケジューラでの常駐、バックアップ、更新)は `docs/deploy.md`。

## セキュリティと機能の裏取り

- **セキュリティ設計**: `docs/security.md`(社内審査への提出を想定。認証・入力検証・通信・データ保護・監査・残課題)
- **機能一覧**: `docs/functional-coverage.md`(E2E の項目から自動生成。`npm run docs:coverage` で更新)

```
npm run test:unit       # 単体・結合の試験(認証・Host/Origin・gembase との同期・ルート・起動・Windows 常駐の道具)
npm run test:security   # 上の設計どおりに守れているかを攻撃側の動きで検証(33 項目)
npm run build && npm run test:e2e   # 2 ブラウザで同時編集・権限・gembase との同期を検証(332 項目)
```

```powershell
npm install
npm run build        # dist/client を生成
npm start            # .env を読み込んで起動。静的配信 + WebSocket を同じポートで
```

`http://127.0.0.1:<PORT>/` を開く(`localhost` で開くと同じ頁へ転送される)。**ログインは gembase のアカウント**で、アカウントの管理は gembase 側。
前提: Node.js 22.9 以上(`--env-file-if-exists` を使う)、`config/gembase.json` と `.env`(`config/README.md`)。副作用: `data/` 配下にボード・画像・セッション署名鍵が書き込まれ、gembase に受付ができる(試すときは試験用の gembase で)。

## CI

GitHub Actions(`.github/workflows/qc-board-ci.yml`)で push / PR ごとに型チェック・ビルド・E2E を実行する。

## E2E テスト(同期の検証)

```bash
npm run build
npx playwright-core install chromium   # 初回のみ(既存の Chrome を使うなら CHROMIUM_PATH=/path/to/chrome)
npm run test:e2e
```

作り物の Cognito と作り物の gembase(どちらもこのスクリプトの中で立てる。本物には触れない)+ バックアップ先を指定してサーバーを起動し、
2 つのブラウザで同じボードを開いて次を確認する(332 項目):
同期(カード・ペン)、gembase の受付の作成と受付番号、取り消し/やり直し、スナップ・矢印の吸着と追従・描画途中のリアルタイム表示、相手の選択範囲・文字装飾・グループ/ロック・複数ページ・コメント、コピー/貼り付け・右クリック・整列・重なり順・微調整・直線/線種/矢頭/図形の種類/ラベル・PNG 保存・検索・追従、区画・ミニマップ・版の保存と復元・雛形、表(セル編集・Tab・行列の増減)・レーザーポインター・自作の雛形(保存・共有・権限)・画像のトリミングと解除、サイドバーと一覧セルの編集、検索・フィルタ、CSV 出力、画像アップロードとギャラリー、
図面の紐付け、カードの欄の変更の gembase への送信(本人のトークン)と読み戻し、受付の確定・差戻し・取消、机の URL のリンク、ボードで作ったカードは押すまで送らないこと、仕分け済みの受付は読むだけになること、Yjs へ直に書いた守る欄はサーバーが戻すこと、ログイン(誤パスワード・権限の無い人)、未ログイン時の 401、
一覧のキーボード移動・範囲コピー/貼り付け・一括変更・納期超過の強調・部門と期間の絞り込み・集計ビュー・表示列と列幅、
依頼フォーム(画像添付・至急・受付番号表示)、依頼者(B2: 部屋の一覧・部屋を開く入口の 403・WebSocket の upgrade 拒否・フォームの一巡・自分のカードと添付だけ読める)、変更履歴(操作者名)、削除(アーカイブ)と再表示、
管理者 API の権限、バックアップ作成、自動アーカイブ、
PDF の画像化、タブレット幅のサイドバーとピンチズーム、永続化と再接続時の復元、サーバーのログと保存データにトークン・パスワードが無いこと、
依頼カードの削除の確認、同期の失敗・待ちの見せ方、切れている間は編集できないこと、ログインが切れた(401)ときの理由とログインへのリンク、390px 幅と指で押せる大きさ。1 項目ずつの一覧は `docs/functional-coverage.md`。
`SHOT_DIR` を指定すると両画面のスクリーンショットを保存する。

## ライセンス

依存ライブラリはすべて MIT ライセンス(React, Konva, react-konva, Yjs, y-websocket, y-protocols, lib0, perfect-freehand, express, ws)。
商用利用に費用・キー・透かし表示は不要。v0.5 まで使っていた tldraw SDK(独自ライセンス)は v0.6 で撤去済み。

## デザイン

配色・書体は `client/src/styles.css` 先頭の CSS 変数(`--qc-*`, `--font-*`)に集約。キャンバス側の色は `shared/shapes.ts`(ペン・付箋の色)と
`client/src/canvas/shapes/ShapeView.tsx`(カードの色)にある。紙色の下地(#faf9f5)、テラコッタのアクセント(#d97757)、明朝系の見出しが基調。

## キーボード操作

| キー | 操作 |
|---|---|
| V / H / D / G / E / T / N / A / L / R / O / F / B / C / M / P | 選択 / 移動 / ペン / 蛍光 / 消す / 文字 / 付箋 / 矢印 / 直線 / 四角 / 楕円 / 区画 / 表 / 依頼 / コメント / レーザー |
| Ctrl+C / X / V / F | コピー / 切り取り / 貼り付け / 検索 |
| Ctrl+] / Ctrl+[ / Ctrl+Shift+] / Ctrl+Shift+[ | 前へ / 後ろへ / 最前面 / 最背面 |
| 矢印キー(+Shift) | 1px(10px)移動 |
| 右クリック | メニュー(コピー・貼り付け・複製・削除・重なり順・グループ・ロック・コメント・PNG 保存・雛形として保存) |
| Ctrl+G / Ctrl+Shift+G / Ctrl+L | グループ化 / 解除 / ロック切替 |
| Space + ドラッグ | 一時的にパン |
| ホイール / Ctrl+ホイール | パン / ズーム |
| Ctrl+Z / Ctrl+Shift+Z | 元に戻す / やり直す(自分の操作のみ) |
| Ctrl+D / Ctrl+A / Delete / Esc | 複製 / 全選択 / 削除 / 選択解除 |
| + / - / 0 | 拡大 / 縮小 / 全体表示 |
| ダブルクリック | 文字・付箋・ラベル・表のセルの編集(表は Tab / Shift+Tab でセル移動) |
| 画像をドロップ / 貼り付け | 図面・写真の取り込み |
