#!/usr/bin/env bash
# 見守りボタンの導入と更新。何度実行してもよい。
#   ./install.sh core    Cloudflare にコアシステムを配置する
# 設定は .env。既存の値は変えず、足りない項目だけを足す。
set -euo pipefail
cd "$(dirname "$0")"

ENV_FILE=.env
SAMPLE_FILE=.env.sample
REQUIRED=(LINE_CHANNEL_ACCESS_TOKEN LINE_CHANNEL_SECRET ENCRYPTION_KEY ADMIN_WEBHOOK_URL ACCESS_TEAM_DOMAIN ACCESS_AUD CORE_HOSTNAME)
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
    if [ -z "$(value ENCRYPTION_KEY)" ]; then
        # 空の行を残すと項目が重複するので、その行だけを置き換える
        local tmp
        tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
        ENCRYPTION_KEY_NEW="$(openssl rand -base64 32)" awk '/^ENCRYPTION_KEY=/ { print "ENCRYPTION_KEY=" ENVIRON["ENCRYPTION_KEY_NEW"]; next } { print }' "$ENV_FILE" > "$tmp"
        mv "$tmp" "$ENV_FILE"
        echo "暗号鍵を作りました。失うと連絡先を復元できないので、.env を安全な場所に控えてください"
    fi
}

check_required() {
    local key missing=()
    for key in "${REQUIRED[@]}"; do [ -n "$(value "$key")" ] || missing+=("$key"); done
    [ ${#missing[@]} -eq 0 ] || die ".env の次の項目が空です: ${missing[*]} (説明は docs/setup-core.md)"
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
expect_status() { # URL 正規表現
    local i code=""
    for ((i = 0; i < VERIFY_TRIES; i++)); do
        code="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$1" || true)"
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
    check_required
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
        fs.writeFileSync(process.argv[3], JSON.stringify(Object.fromEntries(Object.keys(sample).filter((k) => k !== "CORE_HOSTNAME").map((k) => [k, env[k]]))));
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

case "${1:-}" in
    core) install_core ;;
    *) echo "使い方: ./install.sh core" >&2; exit 2 ;;
esac
