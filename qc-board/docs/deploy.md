# 導入手順(この PC に常駐させる)

図面ボードは、検査の窓口になる PC の中で動かし、その PC のブラウザで `http://127.0.0.1:<PORT>/` を開いて使う。待ち受けは既定で `127.0.0.1` だけなので、LAN・ほかの端末からは繋がらない(ファイアウォールの設定も要らない)。
受付と依頼の正本は gembase で、ボードはそれを読み書きするだけ。ログインは gembase と同じ Cognito のアカウント。

クラウドに置く場合の参考は `docs/aws.md`(現在の運用ではない)。

対象: Windows 10・11 の PC。Node.js 22.9 以上が動けばよい(`.env` の読み込みに `--env-file-if-exists` を使う)。
所要: 初回 30 分程度。副作用: `data/`(ボード・画像・履歴・ログ)、`config/gembase.json`、`.env` が作られる。

## 1. 準備

1. Node.js 22.9 以上(LTS)をインストール(https://nodejs.org/)。`node -v` で確認。**タスクを動かすユーザーの PATH に `node` が入っている**こと
2. リポジトリを取得(`git clone`)。以下、`qc-board/` のフォルダを `C:/qc-board` に置いた前提
3. 依存の取得とビルド(`dist/client` ができる。ビルド前は常駐が起動しない)

```powershell
cd C:/qc-board
npm ci
npm run build
```

## 2. 設定

### gembase への接続(`config/gembase.json` と `.env`)

1. `config/gembase.example.json` を `config/gembase.json` にコピーし、`apiBase`・`recordUrl`・`cognito` を埋める(秘密ではない値だけ)
2. `.env`(Git 管理外)を作り、次を書く。書き方の全部は `config/README.md`

```
PORT=<採番した値>
QC_GEMBASE_INTAKE_TOKEN=<ボード用トークン>
QC_GEMBASE_REQUEST_TOKEN=<依頼を読むトークン>
QC_PUBLIC_URL=http://127.0.0.1:<PORT>
```

- **`PORT` は決め打ちしない**。`~/.claude/PORTS.md` の proj 帯から、`. C:/dev/tools/ports.ps1; Get-FreePort -Band proj` で空きを調べて採番し、台帳に書く。`.env` に `PORT` が無いと、常駐(`scripts/windows/run.ps1`)は「`~/.claude/PORTS.md` から採番して .env に書く」と出して終了コード 2 で止まる
- **`QC_PUBLIC_URL` は本番で設定する**(既定は `http://127.0.0.1:<PORT>`)。書込の `Origin` 検査と、gembase へ書くカードへのリンク(`board_url`)の元になる
- **本番の `.env` に `QC_COGNITO_ENDPOINT`・`QC_COGNITO_JWKS_URI` を書かない**(試験で Cognito を作り物に差し替える変数)
- トークンは `.env` にだけ書く。画面・ログ・リポジトリ・このドキュメントには値を書かない

### Cognito の前提

- gembase が使っているアプリクライアントが **`USER_PASSWORD_AUTH` を許可**していること
- アクセストークンの有効期間が **5 分より長い**こと
- 使うグループ: `inspection-admin`・`gembase-admin`(管理者)、`requester`(依頼者)。どれにも入っていない人はログインできない

### グループの変更・無効化がボードに反映されるまで

- ボードは、アクセストークンの残りが 5 分を切った後の要求と WebSocket の接続のとき(役を見る前)、および 5 分ごとの全セッションの巡回で、トークンを取り直して役を見直す。グループから外した・無効にした人は、そこで 401 か 403 になり、開いていた接続も切れる
- **反映の遅れの上限は、Cognito のアクセストークンの有効期間**(60 分の設定なら最長で約 60 分。セッションは 12 時間で切れる)。早めたいときは有効期間を短くする(5 分より長いこと)。すぐに止めたいときは、ボードを起動し直す(全員のセッションが消える)
- **Cognito に繋がらない間は反映されない**。取り直せない間は、外した人も今の役のまま使える(最長でセッションの 12 時間)。失敗したあと 60 秒は同じ人の分を聞き直さず、戻れば次の要求か巡回で反映する

### ボードは 1 つのホスト名で 1 つ

セッションの Cookie はポートで分かれない。`127.0.0.1` で 2 つのボードをポート違いで動かすと互いにログアウトされる。**ホスト名 1 つにつきボード 1 つ**にする。

### 環境変数(任意)

| 変数 | 推奨 | 意味 |
|---|---|---|
| `QC_DATA_DIR` | `D:/qc-board-data` | データ保存先。OS ドライブと分ける |
| `QC_BACKUP_DIR` | この PC のローカルの別ドライブ(例 `D:/qc-board-backups`) | 定期バックアップ先。**この PC の中のフォルダにする**(図面は端末の外へ出さない。共有フォルダ・OneDrive などの同期フォルダにしない) |
| `QC_BACKUP_KEEP` | (書かない。既定 14) | 保持世代 |
| `QC_AUTO_ARCHIVE_DAYS` | 14 | 完了・取消になってから 14 日でボードから外す(既定 0 = しない) |
| `QC_UPLOAD_ORPHAN_HOURS` | (書かない。既定 168 = 7 日) | どのボード・版・雛形にも結びつかない添付(依頼者が上げたまま出さなかった物)を消すまでの時間。1 時間ごとに掃除する |
| `QC_REQUESTER_UPLOADS_PER_HOUR` / `QC_REQUESTER_UPLOAD_MB_PER_HOUR` / `QC_REQUESTER_REQUESTS_PER_HOUR` | (書かない。既定 300 / 500 / 30) | 依頼者 1 人あたり、1 時間に上げてよい添付の回数・合計 MB と、出してよい依頼の件数。超えると 429(管理者には掛けない) |
| `QC_HOST` | (書かない) | 待ち受け先。既定の `127.0.0.1` のまま |
| `QC_BEHIND_HTTPS_PROXY` | (書かない) | HTTPS の前段を置くときだけ 1(§5) |

## 3. 起動確認(手で)

```powershell
cd C:/qc-board
npm start
```

`npm start` は `.env` を読み込んで起動する。起動の表示に `host=127.0.0.1`・`port=<PORT>`・`gembase=<ホスト名>`・`cognito=<プール ID>` が出る(トークンは出ない)。
ブラウザで `http://127.0.0.1:<PORT>/` を開き、gembase のアカウントでログインできることを確かめる。`http://localhost:<PORT>/` で開いても、`127.0.0.1` の同じ頁へ転送される(Cookie と `Origin` の検査を 1 つの名前に揃えるため)。
確かめたら Ctrl+C で止める。

## 4. 常駐(タスクスケジューラ)

`scripts/windows/` の 3 つ(PowerShell 7 = `pwsh` で動く)。

| ファイル | 役目 |
|---|---|
| `run.ps1` | `qc-board/` に移って `node --env-file-if-exists=.env node_modules/tsx/dist/cli.mjs server/src/index.ts` を流し、出力を `<QC_DATA_DIR>/logs/board-YYYYMMDD.log`(`QC_DATA_DIR` は環境変数、無ければ `.env`、どちらも無ければ `qc-board/data`。相対なら `qc-board/` から)へ追記し、起動のたびに 30 日より古い `board-*.log` を消す。`.env` の読み方は `env-helper.ps1` に 1 つだけ(BOM・引用符・CRLF を許し、`PORT=""` は無いものとして扱う)。`.env` に `PORT` が無い・`dist/client` が無い・`node` が無いときは、理由を出して終了コード 2 |
| `install-task.ps1` | タスク `QcBoard` を登録する(同名があれば置き換え。置き換えの前に今のタスクを XML に退避し(`%TEMP%/QcBoard-task-backup.xml` にも残す)、動いていれば止めてから外す。15 秒待っても止まらないときは外さず、元のタスクをそのままにして失敗する(古い node がポートを持ったまま新しいタスクを起動して衝突するのを避ける)。新しい登録が失敗したら、退避した XML で元のタスクを戻す)。`-Mode LoggedOn`(既定。ログオン時に起動・サインイン中だけ動く)か `-Mode Always`(起動時に開始・サインアウト中も動く)。落ちたら 1 分後に 3 回まで再起動。作業フォルダは `qc-board/`。`-WithMonitor` で監視のタスクも登録する(下) |
| `monitor.ps1` | 監視のタスク `QcBoardMonitor`(`install-task.ps1 -WithMonitor` が 5 分ごとに起動)が流す。`/api/health` が答えなければ `QcBoard` を起動する(下) |
| `env-helper.ps1` | `run.ps1`・`monitor.ps1` が読み込む、`.env` の値の読み方と、データフォルダの決め方 |
| `uninstall-task.ps1` | タスク(`QcBoardMonitor` があれば先に、次に `QcBoard`)を消す(動いていれば止めてから) |

登録と起動はユーザーが自分で流す。

```powershell
pwsh -NoProfile -File C:/qc-board/scripts/windows/install-task.ps1 -Mode LoggedOn
Start-ScheduledTask -TaskName QcBoard
```

- 登録せずに引数だけ確かめるときは `-WhatIf` を付ける
- **起動の監視**: `QcBoard` の再起動は「1 分後に 3 回まで」で、4 回目以降は止まったまま通知も出ない(設定の誤り・ネットワーク断・gembase の障害が続いたときなど)。`-WithMonitor` で登録する `QcBoardMonitor` が、5 分ごとに `http://127.0.0.1:<PORT>/api/health` を読み、答えなければ起動し直す。`QcBoard` が止まっていれば `Start-ScheduledTask`、動いているのに答えないとき(起動中・処理中かもしれない)は 3 回続けて(約 15 分)答えなかったときだけ、止めて起動し直す。無効にしたタスク・未登録のときは何もしない。聞く先は `127.0.0.1` と、`QC_HOST`(環境変数、無ければ `.env`)が個別のアドレス・名前のときはそのアドレス(`0.0.0.0`・`::` なら `127.0.0.1` だけ)。ボードは `Host` を `127.0.0.1:<PORT>` か `localhost:<PORT>` に限るので、どこへ聞くときも `Host` ヘッダはそれにする。**どれか 1 つでも答えれば健全**で、動いているボードを止めることはない。起動し直しを 3 回続けても答えないときは、30 分は試さず(`board-monitor` のログに `backoff` と理由)、30 分後にもう 1 回試す(繰り返し)。繰り返しの期間は 3650 日と明示して登録する。動いたときだけ `<QC_DATA_DIR>/logs/board-monitor-YYYYMMDD.log` に残す(答えているときは何も書かない)。
  - **保守で手で止めるとき**(復旧・更新・`Stop-ScheduledTask`)は、監視が起動し直してしまうので、先に `Disable-ScheduledTask -TaskName QcBoardMonitor`(終わったら `Enable-ScheduledTask`)、または保守中の印のファイルを置く。印は **`<QC_DATA_DIR>/MAINTENANCE`**(`QC_DATA_DIR` の直下、名前は大文字の `MAINTENANCE`、中身は何でもよい。空でよい)。**このファイルがあるあいだ、監視は何もしない**(止まっていても起動しない)。ただし**更新時刻が 2 時間より古い印は、消し忘れとして無視**して監視を続ける(ログに `ignoring a stale MAINTENANCE file`)。2 時間より長い保守なら、印を触り直す(`(Get-Item <ファイル>).LastWriteTime = Get-Date`)。入れ替えスクリプト(inspection-dx の `tools/rollout/qc-board-upgrade.ps1`)が、止める前に置き、終わったら消す。手で消すのは、保守が終わったとき。
  - **実機での確認はまだ**: 監視タスクの登録・5 分ごとの起動・止めた `QcBoard` を起動し直すことは、試験では `pwsh` の中でタスクスケジューラの命令を差し替えて確かめただけで、実機のタスクスケジューラでは確かめていない。同じく「node を強制終了すると 1 分後に起動し直す(最大 3 回)」の実機確認(受入確認 9)も済んでいない。実機で `node` を 4 回強制終了して、監視が起動し直すまでを確かめ、結果をここに書く
- 動いているか: `<QC_DATA_DIR>/logs/board-YYYYMMDD.log`(既定は `data/logs/`)に `run start` と起動の表示(`host=`・`port=`)が出る。`http://127.0.0.1:<PORT>/api/health` が `{"ok":true,...}` を返す
- 終了コード 2 で止まったときは、ログの 1 行目の指示に従う(`.env` に `PORT` を書く・`npm run build` を先に実行する)
- **何人もがログインを「試行回数が多すぎます」で断られるとき**: 失敗の回数の上限で止まっている。起きる場合と戻し方(10 分待つか起動し直す)は `docs/security.md` §2「全員がログインできなくなる場合と戻し方」
- **止めるとき**: タスクスケジューラの停止は `SIGTERM` を送らずにプロセスを終わらせることがある。保存は編集の約 1 秒後なので、止める直前の約 1 秒の編集は失われうる。先に画面での編集を止めてから、`uninstall-task.ps1` か `Stop-ScheduledTask -TaskName QcBoard` で止める
- 再起動するとセッションは消える(メモリ上のため)。開きっぱなしの画面は、再接続が 2 回続けて切れた時点でログインの有無を確かめ、無ければログイン画面へ戻る(数秒)。つながらない間は編集を止め、帯に「この間の変更は保存されません」と出す

### 代案: NSSM(Windows サービス)

サービスとして動かしたいときは [NSSM](https://nssm.cc/)。`.env` を読ませるため `--env-file-if-exists=.env` を付ける。

```bat
nssm install QcBoard "C:\Program Files\nodejs\node.exe" "--env-file-if-exists=.env" "node_modules\tsx\dist\cli.mjs" "server\src\index.ts"
nssm set QcBoard AppDirectory C:\qc-board
nssm set QcBoard AppStdout C:\qc-board\data\logs\out.log
nssm set QcBoard AppStderr C:\qc-board\data\logs\err.log
nssm set QcBoard AppRotateFiles 1
nssm start QcBoard
```

停止は `nssm stop QcBoard`、削除は `nssm remove QcBoard confirm`。タスクスケジューラ版と同時には使わない(同じポートを取り合う)。

### Linux(systemd)の場合

```ini
# /etc/systemd/system/qc-board.service
[Unit]
Description=QC Board
After=network.target

[Service]
WorkingDirectory=/opt/qc-board
ExecStart=/usr/bin/node --env-file-if-exists=.env node_modules/tsx/dist/cli.mjs server/src/index.ts
Restart=always
User=qcboard

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now qc-board
```

## 5. HTTPS・前段(逆プロキシ)を置く場合

この PC の中だけで使うなら不要。前段(Caddy など)を置くなら:

- `QC_PUBLIC_URL` を前段の公開アドレス(`https://…`)にし、`QC_BEHIND_HTTPS_PROXY=1` にする(Cookie に Secure。ログインの失敗を IP でも数える)
- `X-Forwarded-*` を読むのは、ボードに直に繋いでくる相手(前段)が端末内・LAN・コンテナのネットワークのアドレス(`127.0.0.0/8`・`::1`・`10/8`・`172.16/12`・`192.168/16`・`169.254/16`・`fc00::/7`・`fe80::/10`)のときだけ。前段はこの範囲に置く。範囲の外に置くと、全員が前段の 1 つの IP とみなされ、ログインの失敗の IP の上限(30 回)を全員で分け合う
- Tailscale などの CGNAT(`100.64.0.0/10`)越しにボードへ繋いでくる前段は上の範囲の外で、利用者がトンネル越しに前段へ届く構成(元の IP を引き継がないもの)では前段から見た相手が 1 つになるので、どちらも全員が 1 つの IP になり、IP の失敗の数は全員で共有する 1 つの数として働く
- ボードは `Host` を `127.0.0.1:<PORT>` か `localhost:<PORT>` に限る。前段で `Host` をそれに書き換える(Caddy なら `header_up Host 127.0.0.1:<PORT>`)
- 前段が別のホスト・コンテナなら `QC_HOST` を前段から届く宛先にする(`0.0.0.0` など。LAN に開くので前段のアクセス制限が前提)

## 6. バックアップと復旧

- 自動: `QC_BACKUP_DIR` を設定すれば起動時と 24 時間ごとに `data/` を丸ごとコピー(`QC_BACKUP_KEEP` 世代)
- 手動: `npm run backup`(サーバー稼働中でも可。`.env` を読み、保存先は 引数 > `QC_BACKUP_DIR` > `backups`。`npm run backup -- D:/qc-board-backups 14` のようにも渡せる)
- 復旧: **先に全員に、ブラウザでボードを開いている画面を全部閉じてもらう**(開いたままの画面は、戻す前の新しい内容をメモリに持っていて、起動し直したサーバーに再接続すると、戻したはずの内容を足し戻してしまう)。そのあとタスクを止め、`QC_DATA_DIR` の中身をバックアップの世代フォルダの中身で置き換えて再起動。復旧後は、全員がログインから入り直す(画面を開いたままだった人は、閉じて開き直す)。`data/secret`(セッション署名鍵)はバックアップに含めていないので、復旧後は全員が再ログインになる
- `data/client-key`(受付の作成を二重にしないための clientKey の鍵)はバックアップに入る。**必ず `data/` と一緒に戻す**。`送信待ち` のカードがあるときにこの鍵を失う・作り直すと、同じ依頼の受付が gembase に二重にできうる。このため起動時に、鍵ファイルが 64 文字の 16 進でない(空・短い)とき、また鍵ファイルが無いのに gembase へ送れていないカード(送信待ち・更新待ち)が部屋にあるときは、新しい鍵を作らず終了コード 2 で止まる(バックアップの `data/client-key` を戻す)
- バックアップの世代には `data/client-key` が**入る**(除外するのは `data/secret` だけ)。復旧は世代の中身を `data/` へ置くので、鍵も一緒に戻る。鍵ができる前(古い版)に取った世代には鍵が無い
- **`data/client-key` のことで起動が止まったとき**(終了コード 2。ログ・画面に「data/client-key が…」と、送れていないカードの数と「部屋/カード」の id が出る)。上から順に:
  1. バックアップの世代の `data/client-key` を戻す(`data/` ごと戻すのが確実)。これで済めば何も失わない
  2. 世代が無い・古くて鍵が無いとき: 止まった文に出たカードを先にボードでアーカイブ(または gembase に受付ができていないことを確かめて整理)し、壊れた `data/client-key` を消して起動し直す。鍵が無く、送れていないカードも無ければ、新しい鍵が作られる
  3. 上ができないとき(最後の手段): `.env` に `QC_ALLOW_NEW_CLIENT_KEY=1` を書いて起動する。新しい鍵を作り、ログに大きく警告が出る。止まった文に出たカードは、同じ受付が gembase に**二重にできうる**ので、起動後に gembase の受付一覧で確かめて、重なった物を消す。起動できたら `QC_ALLOW_NEW_CLIENT_KEY` を `.env` から外す
   - **1 回限り**: 使うと `data/client-key.minted-by-override`(使った日時)が残る。この印があるあいだは、変数が `.env` に残っていても**効かない**(あとで復旧して鍵がまた無くなったとき、黙って新しい鍵を作って二重の受付を作らないため)。同じ止まり方をしたら、この文書の 1.・2. をやり直す。それでも新しい鍵で進めると決めたときだけ、印のファイルを**自分で消して**から、もう 1 回使う。印は `data/` にあるのでバックアップにも入る(印の入った世代を戻したあとも、同じく効かない)
- ボードの内容(カードの配置・図面・履歴)はこの PC の `data/` にだけある。受付そのものは gembase にあるので失われないが、カードの配置と図面は `data/` のバックアップからしか戻せない

### 画像を外したあとの添付ファイル

ボードから画像を削除しても、添付のファイル(`data/uploads/`)はすぐには消えない。どのボードの保存ファイル(現在・控え・版・壊れた物の写し)にも雛形にも参照が無い添付は、`QC_UPLOAD_ORPHAN_HOURS`(既定 7 日)を過ぎたあとの 1 時間ごとの掃除で消える。版に残っている画像は、その版がある間は消えない。ボードの保存ファイルを 1 つでも読めないときは、何も消さない。依頼フォームで添付したまま 7 日以上開いていた場合は、送信時に「ファイルが失われました」と出て、その添付だけが外れる(入力は残る。付け直して送る)。

### 壊れたボードが出たとき

管理者の画面の上に「ボード b_… のデータが壊れていて開けません」と出たら、起動のときに `data/rooms/<id>.yjs` を読めなかった(途中で切れた・壊れた)ということ。空のボードとして開いて上書きしてしまわないよう、**その部屋は再起動するまで閉じたまま**で、ファイルは書き換えない。ほかのボードは普通に使える。`/api/health` は `degraded: true`(`roomFailures`)になるが、`ok` は true のまま(動いてはいる)。詳細(部屋の id・写しの名前)は管理者でログインして `/api/health/detail`。

壊れたデータは `data/rooms/<id>.yjs.corrupt-<印>` に写してある(同じ壊れ方なら再起動しても 1 つだけ)。戻し方は上から順に試す:

1. 控え: 直前に読めた `.yjs` は `data/rooms/<id>.yjs.bak` にある(読めたとき、と保存のあと 5 分おきに更新)。使える控えがあれば、起動のときに自動で控えから開くので、この知らせは出ない(その場合は `/api/health/detail` の `roomStore.recovered` に残る。控えは最大 5 分前の状態)。知らせが出るのは、控えも無い・控えも壊れているとき。控えを手で使うなら、タスクを止め、壊れた `<id>.yjs` を別の名前へ移して `.yjs.bak` を `<id>.yjs` という名前にし、起動し直す
2. バックアップ: `backups/<日時>/rooms/<id>.yjs`(§6)を `data/rooms/<id>.yjs` へ置く。新しい世代から試す。先に全員の画面を閉じてもらい、タスクを止めてから置き換え、起動し直す。戻したあとは全員がログインから入り直す(§6 の復旧と同じ理由)
3. どれも使えないとき: 写し(`.corrupt-<印>`)は消さずに取っておき(切れ方によっては中身を取り出せる)、その部屋は作り直す。受付そのものは gembase にあるので失われない。カードの配置と図面だけが戻らない

「ファイルを今は読めません」(別の文)は、ウイルス対策などが一時的にファイルを掴んでいるだけのことが多く、30 秒ごとに自動でやり直す。続くときは、そのファイルを掴んでいるソフトを止める。

「ボードの保存に失敗しています」は、書込が失敗し続けている(ディスクの空き・権限・ほかのソフトがファイルを掴んでいる)。直した内容がディスクに残っていないので、原因を直す。直れば次の保存で消える。

### 雛形(templates.json)が壊れたとき

雛形の一覧・登録・削除が「サーバー側のエラー」(画面は固定の文)になり続けたら、`data/templates.json` が途中で切れた・手で壊したということ。空の一覧として上書きしてしまわないよう、**壊れている間はボードが雛形を読み書きしない**(ファイルは書き換えない。ボードの図面・カードは普通に使える)。直し方は上から順に:

1. バックアップの世代の `templates.json` を `data/templates.json` へ置く(タスクを止めてから。バックアップの時点までの雛形が戻る)
2. 世代が無いとき: `data/templates.json` を開いて JSON として直す(途中で切れているなら、最後の `]` までに閉じる)。直せなければ別の名前へ移す(消えるのではなく、雛形が 0 件からやり直しになる)
3. 直したら、タスクを止めずに画面から雛形の一覧が出ることを確かめる(読むたびにファイルを見るので、再起動は要らない)

## 7. 更新(新しい版を入れる)

常駐している作業フォルダは、版の tag に `detach` した worktree で、ブランチを追っていない。**ここで `git pull` はしない**(pull できず、バックアップも戻しも無いまま入れ替わる)。

更新は、inspection-dx リポジトリの入れ替えスクリプト `tools/rollout/qc-board-upgrade.ps1` で行う(バックアップを取り、入れ替え、失敗したら戻す。使い方はスクリプト冒頭と inspection-dx 側の手順書 plan11 を見る)。手で `git switch`・`npm ci`・`npm run build` をしない。スクリプトは `data/` を触らないので、ボードの内容は引き継がれる。

## 8. 動作確認のチェックリスト

- [ ] `http://127.0.0.1:<PORT>/` で gembase のアカウントのログインができる(権限の無いアカウントは断られる)
- [ ] 依頼フォームから送信して、gembase の受付番号が出る
- [ ] 同じボードを 2 つのブラウザで開き、片方の描画がもう片方に出る
- [ ] サーバーを再起動しても内容が残る(ログインし直しは要る)
- [ ] `data/logs/board-YYYYMMDD.log` に起動の表示が出ている
- [ ] 別の端末から `http://<この PC の IP>:<PORT>/` で繋がらない
