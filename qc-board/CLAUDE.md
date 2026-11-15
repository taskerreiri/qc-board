# QC Board — Claude Code 向けの引き継ぎメモ

品質管理室が各部門から**紙で受け取っている検査依頼をデジタル化する業務アプリ**。
ブラウザから多人数で同時に書き込めるホワイトボードを土台に、依頼カード・一覧・図面を載せ、受付と依頼の正本である gembase に繋いでいる。
利用者は製造業の品質管理室(数名〜数十名)。検査の窓口になる PC の中で常駐させ、その PC のブラウザで使う(`127.0.0.1`)。

## 大前提

- **作業ディレクトリはこの `qc-board/`**。リポジトリのルートには別プロジェクト(UI操作レクチャー資料 `docs/ui-guide/` と `ui-kit/`)が同居している。触らないこと。
- 回答は日本語。結論 → 根拠 → 詳細の順で簡潔に。
- URL・ID・認証情報・数値は推測で作らない。不明なら「不明」と述べて確認する。
- コードや手順は実行・検証可能な形で、前提と副作用も併記する。
- **新しいローカルポートは決め打ちしない**。`~/.claude/PORTS.md` の proj 帯から `Get-FreePort -Band proj`(`C:/dev/tools/ports.ps1`)で採番し、台帳に書く。常駐は `.env` に `PORT` が無ければ止まる。
- 本番の gembase への書込・トークンの発行・`.env`・タスクの登録は、ユーザーが自分で流す。手順を書くだけにする。

## コマンド(すべてこのフォルダで)

```bash
npm ci
npm run dev          # server + vite(5173)を同時起動。server には PORT・トークンを環境変数で渡す(dev は .env を読まない)
npm run typecheck    # tsc(client 用と server 用の 2 つ)
npm run test:unit    # 単体・結合の試験(server/test/*.test.ts)。認証・Host/Origin・gembase との同期・ルート・起動・Windows 常駐の道具
npm run build        # dist/client を作る
npm start            # .env を読み込んで、ビルド済みを本番同様に起動(node --env-file-if-exists=.env)
npm run test:security                  # 攻撃側の動きで守りを検証。30 項目

npx playwright-core install chromium   # 初回のみ
npm run build && npm run test:e2e      # 作り物の gembase・Cognito で 2 ブラウザの同期を検証。231 項目
node scripts/smoke-standalone.mjs      # 単一ファイル版の動作確認。20 項目
```

E2E は `CHROMIUM_PATH` / `SCRATCH_DIR` / `SHOT_DIR` を環境変数で渡せる。試験・検証のスクリプトは `.env` を読まず、環境変数を自分で渡す(手元の `.env` が混ざらない)。
**変更を入れたら必ず `npm run typecheck`・`npm run test:unit`・`npm run test:security`・`npm run build && npm run test:e2e` を通してからコミットする。** CI(`../.github/workflows/qc-board-ci.yml`)でも同じものが走る。

## 構成と、どこを直せばよいか

```
client/src/canvas/    キャンバス層(ここに閉じ込める)
  editor.ts             BoardEditor: Yjs 文書・スナップショット・選択・ツール・在席
  types.ts              エディタの公開型
  geometry.ts           矢印の吸着・外接矩形・スナップ(純粋関数)
  clone.ts / ids.ts     図形の複製と id 採番
  tools.ts              ツール定義・ドラッグ中の仮図形・雛形化
  tableOps.ts / imageCrop.ts / laser.ts   表・トリミング・レーザー(純粋関数と小クラス)
  Board.tsx             Konva ステージ。ポインタ操作を図形操作に変換
  useKeyboardShortcuts.ts / useImageImport.ts / usePinchZoom.ts
  shapes/ShapeView.tsx  図形ごとの描画
client/src/panel/     サイドバーと一覧
  Sidebar.tsx / CardEditor.tsx
  RequestSheet.tsx / sheetColumns.ts / SheetCell.tsx / sheetRange.ts / Summary.tsx
client/src/cardView.ts 同期の状態の見せ方・gembase の画面への URL・受付の操作の出し分け
server/src/
  index.ts              起動・定期保守・ルーターの組み立て
  config.ts             環境変数(PORT・QC_HOST・QC_PUBLIC_URL ほか)
  origin.ts             Host・Origin の検査と、もう一方の loopback 名への転送
  auth.ts               Cognito でのログイン・セッション・トークンの取り直し
  routes/*.ts           auth / rooms(依頼フォーム・カードの状態・設定)/ intake-state(確定・差戻し・取消)/ templates / versions / admin / uploads
  gembase/*.ts          gembase との連携。client(API)・config・mapping(カードと受付の写し。ここだけが知る)・create・push・pull・sync
  ws.ts                 WebSocket(読み取り専用の接続は書込を捨てる)
  rooms.ts              ルーム(Yjs 文書・履歴・版・アーカイブ)
scripts/windows/      端末常駐(run.ps1・install-task.ps1・uninstall-task.ps1。タスク名 QcBoard)
shared/shapes.ts      図形定義・CSV 変換(client と server で共有)
shared/vocab.ts       状態・検査方法などの語彙の定数
shared/links.ts       リンクにしてよい URL の判定(机の URL は contract の形だけ)
standalone/qc-board.html   バニラ JS の単一ファイル版(gembase に繋がらないデモ。本体とは別実装)
deploy/               Docker・Caddy・CloudFormation(クラウドに置く場合の参考。現在の運用ではない)
docs/                 concept.md(構想と決定事項。過去の経緯)/ deploy.md(この PC に常駐)/ aws.md(クラウドの参考)/
                      security.md(セキュリティ設計・審査提出用)/ functional-coverage.md(機能一覧・自動生成)
config/README.md      gembase への接続の設定(Cognito の前提・.env の欄)
```

## 設計上、壊してはいけない前提

- **同期は Yjs(CRDT)**。図形は `Y.Map<shapeId, Y.Map<field, value>>`。取り消しは `Y.UndoManager` を自分の変更(origin `LOCAL`)だけに限定している。
- **ルームはサーバーのメモリ上**にある。したがって**サーバーは 1 台構成**。複数台に分散すると同じボードが分かれる。
- **正本は gembase**。ボードは受付の作成・欄の変更・確定/差戻し/取消と読み戻しだけを行う。gembase への書込は `/k/v1/record.json`(POST・PUT)だけで、アクション(`record/status.json`)は使わない。gembase 本体は変えない。
- **依頼カードは物理削除しない**。Delete はアーカイブにするだけ。履歴と一覧に残す(監査のため)。
- **受付番号は gembase が付ける**(`receipt_no`)。クライアントでも、ボードのサーバーでも振らない。
- **守る欄**(`no`・`gembaseId`・`gembaseRevision`・`status`・`intakeState`・`syncState`・`syncError`)は、クライアントが書いてもサーバーが戻す。書けるのはサーバー起点だけ。
- **カードの状態は表示用の 7 つ**(`shared/vocab.ts` の `DISPLAY_STATES`)。gembase の受付と依頼の状態から `displayState`(`server/src/gembase/mapping.ts`)で丸めた結果で、ボードでは動かせない。遷移の検査は gembase の仕事。
- **gembase を呼ぶトークン**: 利用者の操作はその人のアクセストークン。**欄の変更の再送はボード用トークンでしない**(トークンは lock を通り抜けるため)。トークンとパスワードは `.env` とメモリだけ。画面・ログ・履歴・リポジトリに出さない。
- **書込と WebSocket の upgrade は `Origin` が公開 URL(`QC_PUBLIC_URL`)と同じときだけ**。`Host` は `127.0.0.1:<PORT>` か `localhost:<PORT>` だけ。待ち受けは既定 `127.0.0.1`。
- **図面・写真は端末の外へ出さない**。gembase の `attachments` には入れない。
- **部署名・人名・業者名・実物の部材名を書かない**。試験の値は作り物(`Z9-M0001`・`試験工事`・`ボード1`)にする。
- **依存はすべて MIT / Apache-2.0**。ライセンス費用・透かし・キーが要るものは入れない(tldraw は v0.6 で撤去済み)。
- 画像はサーバーの `data/uploads/` に保存し、全員が同じ URL を参照する(ログイン必須)。

## 秘密情報(Git に入れない)

`.env`(2 つのトークンと `PORT` など)、`config/gembase.json`、`data/`、`backups/`、`deploy/.env` は gitignore 済み。値をコードやドキュメントに書かない。
`QC_COGNITO_ENDPOINT`・`QC_COGNITO_JWKS_URI` は試験専用で、本番の `.env` に書かない。

## 配備

- この PC に常駐: `docs/deploy.md`(タスクスケジューラ `QcBoard`・`scripts/windows/`。NSSM・systemd は代案)。
- gembase への接続・Cognito の前提(`USER_PASSWORD_AUTH`・トークンの有効期間・グループ)・同じホスト名でボードを 2 つ動かさないこと: `config/README.md`。
- 前段(HTTPS・逆プロキシ)を置くときは `QC_BEHIND_HTTPS_PROXY=1`(Cookie に Secure、trust proxy)。死活監視は `GET /api/health`。
- クラウドに置く場合の参考: `docs/aws.md`(EC2 1 台 + Docker Compose + Caddy)。現在の運用ではない。CI は `main` への push ごとに Docker イメージを `ghcr.io/reiri0135678/qc-board:latest` に公開している(この参考構成のため)。
- 社内セキュリティ審査に出すものは `docs/security.md`。記載内容は `npm run test:security` などで再実行して裏が取れる。

## 経緯を早く掴むには

`docs/concept.md`(構想・決定事項・却下した案。2026-11 以前の経緯で、現在の仕様は `README.md` と `docs/security.md`)→ `README.md`(機能一覧とショートカット)→ `docs/deploy.md` の順に読む。
