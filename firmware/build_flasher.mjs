// ブラウザーだけで M5 を更新できる、1 つの HTML ファイルを作る
//   node firmware/build_flasher.mjs 出力先 esptool-js の bundle.js 版=firmware.bin [前の版=firmware.bin]
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const [out, bundle, ...images] = process.argv.slice(2);
if (!images.length) { console.error("使い方: build_flasher.mjs 出力先 bundle.js 版=firmware.bin ..."); process.exit(2); }

// 部品の export を、同じ <script> の中で使える名前に置き換える
const source = readFileSync(bundle, "utf8");
const match = /export\{([^}]*)\};?\s*(?:\/\/# sourceMappingURL=\S*\s*)?$/.exec(source);
const names = new Map((match?.[1] ?? "").split(",").map((s) => s.trim().split(" as ").reverse()));
if (!names.get("ESPLoader") || !names.get("Transport")) throw new Error("esptool-js の形が想定と違います");
const code = `const { ESPLoader, Transport } = (() => {\n${source.slice(0, match.index)}\nreturn { ESPLoader: ${names.get("ESPLoader")}, Transport: ${names.get("Transport")} };\n})();`;
if (/<\/script|<!--/i.test(code)) throw new Error("esptool-js を HTML に埋め込めません");

const data = images.map((item) => {
  const at = item.indexOf("="), bytes = readFileSync(item.slice(at + 1));
  return { version: item.slice(0, at), sha256: createHash("sha256").update(bytes).digest("hex"), data: gzipSync(bytes, { level: 9 }).toString("base64") };
});
const html = readFileSync(new URL("flash.template.html", import.meta.url), "utf8");
writeFileSync(out, html.replace("/*ESPTOOL*/", () => code).replace("/*IMAGES*/", () => JSON.stringify(data)));
