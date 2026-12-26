import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { Core } from "../src/core";
import type { Env } from "../src/types";

export const testEnv = env as unknown as Env;
export const T0 = Date.parse("2026-12-26T21:14:00+09:00");

export interface Call { url: string; method: string; headers: Headers; body: any }

/** LINE と管理者用 Webhook の代役。通信は全部ここに記録する */
export class FakeHttp {
  calls: Call[] = [];
  /** 応答を差し替える。undefined を返すと既定の応答になる */
  handler: (c: Call) => Response | Promise<Response> | undefined = () => undefined;
  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input as RequestInfo, init);
    const text = await req.text();
    const c = { url: req.url, method: req.method, headers: req.headers, body: text ? JSON.parse(text) : null };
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
  await runInDurableObject(stub, (core: Core) => {
    core.deps = { now: () => clock.now, fetch: http.fetch as typeof fetch };
  });
  return { stub, clock, http };
}
