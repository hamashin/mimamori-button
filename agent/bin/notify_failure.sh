#!/usr/bin/env bash
# 連携プログラムの異常終了と時間切れを、管理者へ知らせる。
#   systemd の ExecStopPost から: SERVICE_RESULT が success 以外のときだけ知らせる
#   install.sh から: 2 番目の引数に理由を渡す
set -u
what="${1:-不明}"
result="${2:-${SERVICE_RESULT:-success}}"
[ "$result" = success ] && exit 0
env_file="$(cd "$(dirname "$0")/../.." && pwd)/.env"
url="$(grep -E '^ADMIN_WEBHOOK_URL=' "$env_file" | tail -1 | cut -d= -f2-)"
message="見守りボタンの連携プログラムに異常があります: ${what} (${result})。LINE の通知は動いていますが、読み上げとバックアップが止まっているおそれがあります"
logger -t mimamori-agent -p daemon.err "$message" 2> /dev/null || true
echo "$message" >&2
[ -n "$url" ] || exit 0
# URL は秘密なので、コマンドの引数に出さない
printf '{"text":"%s"}' "$message" \
    | curl -fsS -m 15 -o /dev/null -H 'content-type: application/json' --data-binary @- -K <(printf 'url = "%s"\n' "$url") || true
