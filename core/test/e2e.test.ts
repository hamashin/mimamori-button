// 設計書「完成の条件」を、端末と LINE から見える動きだけで確かめる。番号は設計書と同じ
import { beforeEach, expect, it } from "vitest";
import type { EventView } from "../src/types";
import { call, eventInput, MINUTE, runUntil, seedHome, setupCore, T0, testEnv, type Ctx } from "./helpers";

let ctx: Ctx;
beforeEach(async () => { ctx = await setupCore(); });
const at = (min: number) => runUntil(ctx, T0 + min * MINUTE);
type Device = { auth: string };
const press = async (d: Device, over: object = {}) => {
  const body = { ...eventInput(), ...over };
  const res = await call("/v1/events", { auth: d.auth, body });
  expect(res.status).toBe(202);
  return (await res.json()) as EventView;
};
const view = async (d: Device, id: string) => (await (await call(`/v1/events/${id}`, { auth: d.auth })).json()) as EventView;
async function reply(groupId: string, text: string) {
  const enc = new TextEncoder();
  const raw = JSON.stringify({ events: [{ type: "message", webhookEventId: crypto.randomUUID(), replyToken: "r", source: { type: "group", groupId, userId: "U1" }, message: { type: "text", text } }] });
  const key = await crypto.subtle.importKey("raw", enc.encode(testEnv.LINE_CHANNEL_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(raw)))));
  expect((await call("/line/webhook", { body: raw, headers: { "x-line-signature": sig } })).status).toBe(200);
}

it("1. 受け付けてから 5 秒以内に LINE へ送る", async () => {
  const d = await seedHome(ctx, ["G1"]);
  await press(d);
  await runUntil(ctx, T0 + 5000);
  expect(ctx.http.pushesTo("G1")).toHaveLength(1);
});

it("3. 3 時間つながらず、その間に何度も再送しても、1 件だけ、押した日時で届く", async () => {
  const d = await seedHome(ctx, ["G1"]);
  const input = { event_id: crypto.randomUUID(), pressed_at: "2036-12-26T18:05:00+09:00" };
  for (let i = 0; i < 3; i++) await press(d, { ...input, elapsed_ms: 3 * 60 * MINUTE + i * 1000 });
  await at(1);
  expect(ctx.http.pushes).toHaveLength(1);
  expect(ctx.http.pushes[0]!.body.messages[0].template.text).toContain("18:05");
});

it("6. 親用と義親用で、それぞれの連絡先だけに届く", async () => {
  const [a, b] = [await seedHome(ctx, ["G1"], ["G2"]), await seedHome(ctx, ["H1"], ["H2"], "お義母さん")];
  await press(a);
  await at(60);
  expect(new Set(ctx.http.pushes.map((c) => c.body.to))).toEqual(new Set(["G1", "G2"]));
  ctx.http.calls = [];
  await press(b);
  await at(120);
  expect(new Set(ctx.http.pushes.map((c) => c.body.to))).toEqual(new Set(["H1", "H2"]));
});

it("7. 返答した直後の問い合わせで端末に出て、再通知が止まる", async () => {
  const d = await seedHome(ctx, ["G1"]);
  ctx.http.handler = (c) => (c.url.includes("/member/") ? Response.json({ displayName: "太郎" }) : undefined);
  const e = await press(d);
  await at(1);
  expect((await view(d, e.event_id)).state).toBe("notified");
  await reply("G1", `向かいます #${e.number}`);
  expect(await view(d, e.event_id)).toMatchObject({ state: "replied", replies: [{ text: "太郎さんが向かいます" }] });
  ctx.http.calls = [];
  await at(60);
  expect(ctx.http.pushes).toHaveLength(0);
});

it("8. 返答がなければ、3・6・9・10・20・30 分に再通知する", async () => {
  const d = await seedHome(ctx, ["G1"], ["G2"]);
  await press(d);
  const seen: [number, string][] = [];
  ctx.http.handler = (c) => { if (c.url.endsWith("/push")) seen.push([Math.round((ctx.clock.now - T0) / MINUTE), c.body.to]); return undefined; };
  await at(300);
  const minutes = (to: string) => seen.filter(([, g]) => g === to).map(([m]) => m);
  expect(minutes("G1")).toEqual([0, 3, 6, 9, 10, 20, 30]);
  expect(minutes("G2")).toEqual([10, 20, 30]);
});

it("12. LINE が一時的に止まっても、復旧後に各宛先へ 1 通だけ届く", async () => {
  const d = await seedHome(ctx, ["G1", "G2"]);
  let up = false;
  const delivered: string[] = [];
  ctx.http.handler = (c) => {
    if (!c.url.endsWith("/push")) return undefined;
    if (up) delivered.push(c.body.to);
    return new Response("{}", { status: up ? 200 : 503 });
  };
  const e = await press(d);
  await at(1);
  expect((await view(d, e.event_id)).state).toBe("sending"); // 届いていないのに「送りました」と見せない
  up = true;
  await at(2.9); // 3 分の再通知より前
  expect(delivered.sort()).toEqual(["G1", "G2"]);
  expect((await view(d, e.event_id)).state).toBe("notified");
});

it("14. 訓練は主な連絡先だけに 1 回届き、その後の本番は通常どおり届く", async () => {
  const d = await seedHome(ctx, ["G1"], ["G2"]);
  await press(d, { drill: true });
  await at(1);
  expect(ctx.http.pushes.map((c) => c.body.messages[0].template.text.slice(0, 4))).toEqual(["【訓練】"]);
  ctx.http.calls = [];
  await press(d);
  await at(60);
  expect(ctx.http.pushesTo("G1")).toHaveLength(7);
  expect(ctx.http.pushesTo("G2")).toHaveLength(3);
});
