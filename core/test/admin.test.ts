import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { call, eventInput, MINUTE, runUntil, seedContact, seedHome, setupCore, sqlOf, T0, type Ctx } from "./helpers";

let ctx: Ctx;
let key: CryptoKey, otherKey: CryptoKey, jwks: object;
beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  key = pair.privateKey;
  otherKey = (await generateKeyPair("RS256")).privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" }] };
});
beforeEach(async () => {
  ctx = await setupCore();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    expect(new Request(input as RequestInfo).url).toBe("https://team.example.com/cdn-cgi/access/certs");
    return Response.json(jwks);
  });
  return () => vi.restoreAllMocks();
});

function jwt(over: { aud?: string; iss?: string; exp?: string; signer?: CryptoKey } = {}) {
  return new SignJWT({ email: "admin@example.com" }).setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(over.iss ?? "https://team.example.com").setAudience(over.aud ?? "test-aud").setIssuedAt()
    .setExpirationTime(over.exp ?? "1h").sign(over.signer ?? key);
}
async function admin(path: string, body?: unknown, method?: string, headers: Record<string, string> = {}) {
  return call(`/admin/api${path}`, {
    method, body, headers: { "cf-access-jwt-assertion": await jwt(), origin: "https://core.example.com", ...headers },
  });
}
const state = async () => (await (await admin("/state")).json()) as any;

describe("管理画面の保護", () => {
  it.each(["/admin", "/admin/", "/admin/app.js", "/admin/api/state"])("Access の署名がない %s は 403", async (path) =>
    expect((await call(path)).status).toBe(403));

  it("宛先違い・発行元違い・期限切れ・別の鍵の署名は 403、正しい署名は 200", async () => {
    const bad = [await jwt({ aud: "x" }), await jwt({ iss: "https://evil.example.com" }), await jwt({ exp: "-1m" }), await jwt({ signer: otherKey }), "a.b.c"];
    for (const token of bad) expect((await call("/admin/api/state", { headers: { "cf-access-jwt-assertion": token } })).status).toBe(403);
    expect((await admin("/state")).status).toBe(200);
  });

  it("別のサイトからの変更は 403", async () => {
    for (const origin of ["https://evil.example.com", "null", ""]) {
      expect((await admin("/devices", { name: "a" }, "POST", { origin })).status).toBe(403);
    }
    expect(await sqlOf(ctx.stub, "SELECT id FROM devices")).toHaveLength(0);
  });
});

describe("端末と連絡先", () => {
  it("端末の鍵は登録時だけ返り、そのまま使える。一覧には出ない", async () => {
    const res = await admin("/devices", { name: "実家の居間" });
    expect(res.status).toBe(201);
    const { id, bearer } = (await res.json()) as any;
    expect(await ctx.stub.authenticate(`Bearer ${bearer}`, "device")).toBe(id);
    const s = await state();
    expect(s.devices[0]).toMatchObject({ id, name: "実家の居間", enabled: true, routes: [], last_check_at: null });
    expect(JSON.stringify(s)).not.toMatch(/salt|hash|dest/);
    expect(JSON.stringify(s)).not.toContain(bearer.split(".")[1]);
  });

  it("ホームラボの鍵も発行できる", async () => {
    const { id, bearer } = (await (await admin("/agents", { name: "ホームラボ" })).json()) as any;
    expect(await ctx.stub.authenticate(`Bearer ${bearer}`, "agent")).toBe(id);
  });

  it("通知先を置き換える", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const c = await seedContact(ctx, "G2");
    expect((await admin(`/devices/${d.id}/routes`, [{ contact_id: "con_G1", tier: "backup" }, { contact_id: c, tier: "primary" }], "PUT")).status).toBe(200);
    expect((await state()).devices[0].routes).toEqual([{ contact_id: "con_G1", tier: "backup" }, { contact_id: "con_G2", tier: "primary" }]);
  });

  it("主な連絡先が 0 件になる変更は 400 で、元のまま残る", async () => {
    const d = await seedHome(ctx, ["G1"], ["G2"]);
    expect((await admin(`/devices/${d.id}/routes`, [], "PUT")).status).toBe(400);
    expect((await admin(`/devices/${d.id}/routes`, [{ contact_id: "con_G2", tier: "backup" }], "PUT")).status).toBe(400);
    expect((await admin("/contacts/con_G1", { enabled: false }, "PATCH")).status).toBe(400);
    expect((await admin("/contacts/con_G2", { enabled: false }, "PATCH")).status).toBe(200);
    const s = await state();
    expect(s.devices[0].routes).toHaveLength(2);
    expect(s.contacts.map((c: any) => c.enabled)).toEqual([true, false]);
  });

  it("名前と有効・無効を変える。無効にした端末は使えない", async () => {
    const d = await seedHome(ctx, ["G1"]);
    expect((await admin(`/devices/${d.id}`, { name: "寝室", enabled: false }, "PATCH")).status).toBe(200);
    expect((await state()).devices[0]).toMatchObject({ name: "寝室", enabled: false });
    expect(await ctx.stub.authenticate(d.auth, "device")).toBeNull();
  });

  it.each([
    ["POST", "/devices", { name: "" }], ["POST", "/devices", { name: "a", call_name: "b" }], ["POST", "/agents", { name: "あ".repeat(51) }],
    ["PUT", "/devices/X/routes", [{ contact_id: "con_none", tier: "primary" }]], ["PUT", "/devices/X/routes", [{ contact_id: "con_G1", tier: "vip" }]],
    ["PUT", "/devices/X/routes", [{ contact_id: "con_G1", tier: "primary" }, { contact_id: "con_G1", tier: "backup" }]],
    ["PATCH", "/devices/X", { enabled: "no" }], ["PATCH", "/devices/X", {}], ["PATCH", "/devices/X", { salt: "x" }],
  ])("%s %s %j は 400", async (method, path, body) => {
    const d = await seedHome(ctx, ["G1"]);
    expect((await admin(path.replace("X", d.id), body, method)).status).toBe(400);
  });

  it("存在しない端末は 404", async () => {
    expect((await admin("/devices/dev_none", { name: "a" }, "PATCH")).status).toBe(404);
    expect((await admin("/devices/dev_none/drill", {})).status).toBe(404);
    expect((await admin("/events/none/close", {})).status).toBe(404);
  });

  it("登録番号を発行する", async () => {
    const r = (await (await admin("/enroll-codes", { name: "親族グループ" })).json()) as any;
    expect(r.code).toMatch(/^\d{8}$/);
    expect(r.expires_at).toBe("2036-12-26T21:24:00+09:00");
  });
});

describe("通知の操作", () => {
  it("対応済みにすると再通知が止まり、closed になる", async () => {
    const d = await seedHome(ctx, ["G1"], ["G2"]);
    const input = eventInput();
    await ctx.stub.createEvent(d.id, input);
    await runUntil(ctx, T0 + MINUTE);
    expect((await admin(`/events/${input.event_id}/close`, {})).status).toBe(200);
    ctx.http.calls = [];
    await runUntil(ctx, T0 + 120 * MINUTE);
    // 通知を受け取った連絡先にだけ、対応済みになったことを 1 回知らせる
    expect(ctx.http.calls.map((c) => [c.body.to, c.body.messages[0].text])).toEqual([["G1", "「お母さん」の通知 #1 は対応済みになりました"]]);
    expect((await ctx.stub.getEvent(d.id, input.event_id))?.state).toBe("closed");
  });

  it("対応済みを 2 回押しても、知らせるのは 1 回", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const input = eventInput();
    await ctx.stub.createEvent(d.id, input);
    await runUntil(ctx, T0 + 1000);
    ctx.http.calls = [];
    for (let i = 0; i < 2; i++) expect((await admin(`/events/${input.event_id}/close`, {})).status).toBe(200);
    await runUntil(ctx, T0 + MINUTE);
    expect(ctx.http.pushes).toHaveLength(1);
  });

  it("管理画面からの訓練は【訓練】で始まり、履歴でも区別できる", async () => {
    const d = await seedHome(ctx, ["G1"]);
    expect((await admin(`/devices/${d.id}/drill`, {})).status).toBe(202);
    await runUntil(ctx, T0 + 1000);
    expect(ctx.http.pushes[0]!.body.messages[0].template.text).toMatch(/^【訓練】/);
    expect((await state()).events[0]).toMatchObject({
      number: 1, drill: true, device: "お母さん", state: "notified",
      deliveries: [{ contact: "G1", kind: "first", status: "accepted", error: null, attempts: 1 }],
    });
  });

  it("履歴は新しい順に、端末ごとに 30 件まで。ほかの家の訓練に押し出されない", async () => {
    const quiet = await seedHome(ctx, ["G1"]), busy = await seedHome(ctx, ["G2"]);
    await ctx.stub.createEvent(quiet.id, eventInput({ drill: true }));
    for (let i = 0; i < 32; i++) await ctx.stub.createEvent(busy.id, eventInput({ drill: true }));
    const { events } = await state();
    expect([events.length, events[0].number, events[0].device_id, events[29].number]).toEqual([31, 33, busy.id, 4]);
    expect([events[30].number, events[30].device_id]).toEqual([1, quiet.id]);
  });

  it("使わない設定にしたものだけを消せる", async () => {
    const d = await seedHome(ctx, ["G1"]);
    expect((await admin(`/devices/${d.id}`, undefined, "DELETE")).status).toBe(409);
    await admin(`/devices/${d.id}`, { enabled: false }, "PATCH");
    expect((await admin(`/devices/${d.id}`, undefined, "DELETE")).status).toBe(200);
    expect((await admin(`/devices/${d.id}`, undefined, "DELETE")).status).toBe(404);
  });

  it("書き出しと復元", async () => {
    const d = await seedHome(ctx, ["G1"]);
    const backup = await (await admin("/backup")).json();
    expect((await admin("/restore", { backup })).status).toBe(409);
    expect((await admin("/restore", { backup: {}, replace: true })).status).toBe(400);
    expect((await admin("/restore", { backup, replace: true })).status).toBe(200);
    expect(await ctx.stub.authenticate(d.auth, "device")).toBe(d.id);
  });
});

describe("アイコンの公開", () => {
  it("公開するアイコンは静的ファイルとして配り、Worker では扱わない。管理画面の中のファイルは守る", async () => {
    expect((await call("/icon.png")).status).toBe(404); // Worker を通すと、鍵のない要求で無料枠が減る
    expect((await call("/admin/line-icon-green.png")).status).toBe(403);
  });
});

describe("電話の設定", () => {
  it("発信スマホと掛け先を登録し、順番を決めて試せる。番号は末尾 4 桁だけを返す", async () => {
    const device = await seedHome(ctx, ["G1"]);
    const caller = (await (await admin("/callers", { name: "発信スマホ" })).json()) as any;
    expect(caller.bearer).toMatch(/^cal_[\w-]+\.[\w-]+$/);
    const add = async (name: string, number: unknown) => admin("/phones", { name, number });
    const phone = (await (await add("太郎", "090-0000-1234")).json()) as any;
    expect((await add("太郎", "09000001234")).status).toBe(409);
    for (const n of ["110", "0120123456", "", 5]) expect((await add("x", n)).status).toBe(400);

    expect((await admin(`/devices/${device.id}/phones`, [phone.id], "PUT")).status).toBe(200);
    expect((await admin(`/devices/${device.id}/phones`, [phone.id, phone.id], "PUT")).status).toBe(400);
    expect((await admin(`/devices/${device.id}/phones`, ["ph_x"], "PUT")).status).toBe(400);
    expect((await admin(`/devices/dev_x/phones`, [], "PUT")).status).toBe(404);
    expect((await admin(`/phones/${phone.id}/test`, {})).status).toBe(200);
    expect((await admin(`/phones/${phone.id}`, { monthly: true }, "PATCH")).status).toBe(200);
    expect((await admin(`/callers/${caller.id}`, { sim_due: "2037-02-28" }, "PATCH")).status).toBe(200);
    for (const sim_due of ["2037-02-30", "明日", 5]) expect((await admin(`/callers/${caller.id}`, { sim_due }, "PATCH")).status).toBe(400);
    expect((await admin(`/callers/${caller.id}`, { number: "090-0000-5678" }, "PATCH")).status).toBe(200);
    for (const number of ["110", "", 5]) expect((await admin(`/callers/${caller.id}`, { number }, "PATCH")).status).toBe(400);
    expect((await admin(`/phones/${phone.id}`, { number: "09000005678" }, "PATCH")).status).toBe(400);

    const s = await state();
    expect(s.phones).toEqual([{ id: phone.id, name: "太郎", enabled: true, monthly: true, last4: "1234" }]);
    expect(s.callers[0]).toMatchObject({ name: "発信スマホ", sim_due: "2037-02-28", last_seen_at: null, last4: "5678" });
    expect(JSON.stringify(s)).not.toContain("0000567");
    expect(s.devices[0].phones).toEqual([phone.id]);
    expect(s.phone_tests).toHaveLength(1);
    expect(JSON.stringify(s)).not.toContain("0000123");
    expect(JSON.stringify(s)).not.toContain(caller.bearer.split(".")[1]);
  });

  it("使わなくした発信スマホの鍵は通らない", async () => {
    const caller = (await (await admin("/callers", { name: "発信スマホ" })).json()) as any;
    const poll = () => call("/v1/caller/poll", { auth: `Bearer ${caller.bearer}`, body: { battery: 50, charging: false, in_service: true, app: "t" } });
    expect((await poll()).status).toBe(200);
    await admin(`/callers/${caller.id}`, { enabled: false }, "PATCH");
    expect((await poll()).status).toBe(401);
  });
});

describe("外部連携の設定", () => {
  it("登録、端末との結び付け、変更、試し、削除ができる。URL と鍵は状態に出さない", async () => {
    const device = await seedHome(ctx, ["G1"]);
    const input = { name: "照明", events: ["pressed", "closed"], url: "https://hook.example.net/in?key=himitsu", headers: [["Authorization", "naisho"]] };
    const res = await admin("/hooks", input);
    expect(res.status).toBe(201);
    const { id, secret } = (await res.json()) as any;
    expect(secret).toMatch(/^[\w-]{43}$/);
    expect((await admin(`/devices/${device.id}/hooks`, [id], "PUT")).status).toBe(200);
    expect((await admin(`/devices/${device.id}/hooks`, [id, id], "PUT")).status).toBe(400);
    expect((await admin(`/devices/${device.id}/hooks`, ["hok_x"], "PUT")).status).toBe(400);
    expect((await admin("/devices/dev_x/hooks", [], "PUT")).status).toBe(404);
    expect((await admin(`/hooks/${id}`, { name: "玄関の照明", events: ["pressed"] }, "PATCH")).status).toBe(200);
    expect((await admin(`/hooks/${id}/target`, { url: "https://hook.example.net/b" }, "PUT")).status).toBe(200);
    const s = await state();
    expect(s.hooks).toEqual([{ id, name: "玄関の照明", enabled: true, events: ["pressed"], host: "hook.example.net", method: "POST", headers: [], custom: false }]);
    expect(s.devices[0].hooks).toEqual([id]);
    expect(JSON.stringify(s)).not.toMatch(/himitsu|naisho|config_enc/);
    expect(JSON.stringify(s)).not.toContain(secret);

    expect((await admin(`/hooks/${id}/test`, {})).status).toBe(200);
    ctx.http.handler = () => new Response("", { status: 500 });
    const failed = await admin(`/hooks/${id}/test`, {});
    expect([failed.status, await failed.json()]).toEqual([502, { error: "hook_failed", detail: "HTTP 500" }]);
    expect((await admin("/hooks/hok_x/test", {})).status).toBe(404);
    expect((await admin(`/hooks/${id}`, undefined, "DELETE")).status).toBe(200);
    expect((await state()).hooks).toEqual([]);
  });

  it.each([
    ["POST", "/hooks", { name: "a", events: ["pressed"], url: "https://192.168.0.2/" }], ["POST", "/hooks", { name: "a", events: [], url: "https://a.example.net/" }],
    ["POST", "/hooks", { name: "", events: ["pressed"], url: "https://a.example.net/" }], ["POST", "/hooks", { name: "a", events: ["boom"], url: "https://a.example.net/" }],
    ["PATCH", "/hooks/X", {}], ["PATCH", "/hooks/X", { config_enc: "x" }], ["PATCH", "/hooks/X", { events: [] }], ["PUT", "/hooks/X/target", { url: "http://a.example.net/" }],
  ])("%s %s %j は 400", async (method, path, body) => {
    const { id } = (await (await admin("/hooks", { name: "a", events: ["pressed"], url: "https://a.example.net/" })).json()) as any;
    expect((await admin(path.replace("X", id), body, method)).status).toBe(400);
  });
});
