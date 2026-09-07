# QC Board セキュリティ設計書

対象バージョン: **0.16.0** / 作成日: 2026-09-07

社内セキュリティ審査(クラウド利用申請)への提出を想定した、実装の棚卸しと根拠。
**この文書に書かれた内容は、すべて実装ファイルの行を示すか、`npm run test:security` で再実行できる。**
「そう設計したつもり」ではなく「そう動くことを確認した」ものだけを載せている。

---

## 0. 3 行でいうと

- 認証・認可・入力検証は**すべてサーバー側**で行う。クライアントを改変されても権限は越えられない。
- アップロードは**中身のバイト列**でしか判定しない。ファイル名も Content-Type も信用しない。
- 上記が実際に効くことを検証する自動テストが CI に組み込まれており、**壊れたら CI が落ちる**。

---

## 1. システム構成

```
[利用者のブラウザ]
      │ HTTPS(Let's Encrypt 自動取得・自動更新)
      ▼
[Caddy]  ── 社内固定 IP 以外を 403 で拒否(QC_ALLOW_IPS)
      │ 同一ホスト内
      ▼
[qc-board (Node.js)]  ── 認証・認可・入力検証・監査ログ
      │
      ├─ /data          ボード本体(.yjs)・監査ログ・アップロード画像
      └─ /backups ──▶ S3(SSE-AES256 / 公開遮断 / バージョニング)
```

- 単一 EC2 インスタンス + Docker Compose。構成は `deploy/cloudformation.yml` で一括作成する。
- 社内 LAN 構成(Caddy なし)でも同じセキュリティヘッダが付く。**守りの出どころをアプリ側に一本化**しているため。

---

## 2. 認証・認可

| 項目 | 実装 | 根拠 |
|---|---|---|
| パスワード保管 | **scrypt**(ソルト 16 byte / 鍵長 64 byte)。平文もハッシュ元も保存しない | `server/src/auth.ts:hashPassword` |
| パスワード照合 | **`timingSafeEqual`**。長さ不一致は先に弾く | `auth.ts:verifyPassword` |
| セッション | **HMAC-SHA256 署名付き Cookie**。改竄すると署名検証で落ちる | `auth.ts:issueCookie` / `userFromRequest` |
| Cookie 属性 | `HttpOnly`(JS から読めない) / `SameSite=Lax`(CSRF 緩和) / HTTPS 時は `Secure` | 同上 |
| 署名鍵 | 起動時に 32 byte を乱数生成し `data/secret` へ。**ファイル権限 0o600** | `auth.ts:init` |
| セッション期限 | 30 日。期限は Cookie 内の署名対象に含むため延長できない | `auth.ts:SESSION_DAYS` |
| 権限 | `admin` > `member` > `viewer` の 3 階層 | `auth.ts:ROLE_RANK` |
| 権限の強制 | REST は `auth.require(role)` ミドルウェア。**WebSocket も接続時に判定**し、`viewer` の書き込みはサーバーが破棄 | `auth.ts:require` / `ws.ts` / `rooms.ts:connect` |

> **クライアント改変への耐性**: 画面の出し分けだけに頼っていない。`viewer` が開発者ツールで書き込み操作を実行しても、サーバーが `readonly` 判定で更新を捨てるため反映されない。

### 総当たり対策（0.16.0 で追加）

| 対象 | しきい値 | 応答 |
|---|---|---|
| ログイン | 10 分で **8 回失敗**→ 10 分ロック | `429` + `Retry-After` |
| 埋め込み鍵・トークン | 10 分で **5 回失敗**→ 30 分ロック | `429` + `Retry-After` |

- 数えるのは**失敗だけ**。成功したら忘れるので、正しく使っている人には当たらない。
- **IP 単位とアカウント単位の両方**を見る。1 つの IP から多数のアカウントを試す攻撃と、多数の IP から 1 アカウントを狙う攻撃の双方を止める。
- 実装: `server/src/ratelimit.ts` / 適用: `server/src/routes/auth.ts`
- 保存先はプロセス内メモリ。多重化するときは、この層を Redis 等へ差し替える(1 台構成のため現状は不要)。

### 外部アプリからの代理ログイン（埋め込み）

Mission Bridge 等に埋め込む場合のみ有効化する任意機能(`QC_EMBED_KEY` 未設定なら**機能ごと 404**)。

- 共有鍵は **16 文字未満なら機能を無効化**する。
- 発行されるトークンは **60 秒・1 回限り**。使用時に即削除する。
- 鍵の比較も `timingSafeEqual`。

---

## 3. 入力の検証

### 3.1 アップロード（0.16.0 で全面的に見直し）

**方針: ファイル名の拡張子も、送られてきた Content-Type も信用しない。中身のバイト列だけで判断する。**

| 段階 | 実装 |
|---|---|
| 受け入れ | 先頭バイトを見て **PNG / JPEG / GIF / WebP** のみ許可。それ以外は **415** |
| 保存 | 許可されたものだけ書き込む。判定に失敗した時点で書き込まない |
| 配信 | **再度中身を読んで Content-Type を決める**。拡張子由来の型は決して付けない |
| 配信ヘッダ | `Content-Security-Policy: default-src 'none'; img-src 'self'; sandbox` を付与 |
| 認可 | 取得は `viewer` 以上、書き込みは `member` 以上。未ログインは 401 |
| 上限 | 1 ファイル 50 MB |

実装: `server/src/filetype.ts`(判定) / `server/src/routes/uploads.ts`(適用)

> **なぜ SVG を拒否するか**: SVG は「画像」でありながら内部にスクリプトを書ける。`image/svg+xml` として配信すると、その URL を開いた利用者のブラウザ上で**同一オリジンとしてスクリプトが動く**(蓄積型 XSS)。`X-Content-Type-Options: nosniff` は「宣言した型どおりに扱え」という指示なので、型が正しく SVG である以上これでは防げない。したがって**受け入れ段階で拒む**しかない。
>
> 0.15.0 以前はこの検査がなく、アップロード ID が元ファイルの拡張子を引き継ぐ実装(`client/src/api.ts`)と組み合わさって、実際に踏める経路になっていた。0.16.0 で塞いだ。

PDF は**クライアント側で PNG に変換**してから送られる(`client/src/canvas/pdf.ts`)ため、サーバーが PDF を受け取ることはない。サーバーに画像処理系のネイティブ依存を持ち込まない設計。

### 3.2 その他の入力

| 項目 | 実装 |
|---|---|
| ID・パス | `SAFE_ID = /^[A-Za-z0-9_.-]{1,120}$/`。ルーム ID は `/^[A-Za-z0-9_-]{1,40}$/`。パストラバーサル文字を含められない | `config.ts` / `rooms.ts` |
| JSON 本文 | 依頼登録は `1mb` 上限 | `routes/rooms.ts` |
| ユーザー名 | 40 文字上限、前後空白を除去 | `auth.ts:login` |
| 役割 | `ROLE_RANK` に存在する値以外は拒否 | `auth.ts` |

---

## 4. 通信とブラウザ側の防御

### 4.1 セキュリティヘッダ（0.16.0 で追加）

すべてのレスポンスに付与する。実装: `server/src/security.ts`

```
Content-Security-Policy:
  default-src 'self'; base-uri 'self'; object-src 'none';
  script-src 'self'; worker-src 'self' blob:; style-src 'self';
  img-src 'self' data: blob:; font-src 'self';
  connect-src 'self' ws: wss:; form-action 'self';
  frame-ancestors 'self'
X-Content-Type-Options: nosniff
Referrer-Policy: same-origin
Cross-Origin-Opener-Policy: same-origin
X-Frame-Options: SAMEORIGIN
Strict-Transport-Security: max-age=31536000   ← HTTPS 配信時のみ
```

- **`unsafe-inline` も `unsafe-eval` も使っていない。** ビルド済みクライアントにインラインの `<script>` / `<style>` が無いことを前提にできるため。
- この制約を守るために、PNG 書き出しの `fetch(dataURL)` を廃止し、その場で復号する実装へ変更した(`client/src/canvas/exportPng.ts`)。**CSP を緩めるのではなく、緩めなくて済むようにコードを直した。**
- `frame-ancestors` は既定で自分自身のみ。kintone 等の iframe に載せる場合だけ `QC_FRAME_ANCESTORS` でそのオリジンを明示する。
- HSTS は HTTPS 配信時のみ。平文 HTTP の社内 LAN 構成で付けると到達不能になるため。
- `X-Powered-By` は無効化(`app.disable`)、Caddy の `Server` ヘッダも除去。

### 4.2 ネットワーク境界

| 層 | 実装 |
|---|---|
| TLS | Caddy が Let's Encrypt 証明書を**自動取得・自動更新**。手動更新の失効事故が起きない |
| IP 制限 | `QC_ALLOW_IPS` に社内固定 IP を指定し、それ以外を **403**。証明書取得のため 80/443 のみ SG で開け、**アプリ層で絞る** |
| SSH | **既定で 22 番を開けない**。`AdminCidr` 未指定なら SSM Session Manager 経由。**鍵を配布しないので鍵の漏洩経路が存在しない** |
| 死活監視 | `/api/health` は認証不要だが、返すのは `ok` / バージョン / 開いているルーム数のみ |

---

## 5. データの保護

| 項目 | 実装 |
|---|---|
| 保存場所 | EC2 の EBS(`/data`)。**ボリュームは暗号化(`Encrypted: true` / gp3)** |
| バックアップ | 世代管理・定期実行。アプリ既定は 14 世代、**AWS 構成では 30 世代 / 24 時間ごと**。**署名鍵 `secret` は意図的に除外**し、バックアップ自身も再帰的に含めない |
| 遠隔保管 | S3 へ同期。**SSE-AES256 暗号化 / 公開アクセス 4 項目すべてブロック / バージョニング有効 / `DeletionPolicy: Retain`** |
| IAM | EC2 ロールは**最小権限**。対象バケットへの `ListBucket` と `Put/Get/DeleteObject` のみ |
| 削除 | 依頼カードは**物理削除せず「取消」状態**で残す。完了・取消は N 日後にボードから外れるが記録は残る |

実装: `server/src/maintenance.ts` / `deploy/cloudformation.yml`

---

## 6. 監査(誰が・いつ・何を)

| 項目 | 実装 |
|---|---|
| 形式 | **追記型 JSONL**。1 行 1 操作、上書きしない | `rooms.ts:appendLog` |
| 記録内容 | 時刻 / 利用者名 / 対象図形 ID / 変更内容 |
| ローテーション | 5 MB で世代繰り下げ、5 世代保持。**検索は過去世代も遡る** | `maintenance.ts:rotateLog` / `rooms.ts:history` |
| 参照 | カード編集画面から。`viewer` でも閲覧可 | `routes/rooms.ts` |
| 受付番号 | `QC-YYYY-NNNN` を**サーバーが採番**。クライアントからは指定できない | `rooms.ts:nextNumber` |

---

## 7. 供給網(依存パッケージ)

| 項目 | 状態 |
|---|---|
| 実行時依存 | **13 個**(express / ws / yjs 系 / react / konva / pdfjs-dist ほか) |
| 既知の脆弱性 | **0 件**(`npm audit --omit=dev`、2026-09-07 実測) |
| バージョン固定 | `package-lock.json` をコミット。CI は `npm ci` で lock どおりに入れる |
| ライセンス | キャンバスは自作(Konva 描画)。**tldraw を撤去済み**で、ライセンス費用・透かし・キーの発行を伴う依存はない |

---

## 8. 検証（この文書の裏取り）

```bash
npm run typecheck      # 型検査(クライアント・サーバー)
npm run test:security  # 本書の対策が効くことを攻撃側の動きで検証   25 項目
npm run test:e2e       # 2 ブラウザで同時編集・権限・埋め込みを検証  173 項目
node scripts/smoke-standalone.mjs   # 単一ファイル版                20 項目
npm audit --omit=dev   # 依存の脆弱性
```

**すべて CI(`.github/workflows/qc-board-ci.yml`)で毎回実行される。**
`npm run test:security` が検証するもの:

| 群 | 内容 |
|---|---|
| ① セキュリティヘッダ | CSP の存在 / `script-src 'self'` に `unsafe-*` が無いこと / `object-src 'none'` / `frame-ancestors` / nosniff / X-Frame-Options / Referrer-Policy / X-Powered-By 非出力 / 平文時に HSTS を付けないこと |
| ② アップロード | SVG を 415 で拒否 / 拒否したものが保存されていない / HTML を拒否 / **拡張子も Content-Type も png に偽装した SVG を拒否** / Content-Type 無しも拒否 / 正しい PNG は受入 / **配信 Content-Type が中身由来** / 配信 CSP / 未ログインは 401 |
| ③ ログイン総当たり | 429 で遮断されること / `Retry-After` を返すこと / **遮断中は正しいパスワードでも通さない**こと / IP 単位の防御が効くこと |
| ④ 埋め込み鍵総当たり | 429 で遮断されること |

**2026-09-07 実行結果: 25 件成功 / 0 件失敗。**

---

## 9. 性能の実測（規模の妥当性）

同期プロトコルを話すクライアントを実際に接続して測定(2026-09-07)。

| 条件 | サーバー実メモリ |
|---|---|
| 起動直後 | 70 MB |
| 同時接続 40 人（空のボード） | 72 MB |
| 同時接続 40 人 + 図形 4,000 個 | 114 MB |

- **1 接続あたり約 52 KB**。人数はほとんど効かない。
- **図形 1 個あたり メモリ約 10.5 KB / ディスク約 0.95 KB**。効くのはボードに溜まった量。
- 画像は Yjs ドキュメントではなくファイルとして保存されるため、メモリを圧迫しない。
- → `t4g.small`(2 GB)で十分な余裕がある。

---

## 10. 残っている論点（隠さず明示する）

| # | 項目 | 現状 | 対応方針 |
|---|---|---|---|
| 1 | **社内アカウント連携** | `users.json` による独自のパスワード管理 | Microsoft 365 等との連携が必要なら `auth.ts` を OIDC に差し替える。**この層だけの交換で済む設計**にしてある |
| 2 | パスワード強度の強制 | 文字数・複雑さの要件を課していない | 運用ルールで担保するか、`add-user.mjs` に検査を追加 |
| 3 | 監査ログの改竄検知 | 追記型だが、サーバー侵入時の改竄は検知できない | 必要なら S3 のオブジェクトロックへ日次転送 |
| 4 | 多重化 | 1 台構成。試行回数の制限もプロセス内メモリ | 現時点の利用規模(数名〜数十名)では不要 |
| 5 | ウイルス対策 | アップロード画像のマルウェア検査は行っていない | 形式を 4 種のラスタ画像に限定して受入面を絞っている。必要なら ClamAV 等を挟む |
| 6 | 暗号鍵の管理 | EBS・S3 とも AWS 管理キー(SSE-S3 / 既定 KMS キー) | 顧客管理キー(CMK)が要求される場合は `cloudformation.yml` で `KmsKeyId` を指定 |

---

## 変更履歴

| 版 | 日付 | 内容 |
|---|---|---|
| 0.16.0 | 2026-09-07 | ログイン・埋め込み鍵の総当たり対策を追加 / アップロードを中身のバイト列で検証し配信型も中身由来に変更(SVG 経由の蓄積型 XSS を解消) / CSP ほかセキュリティヘッダをアプリ側に一本化 / 検証スクリプト `npm run test:security` を追加し CI に組込 |
