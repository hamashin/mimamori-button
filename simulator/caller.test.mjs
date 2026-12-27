import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("caller.mjs", import.meta.url));
const CALL = { id: "call_1", number: "09000000001", ring_seconds: 1, talk_seconds: 1, test: false };

/** 1 件だけ発信を渡すコアの代役。proceed が続けてよいかを決める。最後の結果まで進んだら止める */
async function run(t, mode, proceed, done) {
  const states = [];
  let given = false, out = "";
  const finished = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    assert.equal(req.headers.authorization, "Bearer cal_x.secret");
    if (req.url === "/v1/caller/poll") {
      res.end(JSON.stringify({ call: given ? null : CALL, poll_seconds: 0.1, watch_seconds: 0.1 }));
      if (given && done(states)) finished.resolve();
      given = true;
      return;
    }
    assert.equal(req.url, "/v1/caller/calls/call_1");
    states.push(body.status);
    const answer = proceed(states);
    if (answer === null) res.writeHead(500).end("{}"); else res.end(JSON.stringify({ continue: answer }));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.on("listening", r));
  const p = spawn(process.execPath, [SCRIPT, mode], { env: { PATH: process.env.PATH, MIMAMORI_URL: `http://127.0.0.1:${server.address().port}`, MIMAMORI_BEARER: "cal_x.secret" } });
  p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
  t.after(() => { p.kill("SIGKILL"); server.closeAllConnections(); server.close(); });
  const timer = setTimeout(() => finished.reject(new Error(`終わらない:\n${out}`)), 15_000);
  await finished.promise;
  clearTimeout(timer);
  return { states, out };
}

describe("仮想の発信スマホ", { concurrency: true }, () => {
  test("出なければ時間で切り、不在を伝える", async (t) => {
    const { states } = await run(t, "no-answer", () => true, (s) => s.includes("no_answer"));
    assert.equal(states[0], "dialing");
    assert.equal(states.at(-1), "no_answer");
  });
  test("呼び出し中に返答があれば切る", async (t) => {
    const { out, states } = await run(t, "no-answer", (s) => s.length < 3, (s) => s.length >= 3);
    assert.match(out, /返答があったため、切りました/);
    assert.ok(!states.includes("no_answer"));
  });
  test("かける前に返答があるか、確かめられなければ、かけない", async (t) => {
    for (const answer of [false, null]) {
      const { out } = await run(t, "no-answer", () => answer, (s) => s.length >= 1);
      assert.doesNotMatch(out, /呼び出しています/);
    }
  });
  test("失敗を伝える。番号は末尾だけを表示する", async (t) => {
    const { out, states } = await run(t, "fail", () => true, (s) => s.includes("failed"));
    assert.deepEqual(states, ["dialing", "failed"]);
    assert.ok(!out.includes(CALL.number));
  });
});
