#!/usr/bin/env bash
# 見守りボタンの導入と更新。何度実行してもよい。
#   ./install.sh core    Cloudflare にコアシステムを配置する
#   ./install.sh agent   ホームラボの連携プログラムを動かす (任意。podman と systemd のある Linux で、root として)
#   ./install.sh firmware [setup]   USB でつないだ M5 にプログラムと設定を書き込む (setup だけなら設定のみ)
#   ./install.sh android [setup]    USB でつないだ発信スマホにアプリと設定を入れる (任意。setup だけなら設定のみ)
# 設定は .env。既存の値は変えず、足りない項目だけを足す。
set -euo pipefail
cd "$(dirname "$0")"

ENV_FILE=.env
SAMPLE_FILE=.env.sample
CORE_REQUIRED=(LINE_CHANNEL_ACCESS_TOKEN LINE_CHANNEL_SECRET ENCRYPTION_KEY ADMIN_WEBHOOK_URL ACCESS_TEAM_DOMAIN ACCESS_AUD CORE_HOSTNAME)
AGENT_REQUIRED=(CORE_HOSTNAME ADMIN_WEBHOOK_URL AGENT_BEARER)
AGENT_IMAGE=localhost/mimamori-agent:latest
UNIT_DIR="${UNIT_DIR:-/etc/containers/systemd}"
NODE_MIN=22.19.0
VERIFY_TRIES="${VERIFY_TRIES:-10}"
VERIFY_WAIT="${VERIFY_WAIT:-3}"
SECRETS_FILE=""

die() { echo "エラー: $*" >&2; exit 1; }
cleanup() { if [ -n "$SECRETS_FILE" ]; then rm -f "$SECRETS_FILE"; fi; }
trap cleanup EXIT
trap 'exit 1' INT TERM

value() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }

# .env を作るか、足りない項目だけを足す。値は表示しない
prepare_env() {
    umask 077
    if [ ! -e "$ENV_FILE" ]; then
        cp "$SAMPLE_FILE" "$ENV_FILE"
        echo ".env を作りました"
    fi
    chmod 600 "$ENV_FILE"
    if [ -s "$ENV_FILE" ] && [ -n "$(tail -c 1 "$ENV_FILE")" ]; then echo >> "$ENV_FILE"; fi
    local line key
    while IFS= read -r line; do
        [[ "$line" =~ ^([A-Z_]+)= ]] || continue
        key="${BASH_REMATCH[1]}"
        grep -qE "^${key}=" "$ENV_FILE" || { printf '%s\n' "$line" >> "$ENV_FILE"; echo ".env に ${key} を足しました"; }
    done < "$SAMPLE_FILE"
}

prepare_key() {
    if [ -z "$(value ENCRYPTION_KEY)" ]; then
        # 空の行を残すと項目が重複するので、その行だけを置き換える
        local tmp
        tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
        ENCRYPTION_KEY_NEW="$(openssl rand -base64 32)" awk '/^ENCRYPTION_KEY=/ { print "ENCRYPTION_KEY=" ENVIRON["ENCRYPTION_KEY_NEW"]; next } { print }' "$ENV_FILE" > "$tmp"
        mv "$tmp" "$ENV_FILE"
        echo "暗号鍵を作りました。失うと連絡先を復元できないので、.env を安全な場所に控えてください"
    fi
}

check_required() { # 説明の場所 項目...
    local guide="$1" key missing=()
    shift
    for key in "$@"; do [ -n "$(value "$key")" ] || missing+=("$key"); done
    [ ${#missing[@]} -eq 0 ] || die ".env の次の項目が空です: ${missing[*]} (説明は ${guide})"
}

# コアと同じ検査を配置の前に行う。項目名だけを出し、値は出さない
check_values() {
    local bad
    bad="$(node --input-type=module -e '
        import { readFileSync } from "node:fs";
        import { pathToFileURL } from "node:url";
        const { configProblems } = await import(pathToFileURL("core/src/config.ts").href);
        const env = Object.fromEntries(readFileSync(process.argv[1], "utf8").split(/\r?\n/).map((l) => /^([A-Z_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
        console.log(configProblems(env).join(" "));
    ' "$ENV_FILE")" || die "設定を検査できません"
    [ -z "$bad" ] || die ".env の次の項目の値が正しくありません: ${bad} (書き方は .env.sample)"
}

# 応答の番号が期待どおりになるまで待つ。DNS や証明書の反映に時間がかかることがある
# x-mimamori-check は、Cloudflare の入口の規則 (docs/setup-core.md) を通すための印。秘密ではない
expect_status() { # URL 正規表現
    local i code=""
    for ((i = 0; i < VERIFY_TRIES; i++)); do
        code="$(curl -s -o /dev/null -m 10 -H "x-mimamori-check: 1" -w '%{http_code}' "$1" || true)"
        [[ "$code" =~ $2 ]] && return 0
        [ "$VERIFY_WAIT" = 0 ] || sleep "$VERIFY_WAIT"
    done
    echo "$1 の応答: ${code:-なし}" >&2
    return 1
}

install_core() {
    command -v node > /dev/null || die "Node.js ${NODE_MIN} 以上を入れてください"
    node -e 'const [a,b]=[process.versions.node,process.argv[1]].map(v=>v.split(".").map(Number));process.exit(a[0]>b[0]||(a[0]===b[0]&&a[1]>=b[1])?0:1)' "$NODE_MIN" \
        || die "Node.js ${NODE_MIN} 以上が必要です"
    prepare_env
    prepare_key
    check_required docs/setup-core.md "${CORE_REQUIRED[@]}"
    check_values

    echo "部品を入れて、試験を行います"
    (cd core && npm ci --no-fund --no-audit && npm run --silent typecheck && npm test --silent)

    # コアが使う項目だけを渡す。.env をそのまま渡すと、値の中の $ が展開されてしまう
    SECRETS_FILE="$(mktemp "${TMPDIR:-/tmp}/mimamori-secrets.XXXXXX")"
    chmod 600 "$SECRETS_FILE"
    node -e '
        const fs = require("fs");
        const read = (f) => Object.fromEntries(fs.readFileSync(f, "utf8").split(/\r?\n/).map((l) => /^([A-Z_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
        const [env, sample] = [read(process.argv[1]), read(process.argv[2])];
        fs.writeFileSync(process.argv[3], JSON.stringify(Object.fromEntries(Object.keys(sample).filter((k) => k !== "CORE_HOSTNAME" && (k === "AGENT_SILENT_MINUTES" || !k.startsWith("AGENT_"))).map((k) => [k, env[k]]))));
    ' "$ENV_FILE" "$SAMPLE_FILE" "$SECRETS_FILE"

    local host
    host="$(value CORE_HOSTNAME)"
    echo "Cloudflare に配置します: ${host}"
    (cd core && npx wrangler deploy --secrets-file "$SECRETS_FILE" --domain "$host") || die "配置に失敗しました"
    cleanup

    expect_status "https://${host}/healthz" '^200$' || die "起動を確認できません (/healthz)。.env の値を確かめてください"
    expect_status "https://${host}/admin/" '^(302|403)$' || die "管理画面が保護されていません。Cloudflare Access の設定を確かめてください"
    echo "完了しました。管理画面: https://${host}/admin/"
    echo "LINE の Webhook URL: https://${host}/line/webhook"
}

install_agent() {
    [ "$(id -u)" = 0 ] || die "root で実行してください"
    command -v podman > /dev/null || die "podman を入れてください"
    command -v systemctl > /dev/null || die "systemd のある Linux で実行してください"
    prepare_env
    check_required docs/setup-agent.md "${AGENT_REQUIRED[@]}"
    [[ "$(value AGENT_BEARER)" =~ ^agt_[A-Za-z0-9_-]{12}\.[A-Za-z0-9_-]{43}$ ]] \
        || die ".env の AGENT_BEARER が連携の鍵ではありません。管理画面の「ホームラボを追加」で出る、agt_ で始まる 60 文字を書いてください"
    [ -z "$(value AGENT_SAY_URL)" ] || check_required docs/setup-agent.md AGENT_SAY_TOKEN

    local limit rc=0 unit="$UNIT_DIR/mimamori-agent.container"
    limit="$(value AGENT_TIMEOUT_SECONDS)"
    [[ "$limit" =~ ^[1-9][0-9]*$ ]] || die ".env の AGENT_TIMEOUT_SECONDS が正しくありません"
    echo "イメージを作ります (上限 ${limit} 秒)"
    timeout "$limit" podman build -q --network host -t "$AGENT_IMAGE" agent > /dev/null || rc=$?
    if [ "$rc" = 124 ]; then agent/bin/notify_failure.sh "イメージの作成" "時間切れ"; fi
    [ "$rc" = 0 ] || die "イメージを作れませんでした"

    mkdir -p "$UNIT_DIR"
    (umask 077 && mkdir -p data)
    sed -e "s|@IMAGE@|${AGENT_IMAGE}|" -e "s|@ENV_FILE@|${PWD}/${ENV_FILE}|" -e "s|@DATA_DIR@|${PWD}/data|" \
        -e "s|@TIMEOUT@|${limit}|" -e "s|@DIR@|${PWD}|" agent/quadlet/mimamori-agent.container.in > "$unit"
    chmod 644 "$unit"
    systemctl daemon-reload
    systemctl restart mimamori-agent.service

    local i
    for ((i = 0; i < VERIFY_TRIES; i++)); do
        if podman exec mimamori-agent python -m mimamori_agent.healthcheck > /dev/null 2>&1; then
            podman exec mimamori-agent python -m mimamori_agent.main --check \
                || die "起動しましたが、コアにつながりません。.env の AGENT_BEARER と CORE_HOSTNAME を確かめてください"
            echo "動いています。管理画面の「ホームラボ・控え」に接続の時刻が出ることを確かめてください"
            return
        fi
        sleep "$VERIFY_WAIT"
    done
    die "起動を確認できません。journalctl -u mimamori-agent を確かめてください"
}

install_firmware() {
    command -v python3 > /dev/null || die "Python 3 を入れてください"
    local bin=firmware/.venv/bin
    [ -x "$bin/pio" ] || { python3 -m venv firmware/.venv && "$bin/pip" install -q platformio==6.2.0 pyserial==3.5 intelhex==2.3.0; } || die "開発用の部品を入れられませんでした"
    if [ "${1:-}" != setup ]; then
        "$bin/pio" run -d firmware -t upload || die "書き込めませんでした"
        sleep 5 # M5 の再起動を待つ
    fi
    "$bin/python" firmware/setup.py
}

# 発信スマホのアプリを作り、USB でつないだスマホに入れる
install_android() {
    command -v adb > /dev/null || die "adb を入れてください (説明は docs/setup-phone.md)"
    local home="${ANDROID_HOME:-$HOME/Library/Android/sdk}" pkg=io.github.mimamori.caller state api host key
    if [ "${1:-}" != setup ]; then
        [ -d "$home/licenses" ] || die "Android SDK がありません。場所を ANDROID_HOME で指定してください (説明は docs/setup-phone.md)"
        # Homebrew の Java は、場所を教えないと見つからない
        local java="${JAVA_HOME:-}" brew_java=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
        if [ -z "$java" ] && [ -d "$brew_java" ]; then java="$brew_java"; fi
        (cd android && JAVA_HOME="$java" ANDROID_HOME="$home" ./gradlew -q testDebugUnitTest assembleRelease) || die "アプリを作れませんでした"
    fi
    state="$(adb get-state 2>&1 || true)"
    [ "$state" = device ] || die "スマホを確認できません。USB デバッグを有効にして 1 台だけつなぎ、スマホに出る確認で許可してください"
    if [ "${1:-}" != setup ]; then
        adb install -r android/app/build/outputs/apk/release/app-release.apk > /dev/null || die "スマホに入れられませんでした"
    fi

    # スマホの画面で許可する代わりに、必要な権限だけを付ける
    api="$(adb shell -n getprop ro.build.version.sdk | tr -d '\r')"
    adb shell -n pm grant "$pkg" android.permission.CALL_PHONE
    adb shell -n pm grant "$pkg" android.permission.READ_PHONE_STATE
    if [ "$api" -ge 33 ]; then adb shell -n pm grant "$pkg" android.permission.POST_NOTIFICATIONS; fi
    if [ "$api" -ge 29 ]; then adb shell -n cmd role add-role-holder android.app.role.DIALER "$pkg"; fi
    adb shell -n dumpsys deviceidle whitelist "+$pkg" > /dev/null
    adb shell -n am start -n "$pkg/.MainActivity" > /dev/null

    read -r -p "コアのホスト名 (例 mimamori.example.com。空なら変えない): " host
    if [ -n "$host" ]; then
        read -r -s -p "発信スマホの鍵 (cal_ で始まる。入力しても表示されません): " key; echo
        [[ "$host" =~ ^[A-Za-z0-9.-]+$ && "$key" =~ ^cal_[A-Za-z0-9_-]{12}\.[A-Za-z0-9_-]{43}$ ]] || die "ホスト名か鍵の形が違います"
        # 他の利用者に見えないように、引数ではなく標準入力で渡す
        printf '{"host":"%s","bearer":"%s"}' "$host" "$key" | adb shell content write --uri "content://$pkg.setup/"
    fi

    local i out=""
    for ((i = 0; i < VERIFY_TRIES; i++)); do
        out="$(adb shell -n content query --uri "content://$pkg.setup/" 2>/dev/null || true)"
        if [[ "$out" == *"condition=WAITING"* ]]; then
            echo "つながりました。設定が終わったら、スマホの USB デバッグを切ってください"
            return
        fi
        [ "$VERIFY_WAIT" = 0 ] || sleep "$VERIFY_WAIT"
    done
    die "コアにつながりません。スマホの画面に出ている内容を確かめてください (${out##*condition=})"
}

case "${1:-}" in
    core) install_core ;;
    agent) install_agent ;;
    firmware) install_firmware "${2:-}" ;;
    android) install_android "${2:-}" ;;
    *) echo "使い方: ./install.sh core | agent | firmware [setup] | android [setup]" >&2; exit 2 ;;
esac
