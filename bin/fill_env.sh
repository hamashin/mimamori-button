#!/usr/bin/env bash
# .env に値を入れる。秘密の値は画面にも引数にも出さず、キーボードから受け取る。空のまま Enter なら変えない
#   bin/fill_env.sh [CORE_HOSTNAME=... ACCESS_TEAM_DOMAIN=... ACCESS_AUD=...]
set -euo pipefail
ENV_FILE="${ENV_FILE:-$(dirname "$0")/../.env}"
[ -f "$ENV_FILE" ] || { echo "エラー: .env がありません。先に ./install.sh core を実行してください" >&2; exit 1; }
umask 077

put() { # 項目 値
    local tmp
    tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
    K="$1" V="$2" awk '
        index($0, ENVIRON["K"] "=") == 1 { if (!found) print ENVIRON["K"] "=" ENVIRON["V"]; found = 1; next }
        { print }
        END { if (!found) print ENVIRON["K"] "=" ENVIRON["V"] }' "$ENV_FILE" > "$tmp"
    mv "$tmp" "$ENV_FILE"
}
ask() { # 項目 説明 形式
    local v
    while :; do
        printf '%s: ' "$2"
        IFS= read -rs v || { echo; echo "エラー: 入力が途中で終わりました" >&2; exit 1; }
        echo
        v="$(printf '%s' "$v" | tr -d '[:space:]')"
        [ -n "$v" ] || { echo "  変更なし"; return; }
        if [[ "$v" =~ $3 ]]; then put "$1" "$v"; echo "  保存しました (${#v} 文字)"; return; fi
        echo "  形式が違うようです (${#v} 文字)。もう一度貼ってください"
    done
}

# 秘密の項目を引数で渡すと履歴に残るため、受け付けない
for pair in "$@"; do
    case "$pair" in
        CORE_HOSTNAME=?*|ACCESS_TEAM_DOMAIN=?*|ACCESS_AUD=?*) ;;
        *) echo "エラー: 引数で渡せない項目です: ${pair%%=*}" >&2; exit 2 ;;
    esac
done
for pair in "$@"; do put "${pair%%=*}" "${pair#*=}"; done
ask LINE_CHANNEL_SECRET "LINE チャネルシークレット" '^[0-9a-f]{32}$'
ask LINE_CHANNEL_ACCESS_TOKEN "LINE チャネルアクセストークン (長期)" '^[A-Za-z0-9+/=]{100,}$'
ask ADMIN_WEBHOOK_URL "管理者への通知先の Webhook URL" '^https://[^/]+/.+$'
chmod 600 "$ENV_FILE"
echo "終わりました"
