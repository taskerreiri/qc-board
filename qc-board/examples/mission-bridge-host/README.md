# Mission Bridge のウィンドウにボードを表示する例

QC Board を Mission Bridge(Electron)のウィンドウ内の一領域に表示する最小例。`main.js` を Mission Bridge の該当箇所に移植する。

**ログインの代理(ホストが利用者を指定して自動ログインさせる口)は、もう無い。** ログインは gembase と同じ Cognito のアカウントで、
ボードの画面のログイン欄から利用者が自分で入る(セッションは `WebContentsView` の Cookie に残る)。ホストへのイベント通知(`postMessage`)も無い。

## 流れ

1. QC Board を、この PC で常駐させる(`docs/deploy.md`)。待ち受けは `127.0.0.1` だけなので、ホストも同じ PC で動かす
2. `QC_BOARD_URL` に、ボードの公開 URL(`.env` の `QC_PUBLIC_URL`。既定 `http://127.0.0.1:<PORT>`)を渡して `main.js` を動かす
3. `WebContentsView` が `<QC_BOARD_URL>/`(ボードを選ぶ画面)か `<QC_BOARD_URL>/b/<ボードID>` を読み込む
4. 利用者が gembase のアカウントでログインする

## 注意

- `QC_BOARD_URL` は、ボードの公開 URL と**ホスト名まで同じ**にする(`127.0.0.1` と `localhost` は別の名前で、Cookie も別)。`localhost` で開くと `127.0.0.1` へ転送される
- ブラウザの `<iframe>` で別サイトに埋め込む形は、`SameSite=Lax` の Cookie が届かず動かない。`WebContentsView` / `<webview>` はトップレベル扱いなので動く
- ボード ID は、ログイン後に `GET /api/rooms` で取得できる。ボード名ではなく `id` を使う
