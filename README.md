# リポジトリの中身

このリポジトリには独立した 2 つのものが入っている。

| 場所 | 内容 |
|---|---|
| [`qc-board/`](qc-board/) | **QC Board** — 品質管理室の検査依頼をデジタル化する業務アプリ(多人数同時編集ホワイトボード + 依頼一覧)。詳細は [`qc-board/README.md`](qc-board/README.md) |
| `docs/ui-guide/` と `ui-kit/`(以下) | UI操作レクチャー資料と、そこから切り出した部品ライブラリ |

---

# UI操作レクチャー資料 と ui-kit

フロントエンドUIの「操作の名称」と「実際の動き」を対応づける教材（バニラJS / HTML、依存なし）と、そこから切り出した再利用部品ライブラリ。

| 場所 | 内容 | 使い方 |
|---|---|---|
| [`docs/ui-guide/00-index.html`](docs/ui-guide/00-index.html) | 教材の入口。基礎知識、143項目のカタログと動くデモ（外部連携・3D/AR を含む）、アクセシビリティ、クイズ、練習課題、Electron / kintone リファレンス | ブラウザで開くだけ（サーバ不要） |
| [`docs/ui-guide/dist/ui-guide-standalone.html`](docs/ui-guide/dist/ui-guide-standalone.html) | 上の資料一式を 1 枚にまとめた単一ファイル版（約 1.34 MB、外部参照なし） | 配布・持ち出し用。ダブルクリックで開く |
| [`docs/ui-guide/16-bundler.html`](docs/ui-guide/16-bundler.html) | 単一ファイル版を作るバンドラ | ブラウザだけで生成（Node 不要） |
| [`ui-kit/`](ui-kit/) | 16モジュールの部品ライブラリ（ESM）。`dist/ui-kit.js` は単一ファイル版（`window.UIKit`） | `import` するか `<script src="ui-kit/dist/ui-kit.js">` |
| [`ui-kit/example/index.html`](ui-kit/example/index.html) | 部品を組み合わせた実例アプリ（受注一覧） | ブラウザで開くだけ |
| [`docs/ui-guide/07-implementation-plan.md`](docs/ui-guide/07-implementation-plan.md) | 実アプリへの適用計画 | 読む |
| [`TUTORIAL.md`](TUTORIAL.md) | **最初に読む**。この成果物を仕事で使い始めるまでの8ステップ（90分）。各ステップに「確認できたこと」つき | 読んで手を動かす |
| [`tools/check-ime.mjs`](tools/check-ime.mjs) | **既存コードの IME 誤処理を検査する**（依存なし・読み取りのみ）。kintone カスタマイズや Electron アプリのソースに向けて実行する | `npm run check:ime -- <フォルダ>` |
| [`CHANGELOG.md`](CHANGELOG.md) / [`DEVELOPMENT-LOG.md`](DEVELOPMENT-LOG.md) | 変更履歴（何が入ったか）と開発記録（なぜそうしたか・何が壊れていて どう直したか・どこまで確かめたか） | 読む |

## コマンド
```
npm run build       # ui-kit/*.js → ui-kit/dist/ui-kit.js（依存なし）
npm run build:docs  # 教材の生成物（デモ抽出・検索索引・収録一覧・単一ファイル版）をまとめて作り直す
npm test            # ui-kit のブラウザテスト（Playwright + Chromium が必要）
npm run test:docs   # 教材ページの読み込み・リンク・主要操作の検証（同上）

npm run check:ime -- ../mission-bridge/src   # 別プロジェクトの IME 誤処理を検査（読み取りのみ）
```

## コミット前の秘密情報検査（gitleaks）

コミット前に [gitleaks](https://github.com/gitleaks/gitleaks) でステージした差分に API キー・トークンが混じっていないかを検査する hook を `.githooks/pre-commit` に置いている（設定と誤検出の allowlist は `.gitleaks.toml`）。有効にするのはこのクローンで1回だけ: `git config --local core.hooksPath .githooks`。gitleaks は `scoop install gitleaks` か公式 Releases の Windows バイナリを PATH に置く。無い端末では hook は警告だけ出して通す。止められたときは値を環境変数や git 管理外のファイルへ移し、ダミーなら `.gitleaks.toml` に理由つきで allowlist を足す（値そのものは書かない）。全履歴の点検は `gitleaks git --no-banner --redact .`。
