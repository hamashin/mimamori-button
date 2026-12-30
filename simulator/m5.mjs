#!/usr/bin/env node
// 仮想 M5。実機と同じ手順で通知を送る。追加のパッケージは不要。
//   MIMAMORI_URL     コアの URL
//   MIMAMORI_BEARER  端末の鍵 (管理画面で発行)。引数に書くと他の利用者に見えるため、環境変数だけで受け取る
//   node m5.mjs press [--drill]   ボタンを押す / 訓練
//   node m5.mjs check             1 時間ごとの点検
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const COUNTDOWN_SECONDS = 10;
const RETRY_MIN_MS = 2_000, RETRY_MAX_MS = 30_000;
const UNREACHABLE_MS = 60_000;
const POLL_MS = 3_000;
const HTTP_TIMEOUT_MS = 10_000;
const DIR = join(homedir(), ".local/state/mimamori-simulator");
const PENDING = join(DIR, "pending.json");

const { MIMAMORI_URL: base, MIMAMORI_BEARER: bearer } = process.env;
const [command, option] = process.argv.slice(2);
if (!base || !bearer || !["press", "check"].includes(command) || (option && option !== "--drill")) {
  console.error("使い方: MIMAMORI_URL と MIMAMORI_BEARER を設定して、node m5.mjs press [--drill] | check");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const screen = (...lines) => console.log(`┌${"─".repeat(30)}\n${lines.map((l) => `│ ${l}`).join("\n")}\n└${"─".repeat(30)}`);
const lines = createInterface({ input: process.stdin });
/** 次の入力を待つ。ms を過ぎたら null */
const input = (ms) => new Promise((resolve) => {
  const done = (v) => { clearTimeout(timer); lines.off("line", done); resolve(v); };
  const timer = setTimeout(() => done(null), ms);
  lines.once("line", done);
});

async function http(path, body) {
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}${path}`, {
      method: body ? "POST" : "GET", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  } catch { return { status: 0, data: null }; }
}

// 途中で電源が切れても失わないように、書き終えてから名前を変える
function save(event) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(`${PENDING}.tmp`, JSON.stringify(event), { mode: 0o600 });
  renameSync(`${PENDING}.tmp`, PENDING);
}
const load = () => { try { return JSON.parse(readFileSync(PENDING, "utf8")); } catch { return null; } };
const clear = () => rmSync(PENDING, { force: true });

/** カウントダウン。取り消したら null */
async function press(drill) {
  const event = { event_id: crypto.randomUUID(), pressed_at: new Date().toISOString(), drill };
  save(event);
  const end = Date.now() + COUNTDOWN_SECONDS * 1000;
  screen(...(drill ? ["訓練"] : []), `${COUNTDOWN_SECONDS} 秒後に送ります`, "取り消しは2秒長押し (c と Enter)");
  while (Date.now() < end) {
    if ((await input(end - Date.now()))?.trim() === "c") { clear(); screen("取り消しました", "誰にも送っていません"); return null; }
  }
  return event;
}

/** 受け付けられるまで再送し、返答まで見届ける。訓練の送信後に押されたら "pressed" を返す */
async function deliver(event) {
  const started = Date.now();
  let warned = false;
  const warnIfLate = () => {
    if (warned || Date.now() - started < UNREACHABLE_MS) return;
    warned = true;
    screen("つながりません", "電話を使ってください", "送り直しています");
  };
  screen(...(event.drill ? ["訓練"] : []), "送っています", "そのままお待ちください");
  for (let delay = RETRY_MIN_MS; ; delay = Math.min(delay * 2, RETRY_MAX_MS)) {
    const { status } = await http("/v1/events", { ...event, elapsed_ms: Math.max(0, Date.now() - Date.parse(event.pressed_at)) });
    if (status === 202) break;
    console.error(`送信できません (HTTP ${status || "接続なし"})。${delay / 1000} 秒後に送り直します`);
    warnIfLate();
    await sleep(delay);
  }
  for (let shown = false; ; ) {
    const { data } = await http(`/v1/events/${event.event_id}`);
    if (data?.replies?.length) { clear(); screen(data.replies.at(-1).text); return "replied"; }
    if (data?.state === "closed") { clear(); screen("通知は終了しました"); return "closed"; }
    if (data?.state === "notified" && !shown) {
      shown = true;
      if (event.drill) { clear(); screen("訓練を送りました", "本当の緊急は", "もう一度押す (Enter)"); }
      else screen("送りました", new Date(event.pressed_at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }), "返事を待っています (Enter で再通知)");
    }
    if (!shown) warnIfLate();
    if ((await input(POLL_MS)) !== null && shown) {
      if (event.drill) return "pressed";
      const { status } = await http(`/v1/events/${event.event_id}/nudge`, {});
      console.log(status === 202 ? "もう一度知らせました" : status === 429 ? "知らせたばかりです" : `再通知できません (HTTP ${status})`);
    }
  }
}

async function main() {
  const left = load();
  if (left?.drill) clear(); // 未送信の訓練は、起動し直したら送らない
  if (command === "check") {
    const { status, data } = await http("/v1/checks", { firmware: "simulator", rssi: 0, battery: null });
    if (status === 200) screen("つながっています", data.line_ok ? "LINE も正常です" : "LINE に異常があります (管理者へ連絡済み)");
    else screen("通信できません", "家族に電話してください");
    return status === 200 ? 0 : 1;
  }
  if (left && !left.drill) { console.log("前回の未送信の通知があります"); await deliver(left); return 0; }
  const event = await press(option === "--drill");
  if (event && (await deliver(event)) === "pressed") { const real = await press(false); if (real) await deliver(real); }
  return 0;
}
const code = await main();
lines.close();
process.exit(code);
