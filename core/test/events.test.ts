import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { Core } from "../src/core";
import { call, eventInput, MINUTE, runUntil, seedDevice, seedHome, setupCore, sqlOf, T0, type Ctx } from "./helpers";

let ctx: Ctx;
beforeEach(async () => { ctx = await setupCore(); });
const settle = () => runUntil(ctx, ctx.clock.now + 1000);
const down = (status: number, to?: string) => (c: { url: string; body: any }) =>
  c.url.endsWith("/message/push") && (!to || c.body.to === to) ? new Response("", { status }) : undefined;

describe("受付と送信", () => {
  it("保存してから 202 を返し、LINE が受け付けるまでは sending", async () => {
    const d = await seedHome(ctx, ["G1"]);
    ctx.http.handler = down(500);
    const input = eventInput();
    const res = await call("/v1/events", { auth: d.auth, body: { ...input, pressed_at: "2036-12-26T21:13:55+09:00" } });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ event_id: input.event_id, number: 1, state: "sending", pressed_at: "2036-12-26T21:13:55+09:00", replies: [] });
    expect(await sqlOf(ctx.stub, "SELECT id FROM events")).toHaveLength(1);
  });

  it("主な連絡先が受け付けると notified。予備には送らない", async () => {
    const d = await seedHome(ctx, ["G1"], ["G2"]);
    const input = eventInput();
    await ctx.stub.createEvent(d.id, input);
    await settle();
    expect((await ctx.stub.getEvent(d.id, input.event_id))?.state).toBe("notified");
    expect(ctx.http.pushes.map((c) => c.body.to)).toEqual(["G1"]);
    expect(ctx.http.pushes[0]!.body.messages[0].template.text).toBe("【緊急】お母さんがボタンを押しました\n12月26日(金) 21:13");
  });

  it("親用と義親用で宛先が混ざらない", async () => {
    const [a, b] = [await seedHome(ctx, ["G1"]), await seedHome(ctx, ["G2"], [], "お義母さん")];
    await ctx.stub.createEvent(b.id, eventInput());
    await settle();
    expect(ctx.http.pushes.map((c) => c.body.to)).toEqual(["G2"]);
    await ctx.stub.createEvent(a.id, eventInput());
    await settle();
    expect(ctx.http.pushes.map((c) => c.body.to)).toEqual(["G2", "G1"]);
  });

  it("同じ event_id を elapsed_ms を変えて再送しても、番号・日時・送信数が変わらない", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const input = eventInput();
    const first = await ctx.stub.createEvent(d.id, input);
    await settle();
    ctx.clock.now += 40_000;
    const again = await ctx.stub.createEvent(d.id, { ...input, elapsed_ms: 1 });
    await settle();
    expect([again!.number, again!.pressed_at]).toEqual([first!.number, first!.pressed_at]);
    expect(ctx.http.pushes).toHaveLength(1);
  });

  it("訓練は【訓練】と付く", async () => {
    const d = await seedHome(ctx, ["G1"]);
    await ctx.stub.createEvent(d.id, eventInput({ drill: true }));
    await settle();
    expect(ctx.http.pushes[0]!.body.messages[0].template.text).toMatch(/^【訓練】/);
  });
});

describe("送信の失敗", () => {
  it("500 の後に再試行し、同じ再試行キーと本文を使う", async () => {
    const d = await seedHome(ctx, ["G1"]);
    ctx.http.handler = down(500);
    const input = eventInput();
    await ctx.stub.createEvent(d.id, input);
    await settle();
    ctx.http.handler = () => undefined;
    await runUntil(ctx, T0 + 10_000);
    const [a, b] = ctx.http.pushes;
    expect(b!.headers.get("x-line-retry-key")).toBe(a!.headers.get("x-line-retry-key"));
    expect(b!.body).toEqual(a!.body);
    expect((await ctx.stub.getEvent(d.id, input.event_id))?.state).toBe("notified");
  });

  it("409 は受付済みとして扱う", async () => {
    const d = await seedHome(ctx, ["G1"]);
    ctx.http.handler = down(409);
    const input = eventInput();
    await ctx.stub.createEvent(d.id, input);
    await settle();
    expect((await ctx.stub.getEvent(d.id, input.event_id))?.state).toBe("notified");
  });

  it("1 つのグループが 403 でも他には届き、管理者へ 1 回だけ知らせる", async () => {
    const d = await seedHome(ctx, ["G1", "G2"]);
    ctx.http.handler = down(403, "G1");
    const input = eventInput();
    await ctx.stub.createEvent(d.id, input);
    await runUntil(ctx, T0 + MINUTE);
    expect((await ctx.stub.getEvent(d.id, input.event_id))?.state).toBe("notified");
    expect(ctx.http.pushesTo("G1")).toHaveLength(1);
    expect(ctx.http.pushesTo("G2")).toHaveLength(1);
    expect(ctx.http.admin).toHaveLength(1);
    expect(ctx.http.admin[0]!.body.text).toContain("お母さん");
    expect(ctx.http.admin[0]!.body.text).toContain("21:13");
  });

  it("LINE が 2 回続けて失敗したら、管理者へ緊急の内容を 1 回だけ流す", async () => {
    const d = await seedHome(ctx, ["G1"]);
    ctx.http.handler = down(500);
    await ctx.stub.createEvent(d.id, eventInput());
    await settle();
    expect(ctx.http.admin).toHaveLength(0);
    await runUntil(ctx, T0 + 2 * MINUTE);
    expect(ctx.http.admin).toHaveLength(1);
    expect(ctx.http.admin[0]!.body.text).toContain("お母さんがボタンを押しました");
  });

  it("管理者への通知も失敗したら再試行する", async () => {
    const d = await seedDevice(ctx);
    let failures = 2;
    ctx.http.handler = (c) => c.url.startsWith("https://admin") && failures-- > 0 ? new Response("", { status: 500 }) : undefined;
    await ctx.stub.createEvent(d.id, eventInput());
    await runUntil(ctx, T0 + MINUTE);
    expect(ctx.http.admin).toHaveLength(3);
  });

  it("通知先がない端末は sending のままで、管理者へ知らせる", async () => {
    const d = await seedDevice(ctx);
    const input = eventInput();
    await ctx.stub.createEvent(d.id, input);
    await settle();
    expect((await ctx.stub.getEvent(d.id, input.event_id))?.state).toBe("sending");
    expect(ctx.http.admin[0]!.body.text).toContain("通知先がありません");
  });

  it("送信の途中で Durable Object が落ちても、30 秒後に同じキーで再開する", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const input = eventInput();
    await ctx.stub.createEvent(d.id, input);
    // 通信の直前に落ちた状態を作る: 送信権を取った直後で、結果は記録されていない
    const [row] = await sqlOf<{ retry_key: string }>(ctx.stub, "SELECT retry_key FROM deliveries");
    await runInDurableObject(ctx.stub, (core: Core) => { core.deps = { ...core.deps, fetch: () => { throw new Error("落ちた"); } }; core.claimDue(ctx.clock.now); });
    await evictDurableObject(ctx.stub);
    await runInDurableObject(ctx.stub, (core: Core) => { core.deps = { now: () => ctx.clock.now, fetch: ctx.http.fetch as typeof fetch }; });
    await runUntil(ctx, T0 + 29_000);
    expect(ctx.http.pushes).toHaveLength(0);
    await runUntil(ctx, T0 + 31_000);
    expect(ctx.http.pushes.map((c) => c.headers.get("x-line-retry-key"))).toEqual([row!.retry_key]);
  });

  it("宛先が多くても、全員に 1 通ずつ届く", async () => {
    const all = Array.from({ length: 45 }, (_, i) => `G${i}`);
    const d = await seedHome(ctx, all);
    await ctx.stub.createEvent(d.id, eventInput());
    await settle();
    expect(ctx.http.pushes.map((c) => c.body.to).sort()).toEqual([...all].sort());
  });
});

describe("認証と入力の検査", () => {
  it("鍵がない・違う・無効な端末は 401", async () => {
    const d = await seedHome(ctx, ["G1"]);
    for (const auth of [undefined, `${d.auth}x`, "Bearer dev_none.abc"]) {
      const res = await call("/v1/events", { auth, body: eventInput() });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    await sqlOf(ctx.stub, "UPDATE devices SET enabled=0");
    expect((await call("/v1/events", { auth: d.auth, body: eventInput() })).status).toBe(401);
    expect(await sqlOf(ctx.stub, "SELECT id FROM events")).toHaveLength(0);
  });

  it("別の端末の通知は 404", async () => {
    const [a, b] = [await seedHome(ctx, ["G1"]), await seedDevice(ctx)];
    const input = eventInput();
    await ctx.stub.createEvent(a.id, input);
    expect((await call(`/v1/events/${input.event_id}`, { auth: a.auth })).status).toBe(200);
    expect((await call(`/v1/events/${input.event_id}`, { auth: b.auth })).status).toBe(404);
    expect((await call("/v1/events", { auth: b.auth, body: input })).status).toBe(409);
  });

  it.each([
    ["不正な ID", { event_id: "abc" }], ["負の経過時間", { elapsed_ms: -1 }], ["小数の経過時間", { elapsed_ms: 1.5 }],
    ["不正な日時", { pressed_at: "きのう" }], ["drill が文字列", { drill: "true" }],
  ])("%s は 400", async (_name, over) => {
    const d = await seedDevice(ctx);
    expect((await call("/v1/events", { auth: d.auth, body: { ...eventInput(), ...over } })).status).toBe(400);
  });

  it("JSON でない本文は 400、4KB を超える本文は 413", async () => {
    const d = await seedDevice(ctx);
    expect((await call("/v1/events", { auth: d.auth, body: "{" })).status).toBe(400);
    expect((await call("/v1/events", { auth: d.auth, body: JSON.stringify({ x: "a".repeat(5000) }) })).status).toBe(413);
  });
});
