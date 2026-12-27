import { createScheduledController, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { call, eventInput, MINUTE, runUntil, seedDevice, seedHome, setupCore, sqlOf, testEnv, type Ctx } from "./helpers";
import { issueCredential } from "../src/crypto";

let ctx: Ctx;
beforeEach(async () => { ctx = await setupCore(); });
const jst = (s: string) => Date.parse(`${s}:00+09:00`);
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const adminTexts = () => ctx.http.admin.map((c) => c.body.text as string);
const check = { firmware: "1.0.0", rssi: -60, battery: 100 };

async function sweepAt(t: number) {
  ctx.clock.now = t;
  await ctx.stub.sweep();
  await runUntil(ctx, t + 1000);
}

describe("毎日の点検", () => {
  it("11 時までに点検がない端末を、1 日 1 回だけ知らせる", async () => {
    await seedHome(ctx, ["G1"]);
    await sweepAt(jst("2036-12-27T10:59")); expect(adminTexts()).toHaveLength(0);
    await sweepAt(jst("2036-12-27T11:00")); expect(adminTexts()).toHaveLength(1);
    expect(adminTexts()[0]).toContain("お母さん");
    await sweepAt(jst("2036-12-27T23:55")); expect(adminTexts()).toHaveLength(1);
    await sweepAt(jst("2036-12-28T11:00")); expect(adminTexts()).toHaveLength(2);
  });

  it("日付は日本時間で判定する (前日の夜の点検は数えない)", async () => {
    const d = await seedHome(ctx, ["G1"]);
    ctx.clock.now = jst("2036-12-26T23:59");
    await ctx.stub.recordCheck(d.id, check);
    await sweepAt(jst("2036-12-27T11:00"));
    expect(adminTexts()).toHaveLength(1);
  });

  it("点検が届いた端末、その日に登録した端末、無効な端末は対象外", async () => {
    const [a] = [await seedHome(ctx, ["G1"]), await seedHome(ctx, ["G2"])];
    await sqlOf(ctx.stub, "UPDATE devices SET enabled=0 WHERE id<>?", a.id);
    ctx.clock.now = jst("2036-12-27T10:03");
    await ctx.stub.recordCheck(a.id, check);
    await seedHome(ctx, ["G3"]);
    await sweepAt(jst("2036-12-27T12:00"));
    expect(adminTexts()).toHaveLength(0);
  });

  it("点検が再び届いたら、復旧を 1 回知らせる", async () => {
    const d = await seedHome(ctx, ["G1"]);
    await sweepAt(jst("2036-12-27T11:00"));
    for (const t of ["2036-12-27T15:00", "2036-12-27T15:05"]) { ctx.clock.now = jst(t); await ctx.stub.recordCheck(d.id, check); }
    await runUntil(ctx, jst("2036-12-27T15:06"));
    expect(adminTexts()).toHaveLength(2);
    expect(adminTexts()[1]).toContain("復旧");
  });

  it("API で点検でき、サーバーの時刻を返す", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const res = await call("/v1/checks", { auth: d.auth, body: check });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, line_ok: true, server_time: "2036-12-26T21:14:00+09:00", press_sound: false });
    expect(ctx.http.pushes).toHaveLength(0);
    expect((await call("/v1/checks", { body: check })).status).toBe(401);
    expect((await call("/v1/checks", { auth: d.auth, body: { ...check, rssi: "x" } })).status).toBe(400);
  });

  it("押したときの音は最初は鳴らさず、変えた端末だけに点検で伝える", async () => {
    const [a, b] = [await seedHome(ctx, ["G1"]), await seedDevice(ctx)];
    expect(await ctx.stub.adminPatch("devices", a.id, { press_sound: true })).toBe("ok");
    expect(await ctx.stub.recordCheck(a.id, check)).toMatchObject({ press_sound: true });
    expect(await ctx.stub.recordCheck(b.id, check)).toMatchObject({ press_sound: false });
    const sounds = new Map((await ctx.stub.adminState()).devices.map((d) => [d.id, d.press_sound]));
    expect([sounds.get(a.id), sounds.get(b.id)]).toEqual([true, false]);
  });

  it("LINE の鍵が無効なら line_ok は false で、管理者へ 1 日 1 回知らせる", async () => {
    const d = await seedHome(ctx, ["G1"]);
    ctx.http.handler = (c) => (c.url.endsWith("/bot/info") ? new Response("", { status: 401 }) : undefined);
    expect((await ctx.stub.recordCheck(d.id, check)).line_ok).toBe(false);
    await ctx.stub.recordCheck(d.id, check);
    await runUntil(ctx, ctx.clock.now + 1000);
    expect(adminTexts()).toHaveLength(1);
    expect(adminTexts()[0]).toContain("LINE");
  });
});

describe("ホームラボの監視", () => {
  async function agent() {
    const c = await issueCredential("agt");
    await sqlOf(ctx.stub, "INSERT INTO agents(id,name,salt,hash,created_at) VALUES(?,?,?,?,?)", c.id, "ホームラボ", c.salt, c.hash, ctx.clock.now);
    return `Bearer ${c.bearer}`;
  }
  it("一度もつながっていなければ途絶とみなさない", async () => {
    await agent();
    await sweepAt(ctx.clock.now + 3 * HOUR);
    expect(adminTexts()).toHaveLength(0);
  });
  it("15 分途絶えたら 1 回、復旧したら 1 回知らせる", async () => {
    const auth = await agent();
    const t = ctx.clock.now;
    await ctx.stub.authenticate(auth, "agent");
    await sweepAt(t + 14 * MINUTE); expect(adminTexts()).toHaveLength(0);
    await sweepAt(t + 16 * MINUTE); await sweepAt(t + 60 * MINUTE); expect(adminTexts()).toHaveLength(1);
    ctx.clock.now = t + 70 * MINUTE;
    await ctx.stub.authenticate(auth, "agent");
    await ctx.stub.authenticate(auth, "agent");
    await sweepAt(t + 71 * MINUTE);
    expect(adminTexts()).toHaveLength(2);
    expect(adminTexts()[1]).toContain("復旧");
  });
  it("10 秒ごとにつながっていれば知らせない", async () => {
    const auth = await agent();
    for (let i = 0; i < 20; i++) { ctx.clock.now += MINUTE; await ctx.stub.authenticate(auth, "agent"); await ctx.stub.sweep(); }
    expect(await sqlOf(ctx.stub, "SELECT id FROM notices")).toHaveLength(0);
  });
});

describe("使用量", () => {
  it("LINE の使用数が 150 通に達したら、その月に 1 回だけ知らせる", async () => {
    let used = 149;
    ctx.http.handler = (c) => (c.url.endsWith("/consumption") ? Response.json({ totalUsage: used }) : undefined);
    await sweepAt(jst("2036-12-27T09:00")); expect(adminTexts()).toHaveLength(0);
    used = 150;
    await sweepAt(jst("2036-12-28T09:00")); await sweepAt(jst("2036-12-29T09:00")); expect(adminTexts()).toHaveLength(1);
    await sweepAt(jst("2037-01-02T09:00")); expect(adminTexts()).toHaveLength(2);
  });
  it("使用数の問い合わせは 1 日 1 回", async () => {
    for (const m of [0, 5, 10]) await sweepAt(jst("2036-12-27T09:00") + m * MINUTE);
    expect(ctx.http.calls.filter((c) => c.url.endsWith("/consumption"))).toHaveLength(1);
  });
  it("受付数が上限の目安に達したら、その日に 1 回だけ知らせる", async () => {
    const d = await seedHome(ctx, ["G1"]);
    await ctx.stub.authenticate(d.auth, "device");
    await sqlOf(ctx.stub, "UPDATE counters SET requests=49998");
    for (let i = 0; i < 5; i++) await ctx.stub.authenticate(d.auth, "device");
    await runUntil(ctx, ctx.clock.now + 1000);
    expect(adminTexts()).toHaveLength(1);
    expect(adminTexts()[0]).toContain("50000");
  });
});

describe("見回り", () => {
  it("アラームが消えていても、送信を再開する (Cron 経由)", async () => {
    const d = await seedHome(ctx, ["G1"]);
    await ctx.stub.createEvent(d.id, eventInput());
    await runInDurableObject(ctx.stub, (_c, state) => state.storage.deleteAlarm());
    await worker.scheduled(createScheduledController({ cron: "*/5 * * * *" }), testEnv);
    await runUntil(ctx, ctx.clock.now + 1000);
    expect(ctx.http.pushes).toHaveLength(1);
  });
  it("1 年を過ぎた履歴を消すが、返答待ちの通知は消さない", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const [old, open] = [eventInput(), eventInput()];
    await ctx.stub.createEvent(d.id, old);
    await ctx.stub.createEvent(d.id, open);
    await runUntil(ctx, ctx.clock.now + HOUR);
    await sqlOf(ctx.stub, "UPDATE events SET state='replied' WHERE id=?", old.event_id);
    await sweepAt(ctx.clock.now + 364 * DAY); expect(await sqlOf(ctx.stub, "SELECT id FROM events")).toHaveLength(2);
    await sweepAt(ctx.clock.now + 2 * DAY);
    expect(await sqlOf(ctx.stub, "SELECT id FROM events")).toEqual([{ id: open.event_id }]);
    expect(await sqlOf(ctx.stub, "SELECT DISTINCT event_id FROM deliveries")).toEqual([{ event_id: open.event_id }]);
  });
});
