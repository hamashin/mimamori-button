// 1 件の異常が、ほかの緊急通知を止めたり、届いたように見せたりしないこと
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { configProblems, loadConfig } from "../src/config";
import type { Core } from "../src/core";
import type { Env } from "../src/types";
import { call, eventInput, MINUTE, runUntil, seedContact, seedHome, setupCore, sqlOf, T0, testEnv, type Ctx } from "./helpers";

let ctx: Ctx;
beforeEach(async () => { ctx = await setupCore(); });
const at = (min: number) => runUntil(ctx, T0 + min * MINUTE);
const adminTexts = () => ctx.http.admin.map((c) => c.body.text as string);
const breakKey = (dest: string) => sqlOf(ctx.stub, "UPDATE contacts SET dest_enc='v1.AAAA.AAAA' WHERE id=?", `con_${dest}`);
const webhook = (type: string, dest: string, kind: "user" | "group" = "user") => ctx.stub.handleWebhook([
  { type, webhookEventId: crypto.randomUUID(), source: kind === "user" ? { type: "user", userId: dest } : { type: "group", groupId: dest } }]);
const press = async (deviceId: string) => { const i = eventInput(); await ctx.stub.createEvent(deviceId, i); return i.event_id; };
const state = async (deviceId: string, id: string) => (await ctx.stub.getEvent(deviceId, id))?.state;

describe("復号できない宛先", () => {
  it("失敗として管理者へすぐ知らせ、ほかの宛先には届ける", async () => {
    const d = await seedHome(ctx, ["G1", "G2"]);
    await breakKey("G1");
    await press(d.id);
    await at(1);
    expect(ctx.http.pushesTo("G2")).toHaveLength(1);
    expect(adminTexts().filter((t) => t.includes("【緊急】") && t.includes("G1") && t.includes("暗号鍵"))).toHaveLength(1);
  });

  it("見回りで見つけて 1 日 1 回知らせ、毎日の点検も異常を返す", async () => {
    const d = await seedHome(ctx, ["G1"]);
    await breakKey("G1");
    await ctx.stub.sweep(); await ctx.stub.sweep();
    await at(1);
    expect(adminTexts().filter((t) => t.includes("G1") && t.includes("暗号鍵"))).toHaveLength(1);
    expect((await ctx.stub.recordCheck(d.id, { firmware: "1", rssi: -50, battery: null })).line_ok).toBe(false);
  });

  it("別の鍵で書き出した内容には戻さず、元の設定を残す", async () => {
    await seedHome(ctx, ["G1"]);
    const backup = await ctx.stub.exportBackup();
    backup.tables.contacts![0]!.dest_enc = "v1.AAAA.AAAA";
    expect(await ctx.stub.importBackup(backup, { replace: true })).toEqual({ ok: false, error: "wrong_key" });
    expect((await sqlOf<{ dest_enc: string }>(ctx.stub, "SELECT dest_enc FROM contacts"))[0]!.dest_enc).not.toBe("v1.AAAA.AAAA");
  });
});

describe("ブロックされた個人", () => {
  beforeEach(() => seedContact(ctx, "U1", "太郎", "line_user"));
  const home = async () => {
    const d = await seedHome(ctx, []);
    await sqlOf(ctx.stub, "INSERT INTO routes(device_id,contact_id,tier) VALUES(?,'con_U1','primary')", d.id);
    return d;
  };

  it("LINE が 200 を返しても「送りました」にせず、管理者へ知らせる", async () => {
    const d = await home();
    await webhook("unfollow", "U1");
    const id = await press(d.id);
    await at(1);
    expect(await state(d.id, id)).toBe("sending");
    expect(adminTexts().some((t) => t.includes("【緊急】") && t.includes("太郎"))).toBe(true);
    expect((await ctx.stub.adminState()).contacts[0]).toMatchObject({ lost: true });
    expect((await ctx.stub.recordCheck(d.id, { firmware: "1", rssi: -50, battery: null })).line_ok).toBe(false);
  });

  it("ブロックが解除されたら元に戻る", async () => {
    const d = await home();
    await webhook("unfollow", "U1");
    await webhook("follow", "U1");
    const id = await press(d.id);
    await at(1);
    expect(await state(d.id, id)).toBe("notified");
  });
});

describe("管理者への通知", () => {
  it("LINE と管理者用 Webhook が 3 時間止まっても、復旧後に緊急の内容が届く", async () => {
    const d = await seedHome(ctx, ["G1"]);
    let up = false;
    const got: string[] = [];
    ctx.http.handler = (c) => { if (!up) return new Response("", { status: 503 }); if (c.url.includes("admin.example")) got.push(c.body.text); return undefined; };
    await press(d.id);
    await at(180);
    expect((await ctx.stub.adminState()).webhook_ok).toBe(false);
    up = true;
    await at(185);
    expect(got.some((t) => t.includes("【緊急】"))).toBe(true);
    expect((await ctx.stub.adminState()).webhook_ok).toBe(true);
  });

  it("届かない連絡先ごとに知らせる", async () => {
    const d = await seedHome(ctx, ["P1", "P2"]);
    ctx.http.handler = (c) => (c.url.endsWith("/push") ? new Response("", { status: c.body.to === "P1" ? 403 : 500 }) : undefined);
    await press(d.id);
    await at(2);
    for (const name of ["「P1」", "「P2」"]) expect(adminTexts().filter((t) => t.includes(name))).toHaveLength(1);
  });

  it("試し送りの成否をその場で返す", async () => {
    expect(await ctx.stub.testNotice()).toBe(true);
    ctx.http.handler = () => new Response("", { status: 404 });
    expect(await ctx.stub.testNotice()).toBe(false);
  });
});

it("前の送信が応答待ちでも、新しい通知はすぐに送る", async () => {
  const [d, other] = [await seedHome(ctx, ["G1"]), await seedHome(ctx, ["G2"])];
  let release = () => {};
  const blocked = new Promise<void>((r) => { release = r; });
  ctx.http.handler = async () => { await blocked; return Response.json({}); };
  await press(d.id);
  const alarm = runDurableObjectAlarm(ctx.stub); // 応答がないまま、アラームが動き続けている
  await press(other.id);
  for (let i = 0; i < 100 && ctx.http.pushes.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  const sent = ctx.http.pushes.length;
  release();
  await alarm;
  await at(1);
  expect(sent).toBe(2);
  expect(ctx.http.pushes).toHaveLength(2); // アラームと重なっても、同じ通知を 2 回送らない
});

it("1 件の再通知の処理が失敗しても、ほかの通知は送る", async () => {
  const [a, b] = [await seedHome(ctx, ["G1"]), await seedHome(ctx, ["G2"])];
  const [bad, good] = [await press(a.id), await press(b.id)];
  await at(1);
  await sqlOf(ctx.stub, "CREATE TRIGGER broken BEFORE UPDATE OF step ON events WHEN NEW.id='" + bad + "' BEGIN SELECT RAISE(ABORT, 'x'); END");
  ctx.http.calls = [];
  await at(4);
  const [row] = await sqlOf<{ n: number }>(ctx.stub, "SELECT COUNT(*) AS n FROM deliveries WHERE event_id=? AND kind='renotify' AND status='accepted'", good);
  expect(row!.n).toBe(1);
});

describe("設定の誤り", () => {
  it("緊急通知に関係しない項目が不正なら、既定値で動き、管理者へ知らせる", async () => {
    const broken = { ...testEnv, LINE_QUOTA_WARN: "", RETENTION_DAYS: "x" } as Env;
    expect(loadConfig(broken)).toMatchObject({ lineQuotaWarn: 150, retentionDays: 365 });
    expect(configProblems(broken)).toEqual(["LINE_QUOTA_WARN", "RETENTION_DAYS"]);
    expect(configProblems(testEnv)).toEqual([]);
    await runInDurableObject(ctx.stub, async (core: Core) => { Object.assign(core, { env: broken }); await core.sweep(); });
    await at(1);
    expect(adminTexts().some((t) => t.includes("LINE_QUOTA_WARN"))).toBe(true);
  });
});

describe("時刻の誤り", () => {
  it.each([
    ["小数の経過時間", { elapsed_ms: 5000.5 }], ["負の経過時間", { elapsed_ms: -1 }], ["大きすぎる経過時間", { elapsed_ms: Number.MAX_SAFE_INTEGER }],
    ["空の日時", { pressed_at: "" }], ["存在しない日時", { pressed_at: "2000-00-00T00:00:00Z" }], ["文字列の経過時間", { elapsed_ms: "5" }], ["数値の日時", { pressed_at: 5 }],
  ])("%s でも緊急通知を受け付ける", async (_n, over) => {
    const d = await seedHome(ctx, ["G1"]);
    const res = await call("/v1/events", { auth: d.auth, body: { ...eventInput(), ...over } });
    expect(res.status).toBe(202);
    expect(Math.abs(Date.parse(((await res.json()) as any).pressed_at) - T0)).toBeLessThan(10_000);
  });
});

it("名前を待つ間に対応済みになった通知を、返答ありに戻さない", async () => {
  const d = await seedHome(ctx, ["G1"]);
  const id = await press(d.id);
  await at(1);
  await runInDurableObject(ctx.stub, (core: Core) => {
    ctx.http.handler = async (c) => { if (c.url.includes("/member/")) await core.closeEvent(id); return Response.json({ displayName: "太郎" }); };
  });
  await ctx.stub.handleWebhook([{ type: "message", webhookEventId: "W", replyToken: "r", source: { type: "group", groupId: "G1", userId: "U1" }, message: { type: "text", text: "向かいます #1" } }]);
  expect(await state(d.id, id)).toBe("closed");
});
