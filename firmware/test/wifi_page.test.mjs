// Wi-Fi 設定ページの、M5 とのやりとりを確かめる
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const html = readFileSync(new URL("../wifi.html", import.meta.url), "utf8");
const code = html.match(/<script id="protocol">([\s\S]*?)<\/script>/)[1];
const { command, exchange } = new Function(`${code}; return { command, exchange };`)();

/** M5 の代役。n 回目に届いた行に reply(n) を返す */
function fakePort(reply) {
  const lines = []; let out;
  return {
    lines,
    readable: new ReadableStream({ start(c) { out = c; } }),
    writable: new WritableStream({ write(b) {
      lines.push(new TextDecoder().decode(b));
      const r = reply(lines.length);
      if (r) for (const part of r) out.enqueue(new TextEncoder().encode(part));
    } }),
  };
}

test("Wi-Fi だけを 1 行で送り、空の行は除く", () => {
  assert.equal(command([{ ssid: "親の家", password: 'pa"s\\' }, { ssid: "", password: "" }]), `\nWIFI ${JSON.stringify([{ ssid: "親の家", password: 'pa"s\\' }])}\n`);
  assert.throws(() => command([{ ssid: "", password: "x" }]), /名前/);
});
test("返事が分かれて届いても読める", async () => {
  assert.equal(await exchange(fakePort(() => ["boot\r\nO", "K\r\n"]), "x", 1000, 100), null);
});
test("返事がないときと、途中で欠けたときは送り直す", async () => {
  const p = fakePort((n) => [null, ["NG 形式が違います\n"], ["OK\n"]][n - 1]);
  assert.equal(await exchange(p, "x", 2000, 30), null);
  assert.equal(p.lines.length, 3);
});
test("断られた理由と、返事がないことを伝える", async () => {
  assert.equal(await exchange(fakePort(() => ["NG 通知の処理中です\n"]), "x", 1000, 100), "通知の処理中です");
  assert.match(await exchange(fakePort(() => null), "x", 100, 30), /返事がありません/);
});
test("外部のものを読み込まない", () => {
  assert.doesNotMatch(html, /https?:\/\/|<link|src=|fetch\(|localStorage/);
});
