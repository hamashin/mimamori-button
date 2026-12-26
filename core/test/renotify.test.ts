import { beforeEach, describe, expect, it } from "vitest";
import { call, eventInput, MINUTE, runUntil, seedHome, setupCore, sqlOf, T0, type Ctx } from "./helpers";

let ctx: Ctx;
beforeEach(async () => { ctx = await setupCore(); });
const PRIMARY = ["P1", "P2", "P3"];
const BACKUP = ["B1", "B2"];
const at = (min: number) => runUntil(ctx, T0 + min * MINUTE);
const texts = (to: string) => ctx.http.pushesTo(to).map((c) => c.body.messages[0].template.text as string);

async function pressed(over = {}) {
  const device = await seedHome(ctx, PRIMARY, BACKUP);
  const input = eventInput(over);
  await ctx.stub.createEvent(device.id, input);
  return { device, id: input.event_id, state: async () => (await ctx.stub.getEvent(device.id, input.event_id))!.state };
}

describe("返答がないとき", () => {
  it("主 3 人・予備 2 人なら、30 分で合計 27 通", async () => {
    const e = await pressed();
    await at(2.9); expect(ctx.http.pushes).toHaveLength(3);
    await at(3.1); expect(ctx.http.pushes).toHaveLength(6);
    await at(9.9); expect(ctx.http.pushes).toHaveLength(12);
    expect(ctx.http.pushesTo("B1")).toHaveLength(0);
    await at(10.1); expect(ctx.http.pushes).toHaveLength(17);
    await at(24 * 60); expect(ctx.http.pushes).toHaveLength(27);
    expect(await e.state()).toBe("notified");
  });

  it("2 回目以降は再通知と分かり、予備への最初の通知は初回の文になる", async () => {
    await pressed();
    await at(20.1);
    expect(texts("P1")[1]).toMatch(/^【緊急・再通知】/);
    expect(texts("B1").map((t) => t.split("】")[0])).toEqual(["【緊急", "【緊急・再通知"]);
  });

  it("30 分たったら、管理者へ 1 回だけ知らせる", async () => {
    await pressed();
    await at(29); expect(ctx.http.admin).toHaveLength(0);
    await at(24 * 60);
    expect(ctx.http.admin).toHaveLength(1);
    expect(ctx.http.admin[0]!.body.text).toContain("返答がありません");
  });

  it("LINE が 25 分止まって復旧したら、各宛先に 1 通だけ届く", async () => {
    await pressed();
    let up = false;
    const delivered: string[] = [];
    ctx.http.handler = (c) => {
      if (!c.url.endsWith("/message/push")) return undefined;
      if (up) delivered.push(c.body.to);
      return new Response("{}", { status: up ? 200 : 500 });
    };
    await at(25);
    up = true;
    await at(29);
    expect(delivered.sort()).toEqual([...BACKUP, ...PRIMARY]);
  });

  it("処理が長く止まって再通知の時刻を何度も過ぎても、再開時は 1 回分だけ送る", async () => {
    await pressed();
    await at(1);
    ctx.http.calls = [];
    ctx.clock.now = T0 + 21 * MINUTE;
    await runUntil(ctx, T0 + 22 * MINUTE);
    expect(ctx.http.pushes.map((c) => c.body.to).sort()).toEqual([...BACKUP, ...PRIMARY]);
  });
});

describe("訓練", () => {
  it("主な連絡先だけに 1 回届き、30 分で closed になる", async () => {
    const e = await pressed({ drill: true });
    await at(29); expect(await e.state()).toBe("notified");
    await at(60);
    expect(ctx.http.pushes.map((c) => c.body.to).sort()).toEqual(PRIMARY);
    expect(await e.state()).toBe("closed");
    expect(ctx.http.admin).toHaveLength(0);
  });

  it("訓練中に届いた本番の通知は、通常どおり通知と再通知をする", async () => {
    const e = await pressed({ drill: true });
    await at(1);
    ctx.http.calls = [];
    await ctx.stub.createEvent(e.device.id, eventInput());
    await at(60);
    expect(ctx.http.pushes).toHaveLength(27);
    expect(texts("P1").every((t) => t.startsWith("【緊急"))).toBe(true);
  });
});

describe("再押下", () => {
  const nudge = (e: { device: { auth: string }; id: string }) => call(`/v1/events/${e.id}/nudge`, { auth: e.device.auth, method: "POST" });

  it("すぐに主な連絡先へ送り、1 分に 1 回まで", async () => {
    const e = await pressed();
    await at(1);
    ctx.http.calls = [];
    const res = await nudge(e);
    expect(res.status).toBe(202);
    expect(((await res.json()) as any).event_id).toBe(e.id);
    expect((await nudge(e)).status).toBe(429);
    await at(1.1);
    expect(ctx.http.pushes.map((c) => c.body.to).sort()).toEqual(PRIMARY);
    expect(texts("P1")[0]).toContain("もう一度ボタンを押しました");
    await at(2.1);
    expect((await nudge(e)).status).toBe(202);
  });

  it("30 分を過ぎた後は全員に届く", async () => {
    const e = await pressed();
    await at(45);
    ctx.http.calls = [];
    expect((await nudge(e)).status).toBe(202);
    await at(46);
    expect(ctx.http.pushes).toHaveLength(5);
  });

  it("訓練、返答済み、終了した通知は 409、他の端末や存在しない通知は 404", async () => {
    const drill = await pressed({ drill: true });
    expect((await nudge(drill)).status).toBe(409);
    await sqlOf(ctx.stub, "UPDATE events SET drill=0, state='replied'");
    expect((await nudge(drill)).status).toBe(409);
    await sqlOf(ctx.stub, "UPDATE events SET state='closed'");
    expect((await nudge(drill)).status).toBe(409);
    expect((await nudge({ ...drill, id: crypto.randomUUID() })).status).toBe(404);
  });
});
