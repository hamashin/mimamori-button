import { DurableObject } from "cloudflare:workers";
import { migrate } from "./migrations";
import type { Deps, Env } from "./types";

/** 設定・通知・送信待ちを持つ、ただ 1 つの Durable Object */
export class Core extends DurableObject<Env> {
  deps: Deps = { now: () => Date.now(), fetch: (input, init) => fetch(input, init) };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => { migrate(ctx.storage); });
  }
}

export function coreStub(env: Env): DurableObjectStub<Core> {
  return env.CORE.get(env.CORE.idFromName("main"), { locationHint: "apac" });
}
