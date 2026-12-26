import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { admin } from "./admin";
import { loadConfig } from "./config";
import { coreStub, type CheckInput, type CreateEventInput, type LineWebhookEvent } from "./core";
import { verifySignature } from "./line";
import type { Env } from "./types";

export { Core } from "./core";

type App = { Bindings: Env; Variables: { deviceId: string } };
const DEVICE_BODY_MAX = 4096;
const WEBHOOK_BODY_MAX = 256 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function jsonBody(c: Context): Promise<Record<string, unknown> | null> {
  try {
    const v: unknown = await c.req.json();
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

function parseEvent(b: Record<string, unknown> | null): CreateEventInput | null {
  if (!b || typeof b.event_id !== "string" || !UUID.test(b.event_id)) return null;
  const elapsed = b.elapsed_ms ?? null;
  if (elapsed !== null && !(Number.isSafeInteger(elapsed) && (elapsed as number) >= 0)) return null;
  const pressed = b.pressed_at ?? null;
  const at = pressed === null ? null : typeof pressed === "string" ? Date.parse(pressed) : NaN;
  if (Number.isNaN(at)) return null;
  const drill = b.drill ?? false;
  if (typeof drill !== "boolean") return null;
  return { event_id: b.event_id.toLowerCase(), pressed_at: at, elapsed_ms: elapsed as number | null, drill };
}

function parseCheck(b: Record<string, unknown> | null): CheckInput | null {
  if (!b || typeof b.firmware !== "string" || b.firmware.length > 32 || !Number.isSafeInteger(b.rssi)) return null;
  const battery = b.battery ?? null;
  if (battery !== null && !Number.isSafeInteger(battery)) return null;
  return { firmware: b.firmware, rssi: b.rssi as number, battery: battery as number | null };
}

const app = new Hono<App>();

/** 設定に不足があれば 500。配置の直後に気づけるようにする */
app.get("/healthz", (c) => {
  try { loadConfig(c.env); return c.json({ ok: true }); } catch { return c.json({ ok: false }, 500); }
});

const requireDevice = async (c: Context<App>, next: () => Promise<void>) => {
  const id = await coreStub(c.env).authenticate(c.req.header("authorization") ?? null, "device");
  if (!id) return c.json({ error: "unauthorized" }, 401);
  c.set("deviceId", id);
  await next();
};
app.use("/v1/events", requireDevice);
app.use("/v1/events/*", requireDevice);
app.use("/v1/checks", requireDevice);
app.use("/v1/agent/*", async (c, next) => {
  if (!(await coreStub(c.env).authenticate(c.req.header("authorization") ?? null, "agent"))) return c.json({ error: "unauthorized" }, 401);
  await next();
});
app.use("/v1/*", bodyLimit({ maxSize: DEVICE_BODY_MAX, onError: (c) => c.json({ error: "too_large" }, 413) }));

app.post("/v1/events", async (c) => {
  const input = parseEvent(await jsonBody(c));
  if (!input) return c.json({ error: "invalid" }, 400);
  const view = await coreStub(c.env).createEvent(c.get("deviceId"), input);
  return view ? c.json(view, 202) : c.json({ error: "conflict" }, 409);
});

app.get("/v1/events/:id", async (c) => {
  const view = await coreStub(c.env).getEvent(c.get("deviceId"), c.req.param("id").toLowerCase());
  return view ? c.json(view) : c.json({ error: "not_found" }, 404);
});

app.post("/v1/events/:id/nudge", async (c) => {
  const { status, view } = await coreStub(c.env).nudge(c.get("deviceId"), c.req.param("id").toLowerCase());
  return view ? c.json(view, 202) : c.json({ error: { 202: "", 404: "not_found", 409: "not_open", 429: "too_soon" }[status] }, status);
});

app.post("/v1/checks", async (c) => {
  const input = parseCheck(await jsonBody(c));
  return input ? c.json(await coreStub(c.env).recordCheck(c.get("deviceId"), input)) : c.json({ error: "invalid" }, 400);
});

app.get("/v1/agent/open-events", async (c) => c.json({ events: await coreStub(c.env).openEvents() }));
app.get("/v1/agent/backup", async (c) => c.json(await coreStub(c.env).exportBackup()));

app.route("/admin", admin);

app.post("/line/webhook", bodyLimit({ maxSize: WEBHOOK_BODY_MAX }), async (c) => {
  const raw = await c.req.text();
  if (!(await verifySignature(raw, c.req.header("x-line-signature") ?? null, loadConfig(c.env).lineSecret))) {
    return c.json({ error: "unauthorized" }, 401);
  }
  const { events = [] } = JSON.parse(raw) as { events?: LineWebhookEvent[] };
  if (events.length) await coreStub(c.env).handleWebhook(events);
  return c.json({ ok: true });
});

export default {
  fetch: app.fetch,
  async scheduled(_controller, env) { await coreStub(env).sweep(); },
} satisfies ExportedHandler<Env>;
