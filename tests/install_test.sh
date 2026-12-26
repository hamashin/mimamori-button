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

setup; fill; SECRET="$(printf 'a%.0s' {1..32})"; TOKEN="$(printf 'B/%.0s' {1..80})="
fill_env() { ENV_FILE="$W/.env" "$ROOT/bin/fill_env.sh" "$@" > "$W/out.txt" 2>&1; RC=$?; }
fill_env CORE_HOSTNAME=new.example.com < <(printf '%s\n' short "$SECRET" "$TOKEN" "")
ok "fill_env: 値を保存し、形式の違う値は聞き直す" '[ $RC -eq 0 ] && [ "$(val LINE_CHANNEL_SECRET)" = "$SECRET" ] && [ "$(val LINE_CHANNEL_ACCESS_TOKEN)" = "$TOKEN" ] && [ "$(val CORE_HOSTNAME)" = new.example.com ]'
ok "fill_env: 空のまま Enter なら変えない" '[ "$(val ADMIN_WEBHOOK_URL)" = https://hooks.example.com/T/B ]'
ok "fill_env: 値を表示せず、権限を 600 にする" '! grep -qE "$SECRET|$TOKEN" "$W/out.txt" && [ "$(mode "$W/.env")" = "-rw-------" ]'
fill_env LINE_CHANNEL_SECRET=x < /dev/null
ok "fill_env: 秘密の項目は引数で受け付けない" '[ $RC -eq 2 ] && [ "$(val LINE_CHANNEL_SECRET)" = "$SECRET" ]'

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
# ---- ./install.sh agent ----
setup_agent() {
    setup; fill
    mkdir -p "$W/agent/quadlet" "$W/units"
    cp "$ROOT/agent/quadlet/mimamori-agent.container.in" "$W/agent/quadlet/"
    mkdir -p "$W/agent/bin"; printf '#!/bin/sh\necho "$2" > "$STUB_LOG/notified"\n' > "$W/agent/bin/notify_failure.sh"
    chmod +x "$W/agent/bin/notify_failure.sh"
    echo "AGENT_BEARER=agt_abcdefghijkl.agent-secret$(printf 'x%.0s' {1..31})" >> "$W/.env"
    printf '#!/bin/sh\necho 0\n' > "$W/bin/id"
    printf '#!/bin/sh\necho "$*" >> "$STUB_LOG/systemctl.log"\n' > "$W/bin/systemctl"
    printf '#!/bin/sh\necho "$*" >> "$STUB_LOG/podman.log"\ncase "$*" in *--check*) exit "${STUB_CHECK:-0}";; exec*) exit "${STUB_HEALTHY:-0}";; esac\n' > "$W/bin/podman"
    printf '#!/bin/sh\nshift\n"$@"\nrc=$?\n[ -z "$STUB_TIMEOUT" ] || exit 124\nexit $rc\n' > "$W/bin/timeout"
    chmod +x "$W/bin/"*
}
run_agent() { (cd "$W" && env PATH="$W/bin:$PATH" STUB_LOG="$W" STUB_TIMEOUT= UNIT_DIR="$W/units" VERIFY_TRIES=2 VERIFY_WAIT=0 "$@" ./install.sh agent > "$W/out.txt" 2>&1); RC=$?; }

setup_agent; sed -i.bak '/^AGENT_BEARER=/d' "$W/.env"; run_agent
ok "連携: 鍵がなければ、項目名を示して止まる" '[ $RC -ne 0 ] && grep -q AGENT_BEARER "$W/out.txt" && [ ! -e "$W/podman.log" ]'
ok "連携: 使わない暗号鍵を作らない" '[ -z "$(val ENCRYPTION_KEY)" ]'
for bad in dev_abcdefghijkl.$(printf 'x%.0s' {1..43}) agt_abcdefghijkl.short; do
    setup_agent; sed -i.bak "s/^AGENT_BEARER=.*/AGENT_BEARER=$bad/" "$W/.env"; run_agent
    ok "連携: 端末用や途中で切れた鍵 (${bad%%_*}) は、イメージを作る前に止める" '[ $RC -ne 0 ] && grep -q AGENT_BEARER "$W/out.txt" && ! grep -qF "$bad" "$W/out.txt" && [ ! -e "$W/podman.log" ]'
done
setup_agent; run_agent STUB_CHECK=1
ok "連携: 動いていても、コアにつながらなければ失敗で終わる" '[ $RC -ne 0 ] && grep -q AGENT_BEARER "$W/out.txt"'
setup_agent; run_agent
ok "連携: 自動起動の定義を置いて起動する" '[ $RC -eq 0 ] && grep -q "WantedBy=multi-user.target" "$W/units/mimamori-agent.container" && grep -q "restart mimamori-agent" "$W/systemctl.log"'
ok "連携: 定義に未置換の項目も秘密もない" '! grep -qE "@[A-Z_]+@|agent-secret" "$W/units/mimamori-agent.container" && grep -q "TimeoutStartSec=1200" "$W/units/mimamori-agent.container"'
ok "連携: 秘密を画面に出さない" '! grep -q agent-secret "$W/out.txt"'
setup_agent; run_agent STUB_TIMEOUT=1
ok "連携: 時間切れなら知らせて止まる" '[ $RC -ne 0 ] && [ "$(cat "$W/notified")" = "時間切れ" ] && [ ! -e "$W/systemctl.log" ]'
setup_agent; run_agent STUB_HEALTHY=1
ok "連携: 動いていなければ失敗で終わる" '[ $RC -ne 0 ]'
setup_agent; run
ok "連携の鍵をコアに渡さない" '[ $RC -eq 0 ] && ! grep -qE "AGENT_(BEARER|SAY|POLL|BACKUP|TIMEOUT)" "$W/secrets.json"'
ok "コアが使う項目は、AGENT_ で始まっていても渡す" 'grep -q "\"AGENT_SILENT_MINUTES\":\"15\"" "$W/secrets.json"'
exit $FAILED
