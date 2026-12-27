import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import type { Core } from "../src/core";
import { encrypt, issueCredential, lookupHash } from "../src/crypto";
import type { Env, Tier } from "../src/types";

export const testEnv = env as unknown as Env;
// 実際の時刻より先にして、アラームが試験の途中で勝手に動かないようにする
export const T0 = Date.parse("2036-12-26T21:14:00+09:00");
export const MINUTE = 60_000;

export interface Call { url: string; method: string; headers: Headers; body: any; raw: string }

const parseJson = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };

/** LINE と管理者用 Webhook の代役。通信は全部ここに記録する */
export class FakeHttp {
  calls: Call[] = [];
  /** 応答を差し替える。undefined を返すと既定の応答になる */
  handler: (c: Call) => Response | Promise<Response> | undefined = () => undefined;
  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input as RequestInfo, init);
    const text = await req.text();
    const c = { url: req.url, method: req.method, headers: req.headers, body: parseJson(text), raw: text };
    this.calls.push(c);
    return (await this.handler(c)) ?? Response.json({});
  };
  get pushes() { return this.calls.filter((c) => c.url.endsWith("/message/push")); }
  get admin() { return this.calls.filter((c) => c.url === "https://admin.example.com/hook"); }
  pushesTo(to: string) { return this.pushes.filter((c) => c.body.to === to); }
}

/** 試験ごとに新しい Core を作り、時刻と通信を差し替える */
export async function setupCore(name = "main") {
  const stub = testEnv.CORE.get(testEnv.CORE.idFromName(name));
  const clock = { now: T0 };
  const http = new FakeHttp();
  const background: Promise<void>[] = [];
  await runInDurableObject(stub, (core: Core) => {
    core.deps = { now: () => clock.now, fetch: http.fetch as typeof fetch, background: (work) => { background.push(work); } };
  });
  return { stub, clock, http, background };
}

export type Ctx = Awaited<ReturnType<typeof setupCore>>;
export const sqlOf = <T>(stub: Ctx["stub"], query: string, ...args: unknown[]): Promise<T[]> =>
  runInDurableObject(stub, (_c, state) => state.storage.sql.exec(query, ...args).toArray() as T[]);

export async function seedDevice(ctx: Ctx, callName = "お母さん") {
  const c = await issueCredential("dev");
  await sqlOf(ctx.stub, "INSERT INTO devices(id,name,call_name,salt,hash,created_at) VALUES(?,?,?,?,?,?)", c.id, callName, callName, c.salt, c.hash, ctx.clock.now);
  return { id: c.id, auth: `Bearer ${c.bearer}` };
}

export async function seedContact(ctx: Ctx, dest: string, name = dest, kind: "line_user" | "line_group" = "line_group") {
  const id = `con_${dest}`;
  await sqlOf(ctx.stub, "INSERT INTO contacts(id,name,kind,dest_enc,dest_lookup,created_at) VALUES(?,?,?,?,?,?)",
    id, name, kind, await encrypt(dest, testEnv.ENCRYPTION_KEY), await lookupHash(dest, testEnv.ENCRYPTION_KEY), ctx.clock.now);
  return id;
}

export const seedRoute = (ctx: Ctx, deviceId: string, contactId: string, tier: Tier = "primary") =>
  sqlOf(ctx.stub, "INSERT INTO routes(device_id,contact_id,tier) VALUES(?,?,?)", deviceId, contactId, tier);

/** 主な連絡先と予備を持つ端末をまとめて作る */
export async function seedHome(ctx: Ctx, primary: string[], backup: string[] = [], callName = "お母さん") {
  const device = await seedDevice(ctx, callName);
  for (const d of primary) await seedRoute(ctx, device.id, await seedContact(ctx, d), "primary");
  for (const d of backup) await seedRoute(ctx, device.id, await seedContact(ctx, d), "backup");
  return device;
}

/** 指定した時刻まで時計を進めながら、期限の来たアラームを順に動かす */
export async function runUntil(ctx: Ctx, until: number) {
  for (let i = 0; i < 5000; i++) {
    await Promise.all(ctx.background.splice(0)); // 受付の直後に始まった送信が終わるのを待つ
    const at = await runInDurableObject(ctx.stub, (_c, state) => state.storage.getAlarm());
    if (at === null || at > until) { ctx.clock.now = Math.max(ctx.clock.now, until); return; }
    ctx.clock.now = Math.max(ctx.clock.now, at);
    await runDurableObjectAlarm(ctx.stub);
  }
  throw new Error("アラームが止まらない");
}

export const eventInput = (over: Partial<{ event_id: string; pressed_at: number | null; elapsed_ms: number | null; drill: boolean }> = {}) =>
  ({ event_id: crypto.randomUUID(), pressed_at: null, elapsed_ms: 5000, drill: false, ...over });

export function call(path: string, init: { method?: string; auth?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Response> {
  return (exports as any).default.fetch(`https://core.example.com${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { ...(init.auth ? { authorization: init.auth } : {}), "content-type": "application/json", ...init.headers },
    body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
    redirect: "manual",
  });
}
