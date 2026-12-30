# コアシステムの導入

必要なもの: Node.js 22.19 以上、LINE アカウント、Cloudflare アカウントと、そこで管理しているドメイン。アカウントをこれから作る場合は、[AI に頼む手順書](setup-with-ai.md)の 1 と 2 を先に行ってください。AI を使わずに読んでも進められます。

`.env` は `./install.sh core` を 1 回実行すると作られます。空の項目を示して止まるので、以下の手順で埋めてから、もう一度実行してください。鍵は `bin/fill_env.sh` を使うと、画面に出さずに記入できます。

## 1. LINE

1. LINE 公式アカウントを作り、管理画面の設定で Messaging API を有効にします。プロフィール画像には [line-icon-green.png](../core/public/admin/line-icon-green.png) (640×640) を使えます。導入後は、管理画面の「LINE 用アイコン」から色違いも保存できます。
2. LINE Developers コンソールで、チャネルシークレットを `LINE_CHANNEL_SECRET` に、発行した長期のチャネルアクセストークンを `LINE_CHANNEL_ACCESS_TOKEN` に書きます。
3. **グループトークへの参加を許可**します。
4. 応答メッセージとあいさつメッセージを切ります。返答のたびに自動応答が出るのを防ぐためです。

無料で送れる数には月ごとの上限があり、「送った回数 × 人数」で数えます。返答がないと、主な連絡先 3 人・予備 2 人で 1 件 27 通を使います。[料金の説明](https://developers.line.biz/ja/docs/messaging-api/pricing/)も確かめてください。

## 2. 管理者への通知

異常を受け取る Webhook の URL を `ADMIN_WEBHOOK_URL` に書きます。`{"text": "..."}` を受け取れるもの (Slack の Incoming Webhook など) が使えます。LINE が止まったときの予備にもなるため、LINE 以外にしてください。

## 3. Cloudflare

1. 公開に使うホスト名を決め、`CORE_HOSTNAME` に書きます (例: `mimamori.example.com`)。
2. Zero Trust の Access で、自分で管理するアプリケーションを追加します。
   - 対象は、そのホスト名の **`/admin` だけ**にします。全体にかけると、端末と LINE からの通信も止まります。
   - 許可する人のメールアドレスを指定します。
   - アプリケーションの AUD を `ACCESS_AUD` に、チームのドメイン (例: `example.cloudflareaccess.com`) を `ACCESS_TEAM_DOMAIN` に書きます。
3. レート制限のルールを 1 つ作ります。
   - 対象: パスが `/v1/` で始まるもの
   - 条件: 同じ IP アドレスから 10 秒に 50 回を超えたら、10 秒間止める
   - 無料枠で作れるのは 1 件だけです。使用中なら、そのルールの条件に `or` で足せます。回数は同じ IP アドレスの合計で数えます。
4. カスタムルールを 1 つ作り、鍵や署名のない要求を入口で止めます。止めた要求は Worker に届かず、受付数に入りません。
   - Security → Security rules → Custom rules で、操作は「ブロック」にします。無料枠で作れるのは 5 件までです。
   - 式はホスト名だけを変えて、そのまま貼ります。

```text
(http.host eq "mimamori.example.com" and not (
  http.request.uri.path eq "/admin" or starts_with(http.request.uri.path, "/admin/") or
  starts_with(http.request.uri.path, "/cdn-cgi/") or http.request.uri.path eq "/icon.png" or
  (http.request.uri.path eq "/healthz" and any(http.request.headers["x-mimamori-check"][*] eq "1")) or
  (http.request.uri.path eq "/line/webhook" and http.request.method eq "POST" and any(len(http.request.headers["x-line-signature"][*])[*] eq 44)) or
  (starts_with(http.request.uri.path, "/v1/") and (
    any(http.request.headers["authorization"][*] contains "Bearer dev_") or
    any(http.request.headers["authorization"][*] contains "Bearer agt_") or
    any(http.request.headers["authorization"][*] contains "Bearer cal_")))
))
```

   - 作った後に、鍵なしの `/v1/checks` が 403 になること、`./install.sh core` の確認が通ること、LINE Developers の「検証」が成功すること、管理画面が開くことを確かめます。
   - 見分けるのは鍵の形だけです。形をまねた要求はレート制限で抑えますが、多数の IP アドレスから続けて送られると防げません。受付数の知らせが続くときは、1 日の上限がない Workers の有料プラン (月 5 ドルから) に切り替えます。設定の変更だけで、プログラムはそのまま使えます。

無料枠の受付数は、アカウント全体で 1 日 10 万回です。ほかの Worker を動かしている場合は、使用量に余裕があることを確かめてください。

## 4. 配置

`npx wrangler login` でログインするか、環境変数 `CLOUDFLARE_API_TOKEN` を設定してから実行します。トークンには Workers Scripts の編集 (アカウント) と Workers Routes の編集 (対象ゾーン) が必要です。

```bash
./install.sh core
```

最後に表示される Webhook の URL を LINE Developers コンソールに登録し、Webhook の利用と**再送**を有効にします。

## 5. 最初の設定

管理画面の「**順番に設定する**」を押すと、M5、LINE グループ、電話の掛け先、発信スマホを 1 画面に 1 つずつ設定できます。途中で閉じても続きから始められます。最後に、足りないものと、試すボタンが出ます。

管理画面は、端末の「主な連絡先」(ふつうは家ごとの LINE グループ) でタブに分かれます。まだ端末で選んでいない連絡先や掛け先は「未設定」、発信スマホや外部連携は「共通」のタブにあります。返答待ちの緊急通知は、どのタブでも一番上に出ます。

個別に登録するときは、次のとおりです。

1. 管理画面の「連絡先を追加」で登録番号を発行します。
2. 公式アカウントを LINE グループに招待し、そのグループに「登録 12345678」のように送ります。
3. 「端末を追加」で M5 の名前 (例: 実家の居間) を決めて鍵を発行し、「通知先」で主な連絡先を選びます。
4. 「管理者への通知を試す」を押し、異常の知らせが届くことを確かめます。
5. 「訓練」を押し、「【訓練】」と付いた通知が届くことを確かめます。
6. LINE グループで「状態」と送り、端末の状態が返ることを確かめます。「接続状態」「状態を教えて」でも答えます。

「ヘルプ」と送るか、公式アカウントにメンションすると、使える言葉の一覧を返します。発信スマホの電話番号を登録してあれば、電話帳への登録のお願いも出ます。返答の番号を付け忘れたときや間違えたときは、受け付けていないことも伝えます。グループの雑談には返しません。個人のトークでは、分からない文に必ず一覧を返します。どれも通数には数えられません。

管理画面 `https://<CORE_HOSTNAME>/admin/` には、Access で許可したメールアドレスでログインします。Access の標準の設定では、メールに届く確認コードを入力します。

## 更新

返答待ちの通知がないことを管理画面で確かめてから、`git pull` と `./install.sh core` を実行します。DB の移行は自動で行われます。

## バックアップと復元

- 管理画面の「設定と履歴を書き出す」で保存できます。宛先は暗号化され、端末の鍵は元に戻せない形 (ソルト付きのハッシュ) で入ります。
- 復元には、書き出したときと同じ `ENCRYPTION_KEY` が必要です。`.env` は別の安全な場所に控えてください。
- `.env` を失ったら、新しく作らずに控えた `ENCRYPTION_KEY` を戻してから `install.sh` を実行します。鍵が変わると登録済みの連絡先に届かなくなり、登録し直しが必要です。
- 復元しても過去の通知は送り直しません。返答待ちだった通知は終了になります。

## うまく動かないとき

| 症状 | 確かめること |
|---|---|
| 登録番号を送っても反応がない | Webhook が有効か、URL が正しいか。グループへの参加が許可されているか |
| 管理画面が 403 になる | `ACCESS_AUD` と `ACCESS_TEAM_DOMAIN`。Access の対象が `/admin` か |
| 端末が「つながりません」になる | 管理画面の履歴。LINE の失敗の番号が 429 なら、月の上限か送りすぎ |
| 配置の直後に「起動を確認できません」と出て、応答が 000 | DNS の反映待ち。`dig @1.1.1.1 ホスト名` で引けるなら、30 分ほど待って開き直す |
| `/healthz` が 403 になる | カスタムルールで止めている。`curl -H 'x-mimamori-check: 1'` で確かめる |
| `/healthz` が 500 になる | `.env` の値の形式。`RENOTIFY_SCHEDULE` は時刻の早い順に書く |
