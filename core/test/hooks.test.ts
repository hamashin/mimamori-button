import { runDurableObjectAlarm } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import openapi from "../../docs/hooks-openapi.json";
import { parseTarget, render, sign, type HookInput, type HookVars } from "../src/hooks";
import { eventInput, MINUTE, runUntil, seedHome, setupCore, sqlOf, T0, type Call, type Ctx } from "./helpers";

let ctx: Ctx;
beforeEach(async () => { ctx = await setupCore(); });

const URL1 = "https://hook.example.net/in?key=himitsu";
const isHook = (c: Call) => c.url.startsWith("https://hook.example.net/");
const hookCalls = () => ctx.http.calls.filter(isHook);
const ALL = ["pressed", "replied", "closed"] as const;
const OWN = "core.example.com";

async function addHook(over: Partial<HookInput> = {}) {
  const r = await ctx.stub.createHook({ name: "照明", events: [...ALL], url: URL1, ...over }, OWN);
  if (!("id" in r)) throw new Error(r.error);
  return r;
}
async function home(over: Partial<HookInput> = {}) {
  const device = await seedHome(ctx, ["G1"]);
  const hook = await addHook(over);
  expect(await ctx.stub.setHookRoutes(device.id, [hook.id])).toBe("ok");
  return { device, hook };
}
const reply = (number = 1) => ctx.stub.handleWebhook([{
  type: "message", webhookEventId: crypto.randomUUID(), replyToken: "r", source: { type: "group", groupId: "G1", userId: "U1" },
  message: { type: "text", text: `向かいます #${number}` },
}]);
const jobs = () => sqlOf<{ type: string; status: string; attempts: number; last_error: string | null }>(ctx.stub, "SELECT type, status, attempts, last_error FROM hook_jobs ORDER BY id");
const notices = async () => (await sqlOf<{ text: string }>(ctx.stub, "SELECT text FROM notices WHERE dedup_key LIKE 'hook:%'")).map((n) => n.text);

const vars: HookVars = {
  type: "replied", event_id: "e1", number: 12, device_id: "dev_1", device: '居間"1"', drill: false, pressed_at: "2026-12-26T21:14:00+09:00",
  time_estimated: false, occurred_at: "2026-12-26T21:15:00+09:00", text: "1 行目\n2 行目", reply: "向かいます", reply_name: "太郎",
};

describe("外部への知らせ", () => {
  it("押されたら標準の JSON を送り、署名を付ける", async () => {
    const { device, hook } = await home();
    const input = eventInput();
    await ctx.stub.createEvent(device.id, input);
    await runUntil(ctx, T0 + 1000);
    expect(hookCalls()).toHaveLength(1);
    const c = hookCalls()[0]!;
    expect([c.url, c.method, c.headers.get("content-type")]).toEqual([URL1, "POST", "application/json"]);
    expect(c.body).toEqual({
      type: "pressed", event_id: input.event_id, number: 1, device: { id: device.id, name: "お母さん" }, drill: false,
      pressed_at: "2036-12-26T21:13:55+09:00", time_estimated: false, occurred_at: "2036-12-26T21:14:00+09:00", reply: null,
      text: "【緊急】「お母さん」のボタンが押されました (12月26日(金) 21:13)",
    });
    const at = c.headers.get("x-mimamori-timestamp")!;
    expect(c.headers.get("x-mimamori-signature")).toBe(`sha256=${await sign(hook.secret, at, c.raw)}`);
    expect(c.headers.get("x-mimamori-id")).toMatch(/^[\w-]{36}$/);
  });

  it("返答と対応済みも順に知らせる。標準の内容に返答した人の名前は入れない", async () => {
    const { device } = await home();
    ctx.http.handler = (c) => (c.url.includes("/member/") ? Response.json({ displayName: "太郎" }) : undefined);
    const input = eventInput();
    await ctx.stub.createEvent(device.id, input);
    await runUntil(ctx, T0 + 1000);
    await reply();
    await runUntil(ctx, T0 + 2000);
    await ctx.stub.closeEvent(input.event_id);
    await runUntil(ctx, T0 + 3000);
    expect(hookCalls().map((c) => [c.body.type, c.body.reply])).toEqual([["pressed", null], ["replied", "向かいます"], ["closed", null]]);
    expect(hookCalls().map((c) => c.raw).join()).not.toContain("太郎");
  });

  it("選んだ種類だけ、その端末に結び付けた連携先だけを呼ぶ", async () => {
    const { device } = await home({ events: ["replied"] });
    await addHook({ url: "https://hook.example.net/other" });
    await ctx.stub.createEvent(device.id, eventInput());
    await runUntil(ctx, T0 + 1000);
    expect(hookCalls()).toEqual([]);
    await reply();
    await runUntil(ctx, T0 + 2000);
    expect(hookCalls().map((c) => c.url)).toEqual([URL1]);
  });

  it("使わない設定にすると、送信待ちもやめる", async () => {
    const { device, hook } = await home();
    ctx.http.handler = (c) => (isHook(c) ? new Response("", { status: 503 }) : undefined);
    await ctx.stub.createEvent(device.id, eventInput());
    await runUntil(ctx, T0 + 1000);
    expect(await ctx.stub.patchHook(hook.id, { enabled: false })).toBe("ok");
    const before = hookCalls().length;
    await runUntil(ctx, T0 + 60 * MINUTE);
    expect(hookCalls()).toHaveLength(before);
    expect((await jobs())[0]!.status).toBe("cancelled");
  });

  it("訓練は印を付け、自動で終わったことも知らせる", async () => {
    const { device } = await home();
    await ctx.stub.createEvent(device.id, eventInput({ drill: true }));
    await runUntil(ctx, T0 + 40 * MINUTE);
    expect(hookCalls().map((c) => [c.body.type, c.body.drill])).toEqual([["pressed", true], ["closed", true]]);
    expect(hookCalls()[0]!.body.text).toMatch(/^【訓練】/);
  });

  it("ヘッダーと本文を自由に決められる", async () => {
    const { device } = await home({ method: "PUT", headers: [["CF-Access-Client-Id", "a"], ["CF-Access-Client-Secret", "b"]], body: '{"content":"{{text}}","n":{{number}}}' });
    await ctx.stub.createEvent(device.id, eventInput());
    await runUntil(ctx, T0 + 1000);
    const c = hookCalls()[0]!;
    expect([c.method, c.headers.get("cf-access-client-id"), c.headers.get("cf-access-client-secret")]).toEqual(["PUT", "a", "b"]);
    expect(c.body).toEqual({ content: expect.stringContaining("お母さん"), n: 1 });
  });
});

describe("失敗したとき", () => {
  it("約 10 分間、同じ番号で送り直し、諦めたら管理者へ 1 回知らせる。URL は出さない", async () => {
    const { device } = await home();
    ctx.http.handler = (c) => (isHook(c) ? new Response("", { status: 503 }) : undefined);
    await ctx.stub.createEvent(device.id, eventInput());
    await runUntil(ctx, T0 + 9 * MINUTE);
    expect((await jobs())[0]).toMatchObject({ status: "pending", last_error: "HTTP 503" });
    await runUntil(ctx, T0 + 60 * MINUTE);
    expect((await jobs())[0]!.status).toBe("failed");
    const n = hookCalls().length;
    expect(n).toBeGreaterThan(5);
    expect(n).toBeLessThan(20);
    expect(new Set(hookCalls().map((c) => c.headers.get("x-mimamori-id"))).size).toBe(1);
    expect(await notices()).toHaveLength(1);
    expect((await notices())[0]).toContain("照明");
    expect((await notices())[0]).not.toContain("hook.example.net");
  });

  it.each([[400, "HTTP 400"], [302, "HTTP 302"]])("HTTP %s は送り直さない", async (status, error) => {
    const { device } = await home();
    ctx.http.handler = (c) => (isHook(c) ? new Response("", { status, headers: { location: "https://login.example.net/" } }) : undefined);
    await ctx.stub.createEvent(device.id, eventInput());
    await runUntil(ctx, T0 + MINUTE);
    expect((await jobs())[0]).toMatchObject({ status: "failed", attempts: 1, last_error: expect.stringContaining(error) });
    expect(hookCalls()).toHaveLength(1);
  });

  it("前の知らせが届くまで、同じ通知の次の知らせは待つ", async () => {
    const { device } = await home();
    ctx.http.handler = (c) => (isHook(c) && ctx.clock.now < T0 + MINUTE ? new Response("", { status: 503 }) : undefined);
    const input = eventInput();
    await ctx.stub.createEvent(device.id, input);
    await runUntil(ctx, T0 + 1000);
    await ctx.stub.closeEvent(input.event_id);
    await runUntil(ctx, T0 + 5 * MINUTE);
    const types = hookCalls().map((c) => c.body.type);
    expect(types.at(-1)).toBe("closed");
    expect(types.filter((t) => t === "closed")).toHaveLength(1);
    expect((await jobs()).map((j) => j.status)).toEqual(["sent", "sent"]);
  });

  it("連携先が応答しなくても、LINE の通知と再通知は遅れない", async () => {
    const { device } = await home();
    ctx.http.handler = (c) => (isHook(c) ? new Promise<Response>(() => {}) : undefined);
    await ctx.stub.createEvent(device.id, eventInput());
    await new Promise((r) => setTimeout(r, 50));
    expect(ctx.http.pushes).toHaveLength(1);
    ctx.clock.now = T0 + 3 * MINUTE;
    await runDurableObjectAlarm(ctx.stub); // 連携先を待たずに戻る
    expect(ctx.http.pushes).toHaveLength(2);
  });

  it("連携先の設定が読めなくても、緊急通知は送る", async () => {
    const { device } = await home();
    await sqlOf(ctx.stub, "UPDATE hooks SET config_enc='broken'");
    await ctx.stub.createEvent(device.id, eventInput());
    await runUntil(ctx, T0 + 1000);
    expect(ctx.http.pushes).toHaveLength(1);
    expect((await jobs())[0]!.status).toBe("failed");
  });

  it("送信待ちの表が壊れていても、緊急通知は送る", async () => {
    const { device } = await home();
    await sqlOf(ctx.stub, "ALTER TABLE hook_jobs RENAME TO broken_jobs");
    await ctx.stub.createEvent(device.id, eventInput());
    await runUntil(ctx, T0 + 1000);
    expect(ctx.http.pushes).toHaveLength(1);
  });
});

describe("登録", () => {
  it("URL、ヘッダーの値、本文、署名の鍵は暗号化して保存する", async () => {
    const hook = await addHook({ headers: [["Authorization", "Bearer naisho"]], body: '{"k":"naisho2"}' });
    const saved = JSON.stringify(await sqlOf(ctx.stub, "SELECT * FROM hooks"));
    for (const s of ["himitsu", "naisho", hook.secret]) expect(saved).not.toContain(s);
    const { hooks } = await ctx.stub.adminState();
    expect(hooks).toEqual([{ id: hook.id, name: "照明", enabled: true, events: [...ALL], host: "hook.example.net", method: "POST", headers: ["Authorization"], custom: true }]);
  });

  it("送り先を入れ直しても、署名の鍵は変わらない", async () => {
    const { device, hook } = await home();
    expect(await ctx.stub.setHookTarget(hook.id, { url: "https://hook.example.net/new" }, OWN)).toBe("ok");
    await ctx.stub.createEvent(device.id, eventInput());
    await runUntil(ctx, T0 + 1000);
    const c = hookCalls()[0]!;
    expect(c.url).toBe("https://hook.example.net/new");
    expect(c.headers.get("x-mimamori-signature")).toBe(`sha256=${await sign(hook.secret, c.headers.get("x-mimamori-timestamp")!, c.raw)}`);
  });

  it("登録できる数に上限がある。消せば空く", async () => {
    const hooks = [];
    for (let i = 0; i < 10; i++) hooks.push(await addHook());
    expect(await ctx.stub.createHook({ name: "x", events: ["pressed"], url: URL1 }, OWN)).toEqual({ error: "too_many" });
    expect(await ctx.stub.deleteHook(hooks[0]!.id)).toBe("ok");
    expect(await ctx.stub.deleteHook(hooks[0]!.id)).toBe("not_found");
    await addHook();
  });

  it("使っている連携先を消すと、結び付きと送信待ちもなくなる", async () => {
    const { device, hook } = await home();
    ctx.http.handler = (c) => (isHook(c) ? new Response("", { status: 503 }) : undefined);
    await ctx.stub.createEvent(device.id, eventInput());
    await runUntil(ctx, T0 + 1000);
    expect(await ctx.stub.deleteHook(hook.id)).toBe("ok");
    expect((await ctx.stub.adminState()).devices[0]!.hooks).toEqual([]);
    expect((await jobs())[0]!.status).toBe("cancelled");
  });

  it("試すと 1 回だけ送り、結果を返す", async () => {
    const hook = await addHook();
    expect(await ctx.stub.testHook(hook.id)).toEqual({ ok: true });
    expect(hookCalls()[0]!.body).toMatchObject({ type: "test", drill: true });
    ctx.http.handler = (c) => (isHook(c) ? new Response("", { status: 401 }) : undefined);
    expect(await ctx.stub.testHook(hook.id)).toEqual({ ok: false, error: "HTTP 401" });
    expect(await ctx.stub.testHook("hok_none")).toBeNull();
  });

  it("書き出しに含まれ、戻しても過去の知らせは送り直さない", async () => {
    const { device, hook } = await home();
    ctx.http.handler = (c) => (isHook(c) ? new Response("", { status: 503 }) : undefined);
    await ctx.stub.createEvent(device.id, eventInput());
    await runUntil(ctx, T0 + 1000);
    const backup = await ctx.stub.exportBackup();
    expect(await ctx.stub.importBackup(backup, { replace: true })).toEqual({ ok: true });
    const before = hookCalls().length;
    await runUntil(ctx, T0 + 20 * MINUTE);
    expect(hookCalls()).toHaveLength(before);
    expect((await ctx.stub.adminState()).devices[0]!.hooks).toEqual([hook.id]);
    backup.tables.hooks![0]!.config_enc = "v1.AAAA.AAAA";
    expect(await ctx.stub.importBackup(backup, { replace: true })).toEqual({ ok: false, error: "wrong_key" });
  });
});

describe("送り先の検査", () => {
  it.each([
    ["http://hook.example.net/", "bad_url"], ["ftp://x.example.net", "bad_url"], ["なし", "bad_url"], ["https://a:b@hook.example.net/", "bad_url"], [5, "bad_url"],
    ["https://192.168.1.5/", "private_url"], ["https://[::1]/", "private_url"], ["https://localhost/", "private_url"], ["https://nas/", "private_url"],
    ["https://ha.home.lan/", "private_url"], ["https://ha.local./", "private_url"], ["https://Core.example.com/v1/events", "bad_url"],
  ])("%s は %s", (url, error) => expect(parseTarget({ url }, OWN)).toEqual({ error }));

  it.each([
    [{ headers: [["Host", "x"]] }, "bad_header"], [{ headers: [["X-Mimamori-Id", "x"]] }, "bad_header"], [{ headers: [["a b", "x"]] }, "bad_header"],
    [{ headers: [["A", "x\r\nB: y"]] }, "bad_header"], [{ headers: [["A", "あ"]] }, "bad_header"], [{ headers: "x" }, "bad_header"],
    [{ body: '{"text":{{text}}}' }, "bad_body"], [{ body: "x".repeat(4001) }, "bad_body"], [{ body: '{"a":"{{nazo}}"}' }, "bad_body"],
    [{ method: "GET", body: "{}" }, "bad_body"], [{ method: "DELETE" }, "invalid"],
  ])("%j は %s", (over, error) => expect(parseTarget({ url: URL1, ...over }, OWN)).toEqual({ error }));

  it("正しければ形をそろえて返す", () => expect(parseTarget({ url: ` ${URL1} `, body: "  " }, OWN)).toEqual({ url: URL1, method: "POST", headers: [], body: null }));
});

describe("本文の埋め込み", () => {
  const target = (body: string | null, type?: string) => ({ url: URL1, method: "POST" as const, headers: (type ? [["Content-Type", type]] : []) as [string, string][], body });
  it("JSON では引用符と改行を崩さない", () =>
    expect(JSON.parse(render(target('{"t":"{{text}}","d":"{{device}}","who":"{{reply_name}}","drill":{{drill}}}'), vars)!)).toEqual({ t: vars.text, d: vars.device, who: "太郎", drill: false }));
  it("フォームでは URL 用に変換する", () =>
    expect(new URLSearchParams(render(target("m={{text}}&d={{device}}", "application/x-www-form-urlencoded"), vars)!).get("d")).toBe(vars.device));
  it("そのほかの形式では、そのまま入れる", () => expect(render(target("{{text}}", "text/plain"), vars)).toBe(vars.text));
  it("埋め込んだ文字の中の記号は、もう一度は置き換えない", () =>
    expect(render(target("{{device}}", "text/plain"), { ...vars, device: "{{reply_name}}" })).toBe("{{reply_name}}"));
  it("GET は本文なし", () => expect(render({ ...target(null), method: "GET" }, vars)).toBeNull());
});

it("署名は、手順書の Python の例と同じ値になる", async () =>
  expect(await sign("kagi", "1798287240", '{"t":"訓練"}')).toBe("36d3da6354a4be1ca5d56fffcddde7a1bfd8f80fe4a9b5f239d134c697a7e050"));

describe("API 仕様書 (docs/hooks-openapi.json)", () => {
  const schema = openapi.components.schemas.Notification;
  const typeOf = (v: unknown) => (v === null ? "null" : Number.isInteger(v) ? "integer" : typeof v);
  function matches(value: Record<string, unknown>, s: { required: string[]; properties: Record<string, any> }) {
    expect(Object.keys(value).sort()).toEqual(Object.keys(s.properties).sort());
    expect([...s.required].sort()).toEqual(Object.keys(s.properties).sort());
    for (const [k, p] of Object.entries(s.properties)) {
      expect([p.type].flat(), k).toContain(typeOf(value[k]));
      if (p.enum) expect(p.enum).toContain(value[k]);
      if (p.format === "date-time") expect(value[k]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+09:00$/);
      if (p.properties) matches(value[k] as Record<string, unknown>, p);
    }
  }

  it("実際に送る 4 種類の本文とヘッダーが、仕様書と一致する", async () => {
    const { device, hook } = await home();
    const input = eventInput();
    await ctx.stub.createEvent(device.id, input);
    await runUntil(ctx, T0 + 1000);
    await reply();
    await runUntil(ctx, T0 + 2000);
    await ctx.stub.closeEvent(input.event_id);
    await runUntil(ctx, T0 + 3000);
    await ctx.stub.testHook(hook.id);
    expect(hookCalls().map((c) => c.body.type)).toEqual(schema.properties.type.enum);
    for (const c of hookCalls()) {
      matches(c.body, schema);
      for (const p of openapi.webhooks.notification.post.parameters) {
        const pattern = "pattern" in p.schema ? p.schema.pattern! : "^[0-9a-f-]{36}$";
        expect(c.headers.get(p.name)).toMatch(new RegExp(pattern));
      }
    }
  });

  it("仕様書の見本も、仕様書の形に合う", () => matches(openapi.webhooks.notification.post.requestBody.content["application/json"].example, schema));
});
