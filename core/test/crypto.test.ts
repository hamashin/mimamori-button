import { describe, expect, it } from "vitest";
import { decrypt, encrypt, issueCredential, lookupHash, parseBearer, verifyToken } from "../src/crypto";

const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const OTHER_KEY = "HwECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

describe("鍵の発行と照合", () => {
  it("正しい鍵だけを受け入れる", async () => {
    const c = await issueCredential("dev");
    const p = parseBearer(`Bearer ${c.bearer}`)!;
    expect(p.id).toBe(c.id);
    expect(await verifyToken(p.token, c.salt, c.hash)).toBe(true);
    expect(await verifyToken(p.token + "x", c.salt, c.hash)).toBe(false);
    expect(c.hash).not.toContain(p.token);
  });
  it("発行するたびに ID・鍵・ソルトが変わる", async () => {
    const [a, b] = [await issueCredential("agt"), await issueCredential("agt")];
    expect(a.id).toMatch(/^agt_/);
    expect(new Set([a.id, b.id, a.bearer, b.bearer, a.salt, b.salt]).size).toBe(6);
  });
  it.each([null, "", "Bearer", "Bearer abc", "Basic a.b", "Bearer dev_1.", "Bearer xyz_1.abc", "Bearer dev_1.a.b"])(
    "不正なヘッダー %s は null", (h) => expect(parseBearer(h)).toBeNull());
});

describe("宛先の暗号化", () => {
  it("同じ値でも暗号文は毎回変わり、元に戻せる", async () => {
    const [a, b] = [await encrypt("宛先A", KEY), await encrypt("宛先A", KEY)];
    expect(a).not.toBe(b);
    expect(await decrypt(a, KEY)).toBe("宛先A");
  });
  it("改ざんした暗号文と、別の鍵は例外になる", async () => {
    const enc = await encrypt("宛先A", KEY);
    const [v, iv, body] = enc.split(".") as [string, string, string];
    const tampered = `${v}.${iv}.${body[0] === "A" ? "B" : "A"}${body.slice(1)}`;
    await expect(decrypt(tampered, KEY)).rejects.toThrow();
    await expect(decrypt(enc, OTHER_KEY)).rejects.toThrow();
  });
  it("検索用の値は同じ宛先なら同じで、鍵が違えば変わる", async () => {
    expect(await lookupHash("宛先A", KEY)).toBe(await lookupHash("宛先A", KEY));
    expect(await lookupHash("宛先A", KEY)).not.toBe(await lookupHash("宛先A", OTHER_KEY));
  });
});
