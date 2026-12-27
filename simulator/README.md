# 仮想 M5

M5StickS3 がなくても、パソコンから同じ手順で通知を送れます。Node.js 22.19 以上だけで動きます。

## アカウントなしで試す

LINE や Cloudflare の契約は不要です。LINE の代わりに、送られた内容が画面に出ます。

```bash
cd core && npm ci && npm run demo          # 1 つ目の画面。管理画面は http://localhost:8787/admin/
```

```bash
export MIMAMORI_URL=http://localhost:8787  # 2 つ目の画面
export MIMAMORI_BEARER=$(curl -s -X POST localhost:8787/demo/setup | node -pe 'JSON.parse(require("fs").readFileSync(0)).bearer')
node simulator/m5.mjs press                # ボタンを押す
```

返答をまねるには、3 つ目の画面で次を実行します。番号は管理画面の履歴に出ます。

```bash
curl -X POST localhost:8787/demo/reply -d '{"label":"向かいます","number":1}'
```

## 操作

| 実機 | 仮想 M5 |
|---|---|
| 大きいボタンを 1 回押す | `node simulator/m5.mjs press` |
| カウントダウン中に 2 秒長押し (取り消し) | `c` と Enter |
| 送信後にもう一度押す (再通知) | Enter |
| 訓練モード | `node simulator/m5.mjs press --drill` |
| 1 時間ごとの点検 | `node simulator/m5.mjs check` |

## 仮想の発信スマホ

電話をかけるスマホの代わりに、かける相手と結果を画面に出します。本当の電話はかけません。
準備で使う鍵は、上の `/demo/setup` が返す `caller` です。もう一度実行すると端末が増えるので、両方の鍵を 1 回で控えます。

```bash
curl -s -X POST localhost:8787/demo/setup > /tmp/demo.json   # M5 と発信スマホの鍵
export MIMAMORI_URL=http://localhost:8787
export MIMAMORI_BEARER=$(node -pe 'JSON.parse(require("fs").readFileSync("/tmp/demo.json")).caller')
node simulator/caller.mjs no-answer   # 誰も出ない。answer = 相手が出る、fail = 発信に失敗する
```

デモでは、ボタンを押してから 1 分で電話をかけ始めます (本番の既定は 3 分)。

未送信の通知は `~/.local/state/mimamori-simulator/pending.json` に残り、次の起動時に送ります。
