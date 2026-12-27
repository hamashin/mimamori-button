import { beforeEach, describe, expect, it } from "vitest";
import { call, eventInput, MINUTE, runUntil, seedContact, seedHome, seedRoute, setupCore, sqlOf, type Ctx } from "./helpers";

let ctx: Ctx;
beforeEach(async () => { ctx = await setupCore(); });
const HOUR = 60 * MINUTE;
const advance = (ms: number) => runUntil(ctx, ctx.clock.now + ms);
const say = (text: string, group = "G1") => ctx.stub.handleWebhook([{
  type: "message", webhookEventId: crypto.randomUUID(), replyToken: "r", source: { type: "group", groupId: group, userId: "U1" }, message: { type: "text", text },
}]);
const texts = (to = "G1") => ctx.http.pushesTo(to).map((c) => (c.body.messages[0].altText ?? c.body.messages[0].text) as string);
const adminTexts = () => ctx.http.admin.map((c) => c.body.text as string);
const press = async (deviceId: string, over = {}) => { const i = eventInput(over); await ctx.stub.createEvent(deviceId, i); await advance(1000); return i.event_id; };
const status = { battery: 80, charging: true, in_service: true, app: "test" };

describe("「確認しました」だけのとき", () => {
  it("15 分後に主な連絡先へ尋ね、さらに 15 分動きがなければ管理者へ知らせる", async () => {
    const d = await seedHome(ctx, ["G1"], ["G2"]);
    await press(d.id);
    await say("確認しました #1");
    await advance(14 * MINUTE); expect(texts()).toHaveLength(1);
    await advance(2 * MINUTE);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain("対応できましたか");
    expect(ctx.http.pushes.at(-1)!.body.messages[0].template.actions.map((a: any) => a.text)).toEqual(["対応しました #1", "電話します #1", "向かいます #1"]);
    expect(texts("G2")).toHaveLength(0);
    expect(adminTexts()).toHaveLength(0);
    await advance(15 * MINUTE);
    expect(adminTexts()).toHaveLength(1);
    expect(adminTexts()[0]).toContain("確認しました");
    await advance(6 * HOUR);
    expect([texts().length, adminTexts().length]).toEqual([2, 1]);
  });
  it.each(["向かいます", "電話します", "対応しました"])("続けて「%s」と返れば尋ねない", async (label) => {
    const d = await seedHome(ctx, ["G1"]);
    const id = await press(d.id);
    await say("確認しました #1");
    await advance(5 * MINUTE);
    await say(`${label} #1`);
    await say("確認しました #1"); // 後から別の人が確認しても、尋ね直さない
    await advance(2 * HOUR);
    expect([texts().length, adminTexts().length]).toEqual([1, 0]);
    expect((await ctx.stub.getEvent(d.id, id))?.replies[1]?.text).toContain(label);
  });
  it("尋ねた後に返答があれば、管理者へは知らせない", async () => {
    const d = await seedHome(ctx, ["G1"]);
    await press(d.id);
    await say("確認しました #1"); await advance(16 * MINUTE);
    await say("対応しました #1"); await advance(2 * HOUR);
    expect(adminTexts()).toHaveLength(0);
  });
  it("何人が確認しても、最初の確認から 15 分後に 1 回だけ尋ねる", async () => {
    const d = await seedHome(ctx, ["G1"]);
    await press(d.id);
    await say("確認しました #1"); await advance(10 * MINUTE); await say("確認しました #1"); await advance(6 * MINUTE);
    expect(texts()).toHaveLength(2);
  });
  it("対応済みにした通知と訓練では尋ねない", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const id = await press(d.id);
    await say("確認しました #1"); await ctx.stub.closeEvent(id); await advance(1000);
    await press(d.id, { drill: true });
    await say("確認しました #2");
    const before = texts().length;
    await advance(2 * HOUR);
    expect([texts().length, adminTexts().length]).toEqual([before, 0]);
  });
});

describe("続けて届いた通知", () => {
  it("再通知が続く間は 1 件にまとめ、どちらの ID でも状態を返す", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const first = await press(d.id);
    await advance(MINUTE);
    const second = await press(d.id);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain("もう一度押されました");
    expect(await sqlOf(ctx.stub, "SELECT id FROM events")).toEqual([{ id: first }]);
    const res = await call(`/v1/events/${second}`, { auth: d.auth });
    expect([res.status, ((await res.json()) as any).state]).toEqual([200, "notified"]);
    await say("向かいます #1");
    expect((await ctx.stub.getEvent(d.id, second))?.state).toBe("replied");
  });
  it("まとめた ID を送り直しても増えず、他の端末には見せない", async () => {
    const [a, b] = [await seedHome(ctx, ["G1"]), await seedHome(ctx, ["G2"])];
    await press(a.id);
    const input = eventInput();
    for (let i = 0; i < 3; i++) await ctx.stub.createEvent(a.id, input);
    expect(await ctx.stub.createEvent(b.id, input)).toBeNull();
    expect(await ctx.stub.getEvent(b.id, input.event_id)).toBeNull();
    expect(await sqlOf(ctx.stub, "SELECT id FROM event_aliases")).toHaveLength(1);
  });
  it("40 件続けて届いても、LINE の通数を使い切らない", async () => {
    const d = await seedHome(ctx, ["G1"]);
    for (let i = 0; i < 40; i++) await ctx.stub.createEvent(d.id, eventInput());
    await advance(31 * MINUTE);
    expect(texts().length).toBeLessThanOrEqual(8);
  });
  it("返答の後、再通知を終えた後、別の端末、訓練の後は、新しい通知にする", async () => {
    const [a, b] = [await seedHome(ctx, ["G1"]), await seedHome(ctx, ["G2"])];
    await press(a.id, { drill: true }); await press(a.id); await press(b.id);
    await say("向かいます #2"); await press(a.id);
    await advance(31 * MINUTE); await press(a.id);
    expect(await sqlOf(ctx.stub, "SELECT id FROM events")).toHaveLength(5);
  });
  it("押し直しの再通知は、4 回目から 5 分に 1 回", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const id = await press(d.id);
    const results: number[] = [];
    for (let i = 0; i < 9; i++) { results.push((await ctx.stub.nudge(d.id, id)).status); await advance(MINUTE); }
    expect(results).toEqual([202, 202, 202, 429, 429, 429, 429, 202, 429]);
  });
  it("訓練は 1 台につき 1 日 20 回まで。緊急通知は止めない", async () => {
    const d = await seedHome(ctx, ["G1"]);
    let last = eventInput({ drill: true });
    for (let i = 0; i < 20; i++) { last = eventInput({ drill: true }); expect((await call("/v1/events", { auth: d.auth, body: last })).status).toBe(202); }
    expect((await call("/v1/events", { auth: d.auth, body: eventInput({ drill: true }) })).status).toBe(429);
    expect((await call("/v1/events", { auth: d.auth, body: last })).status).toBe(202); // 送り直しは受け付ける
    expect((await call("/v1/events", { auth: d.auth, body: eventInput() })).status).toBe(202);
    await advance(24 * HOUR);
    expect((await call("/v1/events", { auth: d.auth, body: eventInput({ drill: true }) })).status).toBe(202);
  });
});

describe("端末を使わない設定にしたとき", () => {
  it("返答待ちの通知、再通知、電話、読み上げを終え、受け取った人へ知らせる", async () => {
    const [d, other] = [await seedHome(ctx, ["G1"]), await seedHome(ctx, ["G2"])];
    const caller = `Bearer ${(await ctx.stub.createCaller("s")).bearer}`;
    const phone = (await ctx.stub.createPhone("a", "09000000001")) as { id: string };
    await ctx.stub.setPhoneRoutes(d.id, [phone.id]);
    await press(d.id); await press(other.id);
    expect(await ctx.stub.adminPatch("devices", d.id, { enabled: false })).toBe("ok");
    await advance(4 * MINUTE);
    expect(texts()).toHaveLength(2);
    expect(texts()[1]).toContain("終了");
    expect(((await (await call("/v1/caller/poll", { auth: caller, body: status })).json()) as any).call).toBeNull();
    expect((await ctx.stub.openEvents()).map((e) => e.number)).toEqual([2]); // もう 1 台には影響しない
  });
  it("「確認しました」の後の問い合わせもやめる。名前の変更だけでは終えない", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const id = await press(d.id);
    await ctx.stub.adminPatch("devices", d.id, { name: "新しい名前" });
    expect((await ctx.stub.getEvent(d.id, id))?.state).toBe("notified");
    await say("確認しました #1");
    await ctx.stub.adminPatch("devices", d.id, { enabled: false });
    await advance(2 * HOUR);
    expect(texts()).toHaveLength(1);
  });
});

describe("点検", () => {
  const check = { firmware: "1", rssi: -60, battery: 100 };
  const sweep = async () => { await ctx.stub.sweep(); await advance(1000); };
  it("3 時間届かなければ知らせ、続く間は 1 日ごとに知らせる", async () => {
    const d = await seedHome(ctx, ["G1"]);
    await ctx.stub.recordCheck(d.id, check);
    ctx.clock.now += 179 * MINUTE; await sweep(); expect(adminTexts()).toHaveLength(0);
    ctx.clock.now += 2 * MINUTE; await sweep(); await sweep(); expect(adminTexts()).toHaveLength(1);
    ctx.clock.now += 20 * HOUR; await sweep(); expect(adminTexts()).toHaveLength(1);
    ctx.clock.now += 2 * HOUR; await sweep(); expect(adminTexts()).toHaveLength(2);
    await ctx.stub.recordCheck(d.id, check); await advance(1000);
    expect(adminTexts()[2]).toContain("復旧");
  });
  it("登録したまま点検が 1 度もない端末は、1 日後に知らせる", async () => {
    await seedHome(ctx, ["G1"]);
    ctx.clock.now += 23 * HOUR; await sweep(); expect(adminTexts()).toHaveLength(0);
    ctx.clock.now += 2 * HOUR; await sweep(); expect(adminTexts()).toHaveLength(1);
  });
  it("電池が減っていたら 1 日 1 回知らせる。残量が分からなければ知らせない", async () => {
    const d = await seedHome(ctx, ["G1"]);
    for (const battery of [null, 51, 50, 3]) await ctx.stub.recordCheck(d.id, { ...check, battery });
    await advance(1000);
    expect(adminTexts()).toHaveLength(1);
    expect(adminTexts()[0]).toContain("50%");
  });
});

describe("削除", () => {
  const rows = async (table: string) => (await sqlOf(ctx.stub, `SELECT * FROM ${table}`)).length;
  it("使っているものは消せず、使わない設定にしたものだけを消せる", async () => {
    const d = await seedHome(ctx, ["G1"]);
    await seedRoute(ctx, d.id, await seedContact(ctx, "G9"), "backup");
    const phone = (await ctx.stub.createPhone("a", "09000000001")) as { id: string };
    await ctx.stub.setPhoneRoutes(d.id, [phone.id]);
    const made = { contacts: "con_G9", phones: phone.id, callers: (await ctx.stub.createCaller("s")).id, agents: (await ctx.stub.createAgent("h")).id } as const;
    for (const [table, id] of Object.entries(made) as [keyof typeof made, string][]) {
      expect(await ctx.stub.adminDelete(table, id)).toBe("in_use");
      await ctx.stub.adminPatch(table, id, { enabled: false });
      expect(await ctx.stub.adminDelete(table, id)).toBe("ok");
      expect(await ctx.stub.adminDelete(table, id)).toBe("not_found");
    }
    expect([await rows("contacts"), await rows("routes"), await rows("phones"), await rows("phone_routes"), await rows("callers"), await rows("agents")]).toEqual([1, 1, 0, 0, 0, 0]);
  });
  it("端末を消すと、その端末の履歴だけが消える", async () => {
    const [d, other] = [await seedHome(ctx, ["G1"]), await seedHome(ctx, ["G2"])];
    await press(d.id); await press(d.id); await press(other.id); await say("向かいます #1");
    await ctx.stub.adminPatch("devices", d.id, { enabled: false });
    expect(await ctx.stub.adminDelete("devices", d.id)).toBe("ok");
    expect([await rows("devices"), await rows("events"), await rows("event_aliases"), await rows("replies"), await rows("deliveries")]).toEqual([1, 1, 0, 0, 1]);
    await advance(HOUR);
  });
});
