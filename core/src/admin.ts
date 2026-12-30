import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { verifyAccess } from "./access";
import { loadConfig } from "./config";
import { coreStub, type AdminPatch, type AdminResult, type RouteInput } from "./core";
import { parseEvents, type HookPatch } from "./hooks";
import type { BackupV1, Env } from "./types";

const NAME_MAX = 50;
const RESTORE_BODY_MAX = 20 * 1024 * 1024;

type App = { Bindings: Env };
export const admin = new Hono<App>();

admin.use("*", async (c, next) => {
  const deps = { now: () => Date.now(), fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) };
  if (!(await verifyAccess(c.req.raw, loadConfig(c.env), deps))) return c.json({ error: "forbidden" }, 403);
  // 他のサイトに置かれたフォームなどから操作されるのを防ぐ
  if (!["GET", "HEAD"].includes(c.req.method) && c.req.header("origin") !== new URL(c.req.url).origin) return c.json({ error: "forbidden" }, 403);
  await next();
  c.header("cache-control", "no-store");
  c.header("content-security-policy", "default-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'");
  c.header("x-content-type-options", "nosniff");
  c.header("referrer-policy", "no-referrer");
});
admin.use("/api/*", bodyLimit({ maxSize: RESTORE_BODY_MAX }));

const name = (v: unknown): string | null => {
  const s = typeof v === "string" ? v.trim() : "";
  return s && [...s].length <= NAME_MAX ? s : null;
};
const body = async (c: Context): Promise<any> => { try { return (await c.req.json()) ?? {}; } catch { return {}; } };
const invalid = (c: Context) => c.json({ error: "invalid" }, 400);
const STATUS = { ok: 200, not_found: 404, invalid: 400, no_primary: 400 } as const;
const respond = (c: Context, r: AdminResult) => c.json(r === "ok" ? { ok: true } : { error: r }, STATUS[r]);

const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);

/** 変更できる項目だけを受け付ける。知らない項目があれば拒否する */
function parsePatch(b: any, allowed: readonly string[]): AdminPatch | null {
  const keys = Object.keys(b);
  if (!keys.length || keys.some((k) => !allowed.includes(k))) return null;
  const patch: AdminPatch = {};
  if ("name" in b) { const v = name(b.name); if (!v) return null; patch.name = v; }
  if ("enabled" in b) { if (typeof b.enabled !== "boolean") return null; patch.enabled = b.enabled; }
  if ("press_sound" in b) { if (typeof b.press_sound !== "boolean") return null; patch.press_sound = b.press_sound; }
  if ("monthly" in b) { if (typeof b.monthly !== "boolean") return null; patch.monthly = b.monthly; }
  if ("sim_due" in b) { if (b.sim_due !== null && !isDate(b.sim_due)) return null; patch.sim_due = b.sim_due; }
  if ("number" in b) { if (b.number !== null && (typeof b.number !== "string" || b.number.length > NAME_MAX)) return null; patch.number = b.number; }
  return patch;
}

admin.get("/api/state", async (c) => c.json(await coreStub(c.env).adminState()));

admin.post("/api/devices", async (c) => {
  const b = await body(c);
  const n = Object.keys(b).every((k) => k === "name") ? name(b.name) : null;
  return n ? c.json(await coreStub(c.env).createDevice(n), 201) : invalid(c);
});
admin.post("/api/agents", async (c) => {
  const n = name((await body(c)).name);
  return n ? c.json(await coreStub(c.env).createAgent(n), 201) : invalid(c);
});
admin.post("/api/callers", async (c) => {
  const n = name((await body(c)).name);
  return n ? c.json(await coreStub(c.env).createCaller(n), 201) : invalid(c);
});
admin.post("/api/phones", async (c) => {
  const b = await body(c);
  const n = name(b.name);
  if (!n || typeof b.number !== "string" || b.number.length > NAME_MAX) return invalid(c);
  const r = await coreStub(c.env).createPhone(n, b.number);
  return "id" in r ? c.json(r, 201) : c.json(r, r.error === "duplicate" ? 409 : 400);
});
admin.post("/api/phones/:id/test", async (c) => respond(c, await coreStub(c.env).testCall(c.req.param("id"))));
admin.put("/api/devices/:id/phones", async (c) => {
  const b = await body(c);
  return Array.isArray(b) && b.every((id) => typeof id === "string") ? respond(c, await coreStub(c.env).setPhoneRoutes(c.req.param("id"), b)) : invalid(c);
});
for (const [table, allowed] of [["devices", ["name", "enabled", "press_sound"]], ["agents", ["name", "enabled"]], ["contacts", ["name", "enabled"]],
  ["callers", ["name", "enabled", "sim_due", "number"]], ["phones", ["name", "enabled", "monthly"]]] as const) {
  admin.patch(`/api/${table}/:id`, async (c) => {
    const patch = parsePatch(await body(c), allowed);
    return patch ? respond(c, await coreStub(c.env).adminPatch(table, c.req.param("id"), patch)) : invalid(c);
  });
  admin.delete(`/api/${table}/:id`, async (c) => {
    const r = await coreStub(c.env).adminDelete(table, c.req.param("id"));
    return r === "ok" ? c.json({ ok: true }) : c.json({ error: r }, r === "not_found" ? 404 : 409);
  });
}
admin.put("/api/devices/:id/routes", async (c) => {
  const b = await body(c);
  const ok = Array.isArray(b) && b.every((r) => typeof r?.contact_id === "string" && (r.tier === "primary" || r.tier === "backup"));
  return ok ? respond(c, await coreStub(c.env).setRoutes(c.req.param("id"), b as RouteInput[])) : invalid(c);
});
admin.post("/api/devices/:id/drill", async (c) => {
  const view = await coreStub(c.env).startDrill(c.req.param("id"));
  return typeof view === "string" ? c.json({ error: view }, view === "not_found" ? 404 : 429) : c.json(view, 202);
});
admin.post("/api/enroll-codes", async (c) => {
  const n = name((await body(c)).name);
  return n ? c.json(await coreStub(c.env).adminEnrollCode(n), 201) : invalid(c);
});
admin.post("/api/events/:id/close", async (c) => respond(c, await coreStub(c.env).closeEvent(c.req.param("id"))));

admin.post("/api/test-notice", async (c) =>
  (await coreStub(c.env).testNotice()) ? c.json({ ok: true }) : c.json({ error: "webhook_failed" }, 502));

admin.post("/api/hooks", async (c) => {
  const b = await body(c);
  const n = name(b.name);
  if (!n) return invalid(c);
  const r = await coreStub(c.env).createHook({ name: n, events: b.events, url: b.url, method: b.method, headers: b.headers, body: b.body }, new URL(c.req.url).hostname);
  return "id" in r ? c.json(r, 201) : c.json(r, 400);
});
admin.patch("/api/hooks/:id", async (c) => {
  const { events: rawEvents, ...rest } = await body(c);
  const events = rawEvents === undefined ? undefined : parseEvents(rawEvents);
  const patch = Object.keys(rest).length ? parsePatch(rest, ["name", "enabled"]) : {};
  if (events === null || !patch || (!events && !Object.keys(patch).length)) return invalid(c);
  return respond(c, await coreStub(c.env).patchHook(c.req.param("id"), { ...patch, ...(events && { events }) } as HookPatch));
});
admin.put("/api/hooks/:id/target", async (c) => {
  const b = await body(c);
  const r = await coreStub(c.env).setHookTarget(c.req.param("id"), { url: b.url, method: b.method, headers: b.headers, body: b.body }, new URL(c.req.url).hostname);
  return r === "ok" ? c.json({ ok: true }) : c.json({ error: r }, r === "not_found" ? 404 : 400);
});
admin.delete("/api/hooks/:id", async (c) => respond(c, await coreStub(c.env).deleteHook(c.req.param("id"))));
admin.post("/api/hooks/:id/test", async (c) => {
  const r = await coreStub(c.env).testHook(c.req.param("id"));
  if (!r) return c.json({ error: "not_found" }, 404);
  return r.ok ? c.json({ ok: true }) : c.json({ error: "hook_failed", detail: r.error }, 502);
});
admin.put("/api/devices/:id/hooks", async (c) => {
  const b = await body(c);
  return Array.isArray(b) && b.every((id) => typeof id === "string") ? respond(c, await coreStub(c.env).setHookRoutes(c.req.param("id"), b)) : invalid(c);
});

admin.get("/api/backup", async (c) => c.json(await coreStub(c.env).exportBackup()));
admin.post("/api/restore", async (c) => {
  const b = await body(c);
  const r = await coreStub(c.env).importBackup(b.backup as BackupV1, { replace: b.replace === true });
  return r.ok ? c.json({ ok: true }) : c.json({ error: r.error }, r.error === "not_empty" ? 409 : 400);
});

admin.get("*", async (c) => {
  const res = await c.env.ASSETS.fetch(c.req.raw);
  return new Response(res.body, res); // 後からヘッダーを足せるように作り直す
});
