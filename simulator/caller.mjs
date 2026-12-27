#!/usr/bin/env node
// 仮想の発信スマホ。本当の電話はかけず、実機のアプリと同じ手順でコアとやり取りする。追加のパッケージは不要。
//   MIMAMORI_URL     コアの URL
//   MIMAMORI_BEARER  発信スマホの鍵 (cal_ で始まる)。引数に書くと他の利用者に見えるため、環境変数だけで受け取る
//   node caller.mjs [no-answer|answer|fail]
const HTTP_TIMEOUT_MS = 10_000, RETRY_SECONDS = 10, ANSWER_AFTER_SECONDS = 5;

const { MIMAMORI_URL: base, MIMAMORI_BEARER: bearer } = process.env;
const mode = process.argv[2] ?? "no-answer";
if (!base || !bearer || !["no-answer", "answer", "fail"].includes(mode)) {
  console.error("使い方: MIMAMORI_URL と MIMAMORI_BEARER を設定して、node caller.mjs [no-answer|answer|fail]");
  process.exit(2);
}
const sleep = (seconds) => new Promise((r) => setTimeout(r, seconds * 1000));
const log = (text) => console.log(`${new Date().toLocaleTimeString("ja-JP")}  ${text}`);

async function post(path, body) {
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (res.status === 401) { console.error("鍵が違うか、使わない設定になっています"); process.exit(1); }
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

/** 1 件かける。コアが「続けない」と答えたら、すぐに切る */
async function dial(call, watch) {
  const report = (status) => post(`/v1/caller/calls/${call.id}`, { status });
  // かける前に必ず確かめる。確かめられなければかけない
  if (!(await report("dialing"))?.continue) return log("返答があったため、かけませんでした");
  log(`${call.test ? "[試し] " : ""}末尾 ${call.number.slice(-4)} を呼び出しています`);
  if (mode === "fail") { log("発信に失敗しました"); return report("failed"); }
  let answeredAt = null;
  for (const start = Date.now(); ; await sleep(watch)) {
    const seconds = (Date.now() - start) / 1000;
    if (mode === "answer" && answeredAt === null && seconds >= ANSWER_AFTER_SECONDS) { answeredAt = seconds; log("相手が出ました"); }
    if (answeredAt === null ? seconds >= call.ring_seconds : seconds - answeredAt >= call.talk_seconds) break;
    if ((await report(answeredAt === null ? "dialing" : "answered"))?.continue === false) return log("返答があったため、切りました");
  }
  log(answeredAt === null ? "出なかったので切りました" : "時間になったので切りました");
  return report(answeredAt === null ? "no_answer" : "ended");
}

log("発信の指示を待っています (Ctrl+C で終了)");
for (;;) {
  const r = await post("/v1/caller/poll", { battery: 100, charging: true, in_service: true, app: "simulator" });
  if (!r) log("コアにつながりません");
  if (r?.call) await dial(r.call, r.watch_seconds);
  else await sleep(r?.poll_seconds ?? RETRY_SECONDS);
}
