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
| 毎日の点検 | `node simulator/m5.mjs check` |

未送信の通知は `~/.local/state/mimamori-simulator/pending.json` に残り、次の起動時に送ります。
