import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { migrate } from "../src/migrations";
import { setupCore } from "./helpers";

const tables = (sql: SqlStorage) =>
  sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").toArray().map((r) => r.name);

it("移行は 2 回実行しても同じ版になる", async () => {
  const { stub } = await setupCore();
  await runInDurableObject(stub, (_c, state) => {
    expect(migrate(state.storage)).toBe(4);
    expect(migrate(state.storage)).toBe(4);
    expect(tables(state.storage.sql)).toEqual(expect.arrayContaining(["devices", "events", "deliveries", "replies", "notices"]));
  });
});

it("途中で失敗した移行は版を進めず、表も残さない", async () => {
  const { stub } = await setupCore("broken");
  await runInDurableObject(stub, (_c, state) => {
    const before = migrate(state.storage);
    const broken = [...Array(before).fill(""), "CREATE TABLE half(id TEXT); CREATE TABLE broken("];
    expect(() => migrate(state.storage, broken)).toThrow();
    expect(migrate(state.storage)).toBe(before);
    expect(tables(state.storage.sql)).not.toContain("half");
  });
});

it("/healthz は 200", async () => {
  const res = await (exports as any).default.fetch("https://core.example.com/healthz");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
});
