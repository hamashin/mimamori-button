import { beforeEach, describe, expect, it } from "vitest";
import { issueCredential } from "../src/crypto";
import type { AgentEvent, BackupV1 } from "../src/types";
import { call, eventInput, MINUTE, runUntil, seedHome, setupCore, sqlOf, T0, type Ctx } from "./helpers";

let ctx: Ctx;
beforeEach(async () => { ctx = await setupCore(); });

async function seedAgent(c = ctx) {
  const a = await issueCredential("agt");
  await sqlOf(c.stub, "INSERT INTO agents(id,name,salt,hash,created_at) VALUES(?,?,?,?,?)", a.id, "ホームラボ", a.salt, a.hash, c.clock.now);
  return `Bearer ${a.bearer}`;
}
const open = async (auth: string) => ((await (await call("/v1/agent/open-events", { auth })).json()) as { events: AgentEvent[] }).events;

describe("読み上げる通知", () => {
  it("返答待ちの通知を読み上げ文つきで返す", async () => {
    const [auth, d] = [await seedAgent(), await seedHome(ctx, ["G1"])];
    expect(await open(auth)).toEqual([]);
    const input = eventInput({ elapsed_ms: 0 });
    await ctx.stub.createEvent(d.id, input);
    await runUntil(ctx, T0);
    expect(await open(auth)).toEqual([{
      event_id: input.event_id, number: 1, state: "notified", drill: false,
      speech: "緊急です。お母さんのボタンが21時14分に押されました。すぐに確認してください。", reply_speech: null,
    }]);
    await runUntil(ctx, T0 + 24 * 60 * MINUTE);
    expect((await open(auth)).map((e) => e.state)).toEqual(["notified"]); // 返答があるまで残り続ける
  });

  it("返答から 2 分以内は返答の文を返し、2 分を過ぎると消える", async () => {
    const [auth, d] = [await seedAgent(), await seedHome(ctx, ["G1"])];
    const input = eventInput();
    await ctx.stub.createEvent(d.id, input);
    await sqlOf(ctx.stub, "INSERT INTO replies(webhook_event_id,event_id,contact_id,name,label,at) VALUES('w',?,'con_G1','太郎','向かいます',?)", input.event_id, T0);
    await sqlOf(ctx.stub, "UPDATE events SET state='replied', ended_at=?", T0);
    ctx.clock.now = T0 + 2 * MINUTE;
    expect((await open(auth))[0]).toMatchObject({ state: "replied", reply_speech: "太郎さんが向かいます。" });
    ctx.clock.now = T0 + 2 * MINUTE + 1;
    expect(await open(auth)).toEqual([]);
  });

  it("端末の鍵ではホームラボ用 API を使えず、逆も 401", async () => {
    const [auth, d] = [await seedAgent(), await seedHome(ctx, ["G1"])];
    for (const p of ["/v1/agent/open-events", "/v1/agent/backup"]) {
      expect((await call(p, { auth: d.auth })).status).toBe(401);
      expect((await call(p)).status).toBe(401);
    }
    expect((await call("/v1/events", { auth, body: eventInput() })).status).toBe(401);
  });
});

describe("バックアップ", () => {
  async function filled() {
    const d = await seedHome(ctx, ["G1"], ["G2"]);
    await ctx.stub.createEvent(d.id, eventInput());
    await runUntil(ctx, T0 + 4 * MINUTE);
    await ctx.stub.createEvent(d.id, eventInput({ drill: true }));
    const auth = await seedAgent();
    const res = await call("/v1/agent/backup", { auth });
    expect(res.status).toBe(200);
    return { d, auth, raw: await res.clone().text(), backup: (await res.json()) as BackupV1 };
  }

  it("平文の宛先と鍵を含まない", async () => {
    const { code } = await ctx.stub.createEnrollCode("親族");
    const source = { type: "group", groupId: "secret-dest" };
    await ctx.stub.handleWebhook([{ type: "message", webhookEventId: "w", source, message: { type: "text", text: `登録 ${code}` } }]);
    const { d, auth, raw } = await filled();
    expect(raw).toContain("親族");
    expect(raw).not.toContain("secret-dest");
    for (const a of [d.auth, auth]) expect(raw).not.toContain(a.split(".")[1]);
  });

  it("空の Core に戻すと、設定と履歴と鍵が使え、通知番号も続きになる", async () => {
    const { d, backup } = await filled();
    const other = { ...(await setupCore("other")) } as Ctx;
    await other.stub.importBackup(backup, { replace: false });
    for (const t of ["devices", "contacts", "routes", "replies"]) {
      expect(await sqlOf(other.stub, `SELECT * FROM ${t}`)).toEqual(await sqlOf(ctx.stub, `SELECT * FROM ${t}`));
    }
    expect(await other.stub.authenticate(d.auth, "device")).toBe(d.id);
    expect((await other.stub.createEvent(d.id, eventInput()))!.number).toBe(3);
    await runUntil(other, other.clock.now + 1000);
    expect(other.http.pushes.map((c) => c.body.to)).toEqual(["G1"]);
  });

  it("復元しても過去の通知を再送しない", async () => {
    const { backup } = await filled();
    const other = { ...(await setupCore("other")) } as Ctx;
    await other.stub.importBackup(backup, { replace: false });
    await runUntil(other, T0 + 120 * MINUTE);
    expect(other.http.calls).toHaveLength(0);
    expect((await sqlOf<{ state: string }>(other.stub, "SELECT state FROM events")).map((e) => e.state)).toEqual(["closed", "closed"]);
  });

  it("データがある Core への復元は、replace なしでは拒否する", async () => {
    const { backup } = await filled();
    const other = { ...(await setupCore("other")) } as Ctx;
    const x = await seedHome(other, ["X1"]);
    expect(await other.stub.importBackup(backup, { replace: false })).toEqual({ ok: false, error: "not_empty" });
    expect(await other.stub.authenticate(x.auth, "device")).toBe(x.id);
    expect(await other.stub.importBackup(backup, { replace: true })).toEqual({ ok: true });
    expect(await other.stub.authenticate(x.auth, "device")).toBeNull();
  });

  it("形式や版が違うもの、知らない列を含むものは拒否し、元のデータを残す", async () => {
    const { d, backup } = await filled();
    const bad = [{ ...backup, version: 2 }, { ...backup, schema: 99 }, { version: 1 },
      { ...backup, tables: { ...backup.tables, devices: [{ "id) VALUES('x'); --": 1 }] } }];
    for (const b of bad) expect(await ctx.stub.importBackup(b as any, { replace: true })).toEqual({ ok: false, error: "invalid" });
    expect(await ctx.stub.authenticate(d.auth, "device")).toBe(d.id);
  });
});
