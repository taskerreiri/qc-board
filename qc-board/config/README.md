# config/

図面ボードは gembase の受付(`intake`)と依頼(`request`)を正本にして動く。ここに置くのは、その接続先の設定。

- `gembase.json`(Git 管理外): `gembase.example.json` をコピーして値を入れる。**秘密でない値だけ**を書く
- 秘密(2 つのトークン)は **`qc-board/.env`**(Git 管理外)。`config/` には置かない

## gembase の節

`gembase.json`:

| 欄 | 意味 |
|---|---|
| `apiBase` | gembase の API の根(gembase の `GEMBASE_API_URL` と同じ値。例 `https://<ホスト>`)。`/k/v1/*` はこの根の直下にあるので、**`/api` は付けない**。末尾の `/` も付けない |
| `recordUrl` | gembase の受付の画面のアドレス。`{id}` を受付の `$id` に置き換えて、カードの「gembase で開く」に使う |

`apiBase` と `recordUrl` は **`https` だけ**(`http` はこの端末の `127.0.0.1`・`localhost`・`[::1]` だけ)。ほかの `http` は、トークンが平文で流れるので、起動時に欄の名前を出して止まる(終了コード 2)。
| `publicUrl` | この図面ボードの公開 URL。省略できる(下の `QC_PUBLIC_URL`・既定値と合わせて決まる) |
| `cognito.region` / `cognito.userPoolId` / `cognito.clientId` | ログインに使う Cognito。**gembase と同じユーザープール・アプリクライアント** |

`.env`(`qc-board/.env`。起動のたびに `npm start` と `scripts/windows/run.ps1` が読み込む):

| 変数 | 意味 |
|---|---|
| `PORT` | 待ち受けポート。**固定の値を決め打ちしない**。`~/.claude/PORTS.md` から採番して台帳に書く(`. C:/dev/tools/ports.ps1; Get-FreePort -Band proj`)。常駐(`run.ps1`)は `.env` に `PORT` が無ければ終了コード 2 で止まる |
| `QC_GEMBASE_INTAKE_TOKEN` | ボード用トークン(`intake` の view / add / edit)。受付の読み戻し・`board_url` の書込と、送った人のセッションが無いとき(ログアウト・期限切れ・起動し直し)の受付の作成に使う。人の権限で断られた作成には使わない |
| `QC_GEMBASE_REQUEST_TOKEN` | 依頼の状態を読むトークン(`request` の view) |
| `QC_PUBLIC_URL` | この図面ボードの公開 URL。**本番では設定する**。既定は `http://127.0.0.1:<PORT>`。書込の `Origin` 検査と、gembase へ書く `board_url` の元になる |
| `QC_HOST` | 待ち受け先。既定は `127.0.0.1`(この端末の中だけ)。変えるのは前段(逆プロキシ・コンテナ)を置くときだけ |

そのほかの変数(`QC_DATA_DIR`・`QC_BACKUP_*`・`QC_AUTO_ARCHIVE_DAYS`・`QC_GEMBASE_RETRY_SEC`・`QC_GEMBASE_PULL_SEC`・`QC_BEHIND_HTTPS_PROXY`)は `README.md` の環境変数一覧。

### Cognito の前提

- アプリクライアントは **`USER_PASSWORD_AUTH` を許可**していること(この画面のログインがこの方式を使う)
- アクセストークンの有効期間は **5 分より長い**こと(ボードは残り 5 分を切ると更新トークンで取り直す。5 分以下だと毎回取り直しになる)
- 使うグループ: `inspection-admin`・`gembase-admin`(→ 管理者)、`requester`(→ 依頼者)。どれにも入っていない人は入れない
- **本番の `.env` に `QC_COGNITO_ENDPOINT`・`QC_COGNITO_JWKS_URI` を書かない**。この 2 つは試験で Cognito を作り物に差し替えるための変数で、書くとログインの窓口が別の宛先になる(https でないと断るが、ループバックの http は通す)
- `QC_PUBLIC_URL` は本番で設定する(既定の `http://127.0.0.1:<PORT>` でも動く)

### 同じホスト名で複数のボードを動かさない

セッションの Cookie(`qc_session`)は**ポートで分かれない**(Cookie は host 単位)。`127.0.0.1` で 2 つのボードをポート違いで動かすと、片方のログインがもう片方の Cookie を上書きし、署名が合わず互いにログアウトされる。**ボード 1 つにつき、ホスト名を 1 つ**にする(2 つ目は `localhost` などの別名で開く。公開 URL もその名前で書く)。

### clientKey の鍵(`data/client-key`)

受付の作成は、送り直しても二重にならないよう clientKey(カードごとに決まる値)を付けて送る。その鍵が `data/client-key`(初めての起動で作る 32 バイトの乱数。作り直さない)。

- Cookie の署名鍵 `data/secret` とは別の物。`data/secret` はバックアップに入れない(戻すと全員が再ログインになるだけ)が、**`data/client-key` はバックアップに入り、戻すときは `data/` ごと一緒に戻す**
- `送信待ち` のカードが残っているときに `data/client-key` を失う・作り直すと、clientKey が変わり、gembase に同じ依頼の受付が二重にできうる。消さない・手で書き換えない

### 止めるときの注意

タスクスケジューラの「停止」は、サーバーに `SIGTERM` を送らずにプロセスを終わらせることがある。ボードは編集のあと約 1 秒おいてから保存するので、**止める直前の約 1 秒の編集は失われうる**。止めるときは、先に画面での編集を止めてから、`scripts/windows/uninstall-task.ps1` か `Stop-ScheduledTask -TaskName QcBoard` で止める(手で `npm start` を動かしているなら Ctrl+C で正常に終わる)。
