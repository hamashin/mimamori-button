# 外部連携 (任意)

ボタンが押されたとき、返答があったとき、対応済みになったときに、登録した API を呼びます。照明を点ける、別のチャットへ流す、自作のシステムに記録する、といった使い方ができます。登録しなければ動きません。

> 外部連携は LINE や電話の代わりではありません。緊急の連絡先は、必ず LINE で登録してください。

## 費用と上限

- Cloudflare から外部を呼ぶ通信に、回数やデータ量の料金はかかりません。コアと同じ無料枠の中で動きます。
- 上限は、このシステムを構築する人の環境で決まります。Cloudflare の無料枠と、連携先のサービスの回数制限や料金は、構築する人が確かめてください。
- コア側の上限は `.env` で変えられます。変えた後は `./install.sh core` を実行します。

| 項目 | 既定 | 意味 |
|---|---|---|
| `HOOK_MAX` | 10 | 登録できる連携先の数 |
| `HOOK_RETRY_MINUTES` | 10 | 失敗したときに送り直す時間 (分) |
| `HOOK_TIMEOUT_SECONDS` | 10 | 応答を待つ時間 (秒) |

## 登録する

1. 管理画面の「外部連携」で「連携先を追加」を押し、名前、呼ぶとき、URL を入れる。
2. 表示された署名の鍵を控える。1 回しか表示しません。署名を確かめない連携先では不要です。
3. 「試す」で届くことを確かめる。**照明やサイレンにつないでいると、実際に動くことがあります。**
4. 「端末」の「連携」で、使う端末を選ぶ。選ぶまでは呼びません。
5. 「訓練」を送り、一通りの流れを確かめる。

URL は https だけです。URL、ヘッダーの値、本文、署名の鍵は暗号化して保存し、後から画面には出しません。

## 標準の内容

`POST` で次の JSON を送ります。

```json
{
  "type": "pressed",
  "event_id": "5f0c1c1e-0000-4000-8000-000000000000",
  "number": 12,
  "drill": false,
  "pressed_at": "2026-12-26T21:14:00+09:00",
  "time_estimated": false,
  "occurred_at": "2026-12-26T21:14:05+09:00",
  "text": "【緊急】「実家の居間」のボタンが押されました (12月26日(土) 21:14)",
  "reply": null,
  "device": { "id": "dev_xxxx", "name": "実家の居間" }
}
```

| 項目 | 意味 |
|---|---|
| `type` | `pressed` 押された、`replied` 返答があった、`closed` 対応済みになった、`test` 管理画面からの試し |
| `drill` | 訓練と試しでは `true`。**サイレンなどを動かす前に、必ず確かめてください** |
| `time_estimated` | 押した時刻が分からず、受け付けた時刻で代用したとき `true` |
| `reply` | 返答の内容 (「向かいます」など)。`replied` 以外は `null` |

返答した人の名前は、標準の内容には入れません。訓練が 30 分で自動的に終わったときも `closed` を送ります。返答待ちの間にもう一度ボタンが押されても、`pressed` は最初の 1 回だけです。

## 相手の API に合わせる

「送る内容」で「自分で書く」を選ぶと、本文を決められます。使える項目は次のとおりです。

`{{type}}` `{{event_id}}` `{{number}}` `{{device_id}}` `{{device}}` `{{drill}}` `{{pressed_at}}` `{{time_estimated}}` `{{occurred_at}}` `{{text}}` `{{reply}}` `{{reply_name}}`

- JSON では、文字の項目を `"` で囲みます。中の引用符や改行は自動で変換します。例: `{"message": "{{text}}", "training": {{drill}}}`
- `Content-Type: application/x-www-form-urlencoded` をヘッダーに書くと、URL 用に変換して埋め込みます。例: `message={{text}}`
- `{{reply_name}}` には返答した人の LINE の名前が入ります。相手のサービスに渡してよいかを考えてから使ってください。
- `GET` では本文を送りません。

| 連携先 | 設定 |
|---|---|
| Slack の Incoming Webhook | 「Slack 向け」を選ぶ |
| Discord の Webhook | 「Discord 向け」を選ぶ |
| Home Assistant | Webhook トリガーの URL に標準の JSON を送り、`trigger.json.type` や `trigger.json.drill` で分ける |

## 家の中の機器につなぐ

コアは Cloudflare にあるため、`192.168.x.x` や `.local` の機器は直接呼べません。Cloudflare Tunnel で名前を付けて公開すると、ルーターのポートを開けずに呼べます。

1. 家の中で動く `cloudflared` に、連携先のホスト名 (例: `hook.example.com`) を登録する。**公開は必要なパスだけにします。**
2. そのホスト名に、Cloudflare Access のアプリケーションを作る。作らないと、誰でも呼べる状態になります。
3. Access の「サービストークン」を発行し、アプリケーションに、動作が「Service Auth」のポリシーを作って、そのトークンを許可する。
4. 管理画面で連携先を追加し、ヘッダーに次の 2 行を書く。

```text
CF-Access-Client-Id: 発行された Client ID
CF-Access-Client-Secret: 発行された Client Secret
```

「試す」で `HTTP 302` や `HTTP 403` になるときは、ポリシーの動作が Service Auth か、トークンの期限が切れていないかを確かめてください。期限が切れると、その日から届かなくなります。

自宅の回線やトンネルが止まると、この連携だけが届きません。LINE の通知は Cloudflare から直接送るので影響を受けません。

## 本物の知らせか確かめる

次のヘッダーを付けます。

| ヘッダー | 内容 |
|---|---|
| `X-Mimamori-Id` | 知らせごとの番号。送り直しても同じ |
| `X-Mimamori-Timestamp` | 送った時刻 (UNIX 秒) |
| `X-Mimamori-Signature` | `sha256=` に続けて、「時刻.本文」の HMAC-SHA256 (16 進数) |

```python
import hashlib, hmac, time

def is_genuine(secret: str, headers, body: bytes) -> bool:
    stamp = headers["X-Mimamori-Timestamp"]
    expected = hmac.new(secret.encode(), stamp.encode() + b"." + body, hashlib.sha256).hexdigest()
    fresh = abs(time.time() - int(stamp)) < 300
    return fresh and hmac.compare_digest(f"sha256={expected}", headers["X-Mimamori-Signature"])
```

受け取ったら、すぐに 200 番台を返してください。応答が遅いと届かなかったとみなし、送り直します。同じ `X-Mimamori-Id` は 1 回だけ処理してください。

## 失敗したとき

- 接続できない、応答がない、`408`・`429`・`5xx` のときは、間隔を空けながら約 10 分間送り直します。
- そのほかの `4xx` と転送 (`3xx`) は、設定の誤りとみなして送り直しません。
- 諦めたら管理者へ知らせます。結果は管理画面の「履歴」でも見られます。
- 同じ通知の知らせは順番に送ります。「押された」が残っている間、「対応済み」は待ちます。
