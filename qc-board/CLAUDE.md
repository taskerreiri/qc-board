# QC Board — Claude Code 向けの引き継ぎメモ

品質管理室が各部門から**紙で受け取っている検査依頼をデジタル化する業務アプリ**。
ブラウザから多人数で同時に書き込めるホワイトボードを土台に、依頼カード・一覧・図面・kintone 連携を載せている。
利用者は製造業の品質管理室(数名〜数十名)。

## 大前提

- **作業ディレクトリはこの `qc-board/`**。リポジトリのルートには別プロジェクト(UI操作レクチャー資料 `docs/ui-guide/` と `ui-kit/`)が同居している。触らないこと。
- 回答は日本語。結論 → 根拠 → 詳細の順で簡潔に。
- URL・ID・認証情報・数値は推測で作らない。不明なら「不明」と述べて確認する。
- コードや手順は実行・検証可能な形で、前提と副作用も併記する。

## コマンド(すべてこのフォルダで)

```bash
npm ci
npm run dev          # server(:3000) + vite(:5173) を同時起動
npm run typecheck    # tsc(client 用と server 用の 2 つ)
npm run build        # dist/client を作る
npm start            # ビルド済みを本番同様に起動

npm run test:unit    # 純粋関数(欠陥の重み・日付境界・図形の既定値・複製)。80 項目
npm run test:slip    # 検査連絡票のサーバー側(採番・アーカイブ・削除ログ)。19 項目

npx playwright-core install chromium   # 初回のみ
npm run test:e2e                       # 2 ブラウザで同期を検証。178 項目
npm run test:slip-ui                   # 検査連絡票(様式-4)の帳票描画と編集フォーム。90 項目
npm run test:security                  # 攻撃側の動きで対策を検証。25 項目
node scripts/smoke-standalone.mjs      # 単一ファイル版の動作確認。20 項目
```

E2E は `CHROMIUM_PATH` / `SCRATCH_DIR` / `SHOT_DIR` を環境変数で渡せる。
**変更を入れたら必ず `npm run typecheck` と、上の検証(合計 412 項目)を通してからコミットする。** CI(`../.github/workflows/qc-board-ci.yml`)でも同じものが走る。
連絡票(様式-4)を触ったときは `npm run test:slip` と `npm run test:slip-ui` が必須。あれは `e2e-sync.mjs` の 178 項目には含まれない。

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
  Sidebar.tsx           選択中の図形で編集フォームを振り分ける唯一の場所
  CardEditor.tsx        依頼カード / SlipEditor.tsx 検査連絡票 / LineEditor.tsx 明細行
  SafetyInfo.tsx / DefectCounter.tsx   様式-4 の安全 7 項目・欠陥 13 種
  formFields.tsx        入力欄の共通生成(素の string 欄だけを通す型ガード付き)
  useCards.ts           useCards / useSlips / useLines と図形の追加
  RequestSheet.tsx / sheetColumns.ts / SheetCell.tsx / sheetRange.ts / Summary.tsx
server/src/
  index.ts              起動・定期保守・ルーターの組み立て
  config.ts             環境変数
  routes/*.ts           auth / rooms / templates / versions / admin / uploads
  ws.ts                 WebSocket(閲覧者は読み取り専用)
  rooms.ts              ルーム(Yjs 文書・採番・履歴・版・アーカイブ)
shared/shapes.ts      図形定義・状態遷移ルール・CSV/kintone 変換(client と server で共有)
shared/inspection.ts  様式-4 の語彙(欠陥の重み・安全項目・判定・締切)。既存経路とは分離
standalone/qc-board.html   バニラ JS の単一ファイル版(デモ用。本体とは別実装)
deploy/               Dockerfile 用 Compose・Caddyfile・CloudFormation
docs/                 concept.md(構想と決定事項)/ deploy.md(社内LAN)/ aws.md(AWS)/
                      security.md(セキュリティ設計・審査提出用)/ functional-coverage.md(機能一覧・自動生成)/
                      inspection-forms.md(紙帳票6様式の仕様。カード項目の根拠)
```

## 設計上、壊してはいけない前提

- **同期は Yjs(CRDT)**。図形は `Y.Map<shapeId, Y.Map<field, value>>`。取り消しは `Y.UndoManager` を自分の変更(origin `LOCAL`)だけに限定している。
- **ルームはサーバーのメモリ上**にある。したがって**サーバーは 1 台構成**。複数台に分散すると同じボードが分かれる。
- **依頼カードは物理削除しない**。Delete は状態を「取消」にするだけ。履歴と一覧に残す(監査のため)。
- **受付番号 `QC-YYYY-NNNN`** はサーバーが採番する。クライアントで振らない。
- **状態遷移にはルールがある**(`shared/shapes.ts` の `STATUS_TRANSITIONS`)。一覧やフォームの選択肢は `canTransition` で絞る。
- **依存はすべて MIT / Apache-2.0**。ライセンス費用・透かし・キーが要るものは入れない(tldraw は v0.6 で撤去済み)。
- 画像はサーバーの `data/uploads/` に保存し、全員が同じ URL を参照する(ログイン必須)。

## 秘密情報(Git に入れない)

`config/users.json`、`config/kintone.json`、`config/notify.json`、`data/`、`backups/`、`deploy/.env` は gitignore 済み。
`QC_EMBED_KEY`(Mission Bridge 埋め込みの共有鍵)も同様。値をコードやドキュメントに書かない。

## 配備

- 社内 LAN: `docs/deploy.md`(Windows サービス化 / systemd、HTTPS、バックアップ)
- AWS: `docs/aws.md`(EC2 1 台 + Docker Compose + Caddy)。`deploy/cloudformation.yml` で一式作成。
  既存システムと同じアカウントに相乗りする前提で、VPC/サブネットは明示指定・資源名はスタック名由来・全資源に `Project` タグ。
- HTTPS の前段を置くときは `QC_BEHIND_HTTPS_PROXY=1`(Cookie に Secure、trust proxy)。死活監視は `GET /api/health`。
- CI が `main` への push ごとに `ghcr.io/reiri0135678/qc-board:latest` を公開している。
- 社内セキュリティ審査に出すものは `docs/security.md`。記載内容は `npm run test:security` で再実行して裏が取れる。

## まだ決まっていないこと(ユーザーへの確認が必要)

これらは推測で埋めず、必要になったら確認する。

1. ~~**紙の依頼票の実際の項目**~~ → **現物を入手し `docs/inspection-forms.md` に起こした(2026-09-07)**。
   紙は 1 枚ではなく**6 様式のセット**で、**1 依頼票 = 共通ヘッダ + 明細 N 行**の 2 階層。
   **様式-4(外観検査)は実装済み**(`inspection-slip` + `inspection-line`)。決定事項は同ファイル §8 / §8-2、
   残る論点は §9。様式-1〜3・5・6 は未着手で、明細の列が様式ごとに違うため欄を足す必要がある
2. **状態遷移の権限**。誰がどの状態へ変えられるか(例: 完了は品質管理室だけ)。今は役割で制限していない
3. **通知の届け先**。Teams / Slack のどちらか、どの事象で送るか。Webhook URL は未取得
4. **kintone の実環境**。アプリ ID・フィールドコード・API トークン(今はモック)
5. **Mission Bridge への埋め込み**。Electron のバージョン、ログインユーザーの取り出し方、埋め込む画面の位置
6. **AWS の具体値**。VPC / パブリックサブネット / ドメイン名 / 許可 IP
   (品質データのクラウド持ち出しは「フロントエンドの作り込みと管理体制を示せれば通る」との確認済み。→ `docs/security.md`)

## 経緯を早く掴むには

`docs/concept.md`(構想・決定事項・却下した案)→ `README.md`(機能一覧とショートカット)→ `docs/aws.md` の順に読む。
