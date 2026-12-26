import { expect, it } from "vitest";
import { verifyAccess } from "../src/access";
import { loadConfig } from "../src/config";
import { testEnv } from "./helpers";

it.each([{ ACCESS_AUD: "" }, { ACCESS_TEAM_DOMAIN: "" }])("%j が未設定なら、署名があっても拒否し、通信もしない", async (over) => {
  const deps = { now: () => Date.now(), fetch: (() => { throw new Error("通信した"); }) as unknown as typeof fetch };
  const req = new Request("https://core.example.com/admin", { headers: { "cf-access-jwt-assertion": "a.b.c" } });
  expect(await verifyAccess(req, loadConfig({ ...testEnv, ...over }), deps)).toBeNull();
});
