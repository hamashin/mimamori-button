# 見守りボタン

離れて暮らす親が M5StickS3 のボタンを 1 つ押すと、親族の LINE に通知が届きます。親族が返答すると、「太郎さんが向かいます」とボタンの画面に出ます。

> **119 番や警備会社の代わりにはなりません。** 停電、回線、LINE、Cloudflare の障害で届かないことがあります。命に関わるときは、必ず電話を使ってください。

[![紹介動画を再生する](docs/images/intro.jpg)](docs/images/intro.mp4)

画像を押すと、紹介動画 (72 秒、音なし、字幕つき) を見られます。実機の動きだけを見るには、次をご覧ください。

![ボタンを押してから、家族の返事が画面に出て、終わるまで](docs/images/demo.gif)

実機を撮影し、待ち時間を早送りにしたものです。名前は隠し、LINE の画面はイメージに差し替えています ([音のない動画 (MP4)](docs/images/demo.mp4)、[画面の一覧](docs/screens.md))。

- [使い方ガイド (PDF)](docs/user-guide/mimamori-user-guide.pdf): ボタンを使う人と家族に渡す冊子。最後のページは貼り紙 (元は `docs/user-guide/guide.html`、作り直しは `docs/user-guide/build.sh`)
- [説明資料](docs/overview.md): 使い方、家族がすること、注意、費用。使うか考えている人と、通知を受け取る家族向け
- [画面の一覧](docs/screens.md): M5 と管理画面
- [よくある質問](docs/faq.md): 使い方、Wi-Fi、つながらないとき、電話での呼び出し
- [新規設定ガイド](docs/planning-guide.md): 決めることの一覧、作業の流れ、設置の日の手順、印刷用のチェックリスト

## しくみ

```mermaid
flowchart LR
  M["親の家<br/>M5StickS3 のボタン"]
  C["コアシステム<br/>Cloudflare 無料枠"]
  L["親族の<br/>LINE グループ"]
  K["管理者<br/>Slack など"]
  H["自宅サーバー (任意)<br/>監視・バックアップ"]
  M -- "1. ボタンを押す" --> C
  C -- "2. 緊急の通知<br/>返答がなければ再通知" --> L
  L -- "3. 「向かいます」と返答" --> C
  C -- "4. 返答を画面に表示" --> M
  C -. "点検が届かないなどの異常" .-> K
  H -. "動いているか確かめ、控えを取る" .-> C
```

使う家庭ごとに、自分の Cloudflare と LINE 公式アカウントを用意して導入します。連絡先と履歴は自分のアカウントの中だけに置かれ、ほかの家庭と無料枠を分け合うこともありません。

細かい構成図と、障害のときの動きは[設計書](docs/superpowers/specs/2026-12-26-mimamori-button-design.md#4-構成)にあります。

## できること

- 端末ごとに通知先を分けられます。親と義親で別の LINE グループに送れます。
- 返答がなければ 3・6・9 分に再通知し、10 分で予備の連絡先にも送ります。
- 返答が「確認しました」だけなら、15 分後に「対応できましたか」と尋ねます。
- **使っていない Android スマホと、通話のできる SIM があれば、電話でも呼び出せます (任意)。** 3 分返答がないと、家族へ順番に電話をかけ、LINE で返答すると止まります。手順は [電話での呼び出し](docs/setup-phone.md) にあります。
- 誰かが返答するたびに、同じグループに対応状況を流します。
- 端末を 1 時間ごとに点検し、3 時間届かないときや電池が減ったときは、管理者に知らせます。
- LINE グループで「状態」と送ると、そのグループに通知する端末の、最後の点検の結果を答えます。「ヘルプ」と送ると、使える言葉の一覧を返します。
- 訓練モードで、本番と同じ流れを試せます。
- 本体は Cloudflare の無料枠だけで動く設計です。自宅サーバーは不要です。

## 使う前に知っておくこと

- **LINE グループの発言は、すべてこのシステムに届きます。** 返答の文を見分けるためで、関係のない発言は保存しません。グループの全員に伝えてから招待してください。気になる場合は、通知専用のグループを作ってください。
- **M5 をなくしたら、** 管理画面でその端末の「使う」を外し、家の Wi-Fi のパスワードを変えてください。中の Wi-Fi のパスワードと鍵は、手にした人が読み取れます。
- **無料枠を使い切ると、午前 9 時まで緊急通知を受け付けられません。** 大量のアクセスを受けた場合も同じです。鍵のないアクセスを入口で止める規則を [手順書](docs/setup-core.md) に用意しています。心配な場合は、1 日の上限がない有料プラン (月 5 ドルから) を使ってください。

## 今の状態

| 部分 | 状態 |
|---|---|
| コアシステム (`core/`) と管理画面 | 動作します |
| 仮想 M5 (`simulator/`) | 動作します |
| M5StickS3 のプログラム (`firmware/`) | 実機で、書き込み、通知、返答の表示、スマホからの Wi-Fi 設定を確認。長時間の動作は未確認 |
| 自宅サーバーとの連携 (`agent/`、任意): 監視、バックアップ。参考例として、スタックちゃんでの読み上げ | 動作します |
| 電話での呼び出し ([手順](docs/setup-phone.md)) | コア、管理画面、発信スマホのアプリは動作します。長時間の放置は未確認 |
| 外部連携 ([手順](docs/setup-hooks.md)、[API 仕様書](docs/hooks-api.md)、任意): 押されたときなどに、好きな API を呼ぶ | 手元で動作を確認。本番の Cloudflare からは未確認 |
| SMS | 調査中です |

## 試す

LINE や Cloudflare の契約がなくても、パソコンだけで動かせます。手順は [simulator/README.md](simulator/README.md) にあります。

## 導入する

[docs/setup-core.md](docs/setup-core.md) の手順で用意してから、次を実行します。更新も同じです。

```bash
./install.sh core
```

導入を AI に手伝わせるときは、[docs/setup-with-ai.md](docs/setup-with-ai.md) を読ませてください。Cloudflare と LINE のアカウント作成から案内します。

M5StickS3 への書き込みは [docs/setup-firmware.md](docs/setup-firmware.md) にあります。

自宅のサーバーで監視やバックアップを使う場合は、[docs/setup-agent.md](docs/setup-agent.md) に進んでください。

必要な環境 (Cloudflare、LINE、連携先のサービスなど) は、構築する人が自分で用意します。無料枠や API の回数の上限も、その環境のものに従います。

## 文書

- [設計書](docs/superpowers/specs/2026-12-26-mimamori-button-design.md): 仕様、構成図、障害ごとの動き
- [コアシステムの実装計画と API](docs/superpowers/plans/2026-12-26-01-core.md)

## 開発

```bash
cd core && npm ci && npm run typecheck && npm test   # コアの試験
node --test simulator/                               # 仮想 M5 と仮想の発信スマホの試験
(cd agent && python3 -m unittest)                     # 連携プログラムの試験
firmware/test/run.sh                                 # M5 のボタン操作と点検の試験
python3 firmware/test/test_setup.py                  # M5 の初期設定の試験
node --test firmware/test/                           # Wi-Fi 設定ページの試験
(cd android && ./gradlew testDebugUnitTest lintRelease)  # 発信スマホのアプリの試験と検査
bash tests/install_test.sh                           # install.sh の試験
```

## ライセンス

[MIT](LICENSE)
