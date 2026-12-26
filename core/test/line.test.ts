import { describe, expect, it } from "vitest";
import { LineClient, verifySignature } from "../src/line";
import { FakeHttp, T0 } from "./helpers";

function client(handler?: FakeHttp["handler"], timeoutMs?: number) {
  const http = new FakeHttp();
  if (handler) http.handler = handler;
  return { http, line: new LineClient("tok", { now: () => T0, fetch: http.fetch as typeof fetch }, timeoutMs) };
}

describe("push", () => {
  it("宛先・本文・再試行キーを送る", async () => {
    const { http, line } = client();
    await line.push("G1", { type: "text", text: "a" }, "key-1");
    const c = http.calls[0]!;
    expect(c.url).toBe("https://api.line.me/v2/bot/message/push");
    expect(c.headers.get("x-line-retry-key")).toBe("key-1");
    expect(c.headers.get("authorization")).toBe("Bearer tok");
    expect(c.body).toEqual({ to: "G1", messages: [{ type: "text", text: "a" }] });
  });
  it.each([[200, "accepted"], [409, "accepted"], [500, "retry"], [503, "retry"], [429, "retry"], [400, "failed"], [401, "failed"], [403, "failed"]])(
    "HTTP %i は %s", async (status, kind) => {
      const { line } = client(() => Response.json({ message: "宛先 G1 の詳細" }, { status }));
      const r = await line.push("G1", {}, "k");
      expect(r.kind).toBe(kind);
      expect(JSON.stringify(r)).not.toContain("G1");
    });
  it("つながらないときは retry", async () => {
    const { line } = client(() => { throw new Error("network"); });
    expect((await line.push("G1", {}, "k")).kind).toBe("retry");
  });
  it("応答がないときは打ち切って retry", async () => {
    const { line } = client(() => new Promise(() => {}), 20);
    expect((await line.push("G1", {}, "k")).kind).toBe("retry");
  });
});

describe("その他の API", () => {
  it("グループの人の名前を取る", async () => {
    const { http, line } = client(() => Response.json({ displayName: "太郎" }));
    expect(await line.memberName({ type: "group", groupId: "G1", userId: "U1" })).toBe("太郎");
    expect(http.calls[0]!.url).toBe("https://api.line.me/v2/bot/group/G1/member/U1");
  });
  it("名前が取れなければ null", async () => {
    expect(await client(() => new Response("", { status: 404 })).line.memberName({ type: "group", groupId: "G1", userId: "U1" })).toBeNull();
    expect(await client().line.memberName({ type: "group", groupId: "G1" })).toBeNull();
  });
  it("鍵が使えないとき、または LINE が異常なときは false", async () => {
    expect(await client().line.tokenOk()).toBe(true);
    expect(await client(() => new Response("", { status: 401 })).line.tokenOk()).toBe(false);
    expect(await client(() => new Response("", { status: 500 })).line.tokenOk()).toBe(false);
  });
  it("今月の使用数を取る", async () => {
    expect(await client(() => Response.json({ totalUsage: 42 })).line.consumption()).toBe(42);
  });
});

describe("署名", () => {
  const raw = '{"events":[]}';
  const sign = async (secret: string) => {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)))));
  };
  it("正しい署名だけを受け入れる", async () => {
    expect(await verifySignature(raw, await sign("s"), "s")).toBe(true);
    expect(await verifySignature(raw + " ", await sign("s"), "s")).toBe(false);
    expect(await verifySignature(raw, await sign("other"), "s")).toBe(false);
  });
  it.each([null, "", "%%%"])("署名が %s なら false", async (h) => expect(await verifySignature(raw, h, "s")).toBe(false));
});
