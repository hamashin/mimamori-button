import { Hono } from "hono";
import type { Env } from "./types";

export { Core } from "./core";

const app = new Hono<{ Bindings: Env }>();
app.get("/healthz", (c) => c.json({ ok: true }));

export default app;
