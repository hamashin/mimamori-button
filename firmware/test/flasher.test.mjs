import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../build_flasher.mjs", import.meta.url));

test("更新用のページ: 渡したプログラムをそのまま入れ、Wi-Fi と鍵のある場所には書かない", () => {
  const dir = mkdtempSync(join(tmpdir(), "flasher-")), [out, bundle, bin] = ["o.html", "b.js", "f.bin"].map((f) => join(dir, f));
  writeFileSync(bundle, "const a=1,b=2;export{a as ESPLoader,b as Transport};");
  writeFileSync(bin, Buffer.from([0xe9, 1, 2, 3]));
  execFileSync("node", [script, out, bundle, `9.9.9=${bin}`]);
  const html = readFileSync(out, "utf8"), [image] = JSON.parse(/const IMAGES = (.*);\n/.exec(html)[1]);
  assert.equal(image.version, "9.9.9");
  assert.deepEqual(gunzipSync(Buffer.from(image.data, "base64")), readFileSync(bin));
  assert.ok(html.includes("return { ESPLoader: a, Transport: b }") && html.includes("APP_ADDRESS = 0x10000") && html.includes("eraseAll: false"));
  writeFileSync(bundle, "const a=1;");
  assert.notEqual(spawnSync("node", [script, out, bundle, `9.9.9=${bin}`]).status, 0);
});
