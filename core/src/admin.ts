import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { verifyAccess } from "./access";
import { loadConfig } from "./config";
import { coreStub, type AdminPatch, type AdminResult, type RouteInput } from "./core";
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

/** 変更できる項目だけを受け付ける。知らない項目があれば拒否する */
function parsePatch(b: any, allowed: readonly string[]): AdminPatch | null {
  const keys = Object.keys(b);
  if (!keys.length || keys.some((k) => !allowed.includes(k))) return null;
  const patch: AdminPatch = {};
  for (const k of ["name", "call_name"] as const) if (k in b) { const v = name(b[k]); if (!v) return null; patch[k] = v; }
  if ("enabled" in b) { if (typeof b.enabled !== "boolean") return null; patch.enabled = b.enabled; }
  return patch;
}

admin.get("/api/state", async (c) => c.json(await coreStub(c.env).adminState()));

admin.post("/api/devices", async (c) => {
  const b = await body(c);
  const [n, callName] = [name(b.name), name(b.call_name)];
  return n && callName ? c.json(await coreStub(c.env).createDevice(n, callName), 201) : invalid(c);
});
admin.post("/api/agents", async (c) => {
  const n = name((await body(c)).name);
  return n ? c.json(await coreStub(c.env).createAgent(n), 201) : invalid(c);
});
for (const [table, allowed] of [["devices", ["name", "call_name", "enabled"]], ["agents", ["name", "enabled"]], ["contacts", ["name", "enabled"]]] as const) {
  admin.patch(`/api/${table}/:id`, async (c) => {
    const patch = parsePatch(await body(c), allowed);
    return patch ? respond(c, await coreStub(c.env).adminPatch(table, c.req.param("id"), patch)) : invalid(c);
  });
}
admin.put("/api/devices/:id/routes", async (c) => {
  const b = await body(c);
  const ok = Array.isArray(b) && b.every((r) => typeof r?.contact_id === "string" && (r.tier === "primary" || r.tier === "backup"));
  return ok ? respond(c, await coreStub(c.env).setRoutes(c.req.param("id"), b as RouteInput[])) : invalid(c);
});
admin.post("/api/devices/:id/drill", async (c) => {
  const view = await coreStub(c.env).startDrill(c.req.param("id"));
  return view ? c.json(view, 202) : c.json({ error: "not_found" }, 404);
});
admin.post("/api/enroll-codes", async (c) => {
  const n = name((await body(c)).name);
  return n ? c.json(await coreStub(c.env).adminEnrollCode(n), 201) : invalid(c);
});
admin.post("/api/events/:id/close", async (c) => respond(c, await coreStub(c.env).closeEvent(c.req.param("id"))));

admin.post("/api/test-notice", async (c) =>
  (await coreStub(c.env).testNotice()) ? c.json({ ok: true }) : c.json({ error: "webhook_failed" }, 502));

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
