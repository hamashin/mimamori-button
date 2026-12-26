#!/usr/bin/env bash
# install.sh の試験。外部には接続せず、npm・npx・curl は代役に置き換える
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FAILED=0
ok() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; FAILED=1; fi; }

setup() { # 試験ごとに新しいフォルダーと代役を用意する
    W="$(mktemp -d)"
    mkdir -p "$W/core/src" "$W/bin" "$W/tmp"
    cp "$ROOT/install.sh" "$ROOT/.env.sample" "$W/"
    cp "$ROOT/core/src/config.ts" "$W/core/src/"
    printf '#!/bin/sh\nexit 0\n' > "$W/bin/npm"
    # 配置の代役: 渡された秘密のファイルの権限と項目名、引数を記録する
    cat > "$W/bin/npx" <<'STUB'
#!/bin/sh
case "$*" in *"wrangler deploy"*)
    echo "$*" > "$STUB_LOG/deploy.args"
    while [ $# -gt 0 ]; do [ "$1" = "--secrets-file" ] && f="$2"; shift; done
    ls -l "$f" | cut -c1-10 > "$STUB_LOG/secrets.mode"; cp "$f" "$STUB_LOG/secrets.json"
    exit "${STUB_DEPLOY_EXIT:-0}";;
esac
exit 0
STUB
    cat > "$W/bin/curl" <<'STUB'
#!/bin/sh
case "$*" in *healthz*) echo "${STUB_HEALTH:-200}";; *) echo "${STUB_ADMIN:-302}";; esac
STUB
    chmod +x "$W/bin/"*
}
run() { (cd "$W" && env PATH="$W/bin:$PATH" TMPDIR="$W/tmp" STUB_LOG="$W" VERIFY_TRIES=2 VERIFY_WAIT=0 "$@" ./install.sh core > "$W/out.txt" 2>&1); RC=$?; }
fill() { # 必須の項目を埋めた .env
    cat > "$W/.env" <<'ENV'
LINE_CHANNEL_ACCESS_TOKEN=tok$en"with'quotes=and=equals
LINE_CHANNEL_SECRET=line-secret-value
ADMIN_WEBHOOK_URL=https://hooks.example.com/T/B
ACCESS_TEAM_DOMAIN=team.example.com
ACCESS_AUD=aud-value
CORE_HOSTNAME=mimamori.example.com
LINE_QUOTA_WARN=99
ENV
    chmod 644 "$W/.env"
}
val() { grep "^$1=" "$W/.env" | cut -d= -f2-; }
mode() { ls -l "$1" | cut -c1-10; }

setup; run
ok ".env がなければ権限 600 で作る" '[ "$(mode "$W/.env")" = "-rw-------" ]'
ok "空の必須項目の名前を示して止まる" '[ $RC -ne 0 ] && grep -q LINE_CHANNEL_SECRET "$W/out.txt" && grep -q CORE_HOSTNAME "$W/out.txt"'
ok "必須項目がそろうまで配置しない" '[ ! -e "$W/deploy.args" ]'
ok "暗号鍵は 32 バイト" '[ "$(val ENCRYPTION_KEY | openssl base64 -d -A | wc -c | tr -d " ")" = 32 ]'
KEY1="$(val ENCRYPTION_KEY)"; run
ok "2 回目に暗号鍵が変わらない" '[ "$(val ENCRYPTION_KEY)" = "$KEY1" ]'
ok "2 回目に項目が重複しない" '[ -z "$(grep -oE "^[A-Z_]+=" "$W/.env" | sort | uniq -d)" ]'

setup; fill; cp "$W/.env" "$W/before"; run
ok "成功する" '[ $RC -eq 0 ]'
ok "既存の値を変えず、末尾に足すだけ" '[ "$(head -n "$(wc -l < "$W/before")" "$W/.env")" = "$(cat "$W/before")" ] && [ "$(val LINE_QUOTA_WARN)" = 99 ]'
ok "足りない項目を既定値で足す" '[ "$(val RETENTION_DAYS)" = 365 ]'
ok "既存の .env も権限 600 にする" '[ "$(mode "$W/.env")" = "-rw-------" ]'
ok "秘密の値を画面に出さない" '! grep -qF -e "tok\$en" -e line-secret-value -e "$(val ENCRYPTION_KEY)" "$W/out.txt" && ! grep -qF line-secret-value "$W/deploy.args"'
ok "記号を含む値がそのまま渡る" 'node -e "const s=JSON.parse(require(\"fs\").readFileSync(process.argv[1]));process.exit(s.LINE_CHANNEL_ACCESS_TOKEN===process.argv[2]&&s.LINE_QUOTA_WARN===\"99\"&&!(\"CORE_HOSTNAME\" in s)?0:1)" "$W/secrets.json" "$(val LINE_CHANNEL_ACCESS_TOKEN)"'
ok "一時ファイルは権限 600 で、終わったら残らない" '[ "$(cat "$W/secrets.mode")" = "-rw-------" ] && [ -z "$(ls -A "$W/tmp")" ]'
ok "指定したホスト名に配置する" 'grep -q -- "--domain mimamori.example.com" "$W/deploy.args"'

for bad in LINE_QUOTA_WARN= RENOTIFY_SCHEDULE=3:x ENCRYPTION_KEY=c2hvcnQ=; do
    setup; fill; sed -i.bak "/^${bad%%=*}=/d" "$W/.env"; echo "$bad" >> "$W/.env"; run
    ok "不正な ${bad%%=*} は、項目名を示して配置の前に止まる" '[ $RC -ne 0 ] && [ ! -e "$W/deploy.args" ] && grep -q "${bad%%=*}" "$W/out.txt"'
done

setup; fill; run STUB_DEPLOY_EXIT=1
ok "配置に失敗したら失敗で終わり、一時ファイルも残らない" '[ $RC -ne 0 ] && [ -z "$(ls -A "$W/tmp")" ]'
setup; fill; run STUB_HEALTH=500
ok "起動していなければ失敗で終わる" '[ $RC -ne 0 ] && grep -q healthz "$W/out.txt"'
setup; fill; run STUB_ADMIN=200
ok "管理画面が誰にでも開くなら失敗で終わる" '[ $RC -ne 0 ] && grep -q Access "$W/out.txt"'
setup; fill; printf 'LAST=no-newline' >> "$W/.env"; run
ok "末尾に改行がない .env でも壊さない" '[ "$(val LAST)" = "no-newline" ] && [ "$(val RETENTION_DAYS)" = 365 ]'
exit $FAILED
