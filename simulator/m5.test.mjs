import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("m5.mjs", import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** コアの代役。respond が返す [番号, 本文] で答え、受けた要求を残す */
async function fakeCore(t, respond) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    const r = { method: req.method, path: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null };
    seen.push(r);
    const [status, body] = respond(r, seen);
    res.writeHead(status).end(JSON.stringify(body));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.on("listening", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, url: `http://127.0.0.1:${server.address().port}` };
}
function m5(t, url, args, home = mkdtempSync(join(tmpdir(), "m5-"))) {
  const p = spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, HOME: home, MIMAMORI_URL: url, MIMAMORI_BEARER: "dev_x.secret" } });
  const run = { p, home, out: "", pending: join(home, ".local/state/mimamori-simulator/pending.json") };
  p.stdout.on("data", (d) => { run.out += d; }); p.stderr.on("data", (d) => { run.out += d; });
  run.exit = new Promise((r) => p.on("close", r));
  t.after(() => p.kill("SIGKILL"));
  run.until = async (text, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (run.out.includes(text)) return; assert.fail(`「${text}」が出ない:\n${run.out}`); };
  return run;
}
const view = (over) => ({ event_id: "e", number: 1, state: "sending", pressed_at: "2026-12-26T21:14:00+09:00", replies: [], ...over });
const posts = (seen) => seen.filter((r) => r.method === "POST" && r.path === "/v1/events");

// 端末ごとに保存先と接続先を分けてあるので、同時に動かせる
describe("仮想 M5", { concurrency: true }, () => {
test("10 秒後に送り、通知済みと返答を順に表示して終わる", async (t) => {
  let gets = 0;
  const core = await fakeCore(t, (r) => r.method === "POST" ? [202, view()]
    : [200, ++gets === 1 ? view({ state: "notified" }) : view({ state: "replied", replies: [{ text: "太郎さんが向かいます", at: "" }] })]);
  const run = m5(t, core.url, ["press"]);
  await run.until("秒後に送ります");
  await wait(8000); assert.equal(posts(core.seen).length, 0);
  assert.equal(await run.exit, 0);
  for (const s of ["送っています", "送りました", "太郎さんが向かいます"]) assert.ok(run.out.includes(s), s);
  const [p] = posts(core.seen);
  assert.equal(p.auth, "Bearer dev_x.secret"); assert.equal(p.body.drill, false); assert.ok(p.body.elapsed_ms >= 10000);
  assert.ok(!run.out.includes("secret")); assert.ok(!existsSync(run.pending));
});

test("カウントダウン中に c で取り消すと、何も送らない", async (t) => {
  const core = await fakeCore(t, () => [202, view()]);
  const run = m5(t, core.url, ["press"]);
  await run.until("秒後に送ります");
  run.p.stdin.write("c\n");
  assert.equal(await run.exit, 0);
  assert.ok(run.out.includes("取り消しました")); assert.equal(core.seen.length, 0); assert.ok(!existsSync(run.pending));
});

test("送信中に止めても、次の起動で同じ ID と押した日時で送る", async (t) => {
  let up = false;
  const core = await fakeCore(t, (r) => !up ? [503, {}] : r.method === "POST" ? [202, view()] : [200, view({ state: "replied", replies: [{ text: "x", at: "" }] })]);
  const a = m5(t, core.url, ["press"]);
  await a.until("送っています"); await wait(300);
  a.p.kill("SIGKILL"); await a.exit;
  assert.equal(statSync(a.pending).mode & 0o777, 0o600);
  up = true;
  const b = m5(t, core.url, ["press"], a.home);
  assert.equal(await b.exit, 0);
  const all = posts(core.seen);
  assert.ok(all.length >= 2);
  assert.equal(new Set(all.map((p) => p.body.event_id)).size, 1); assert.equal(new Set(all.map((p) => p.body.pressed_at)).size, 1);
});

test("訓練は drill として送り、送信後の Enter で本番のカウントダウンを始める", async (t) => {
  const core = await fakeCore(t, (r, seen) => r.method === "POST" ? [202, view()]
    : [200, posts(seen).length === 1 ? view({ state: "notified" }) : view({ state: "replied", replies: [{ text: "太郎さんが向かいます", at: "" }] })]);
  const run = m5(t, core.url, ["press", "--drill"]);
  await run.until("訓練を送りました");
  run.p.stdin.write("\n");
  assert.equal(await run.exit, 0);
  assert.deepEqual(posts(core.seen).map((p) => p.body.drill), [true, false]);
});

test("未送信の訓練は、再起動後に送らない", async (t) => {
  const core = await fakeCore(t, () => [200, { ok: true, line_ok: true }]);
  const home = mkdtempSync(join(tmpdir(), "m5-"));
  mkdirSync(join(home, ".local/state/mimamori-simulator"), { recursive: true });
  const f = join(home, ".local/state/mimamori-simulator/pending.json");
  writeFileSync(f, JSON.stringify({ event_id: "x", drill: true }));
  assert.equal(await m5(t, core.url, ["check"], home).exit, 0);
  assert.equal(posts(core.seen).length, 0); assert.ok(!existsSync(f));
});

test("点検に成功すれば 0、つながらなければ 1 で終わる", async (t) => {
  const core = await fakeCore(t, () => [200, { ok: true, line_ok: true }]);
  const ok = m5(t, core.url, ["check"]); assert.equal(await ok.exit, 0); assert.ok(ok.out.includes("つながっています"));
  const ng = m5(t, "http://127.0.0.1:1", ["check"]); assert.equal(await ng.exit, 1); assert.ok(ng.out.includes("通信できません"));
});
});
