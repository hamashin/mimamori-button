import { describe, expect, it } from "vitest";
import { resolvePressedAt, retryDelayMs } from "../src/schedule";

const now = Date.parse("2036-12-26T21:14:05+09:00");

it("再試行の間隔は 5・10・20・40・60 秒で、以後は 60 秒", () =>
  expect([1, 2, 3, 4, 5, 6, 100].map(retryDelayMs)).toEqual([5, 10, 20, 40, 60, 60, 60].map((s) => s * 1000)));

describe("押した日時", () => {
  it("端末の時刻を優先する", () => expect(resolvePressedAt(now - 60_000, 5_000, now)).toEqual({ at: now - 60_000, estimated: false }));
  it("未来の pressed_at は使わない", () => expect(resolvePressedAt(now + 600_000, 2_000, now)).toEqual({ at: now - 2_000, estimated: false }));
  it("時刻がなければ経過時間から計算する", () => expect(resolvePressedAt(null, 90_000, now)).toEqual({ at: now - 90_000, estimated: false }));
  it("どちらもなければ受信時刻とし、推定とする", () => expect(resolvePressedAt(null, null, now)).toEqual({ at: now, estimated: true }));
  it("何日も前の時刻もそのまま使う", () => expect(resolvePressedAt(now - 3 * 86_400_000, null, now).estimated).toBe(false));
  it("端末の時計が初期化されていたら使わない", () => expect(resolvePressedAt(0, 2_000, now)).toEqual({ at: now - 2_000, estimated: false }));
});
