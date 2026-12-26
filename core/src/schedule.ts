import type { Config } from "./config";
import type { Scope } from "./types";

const SECOND = 1000;
export const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

const RETRY_DELAYS = [5, 10, 20, 40, 60].map((s) => s * SECOND);
const FUTURE_TOLERANCE = 5 * MINUTE;
const PAST_LIMIT = 30 * DAY; // これより古い時刻は、端末の時計が狂っているとみなす

/** attempts 回目の送信に失敗した後、次に送るまでの時間 */
export function retryDelayMs(attempts: number): number {
  return RETRY_DELAYS[Math.min(attempts, RETRY_DELAYS.length) - 1]!;
}

/** 押した日時を決める。端末の時刻、経過時間、受信時刻の順に使う */
export function resolvePressedAt(pressedAt: number | null, elapsedMs: number | null, now: number): { at: number; estimated: boolean } {
  if (pressedAt !== null && pressedAt < now + FUTURE_TOLERANCE && pressedAt > now - PAST_LIMIT) return { at: pressedAt, estimated: false };
  if (elapsedMs !== null && elapsedMs < PAST_LIMIT) return { at: now - elapsedMs, estimated: false };
  return { at: now, estimated: true };
}

/** step 番目 (0 から) の再通知。残っていなければ null */
export function nextStep(cfg: Config["renotify"], step: number, receivedAt: number): { at: number; scope: Scope } | null {
  const s = cfg[step];
  return s ? { at: receivedAt + s.minute * MINUTE, scope: s.scope } : null;
}

/** 予備の連絡先を含める時刻になっているか */
export function backupIncluded(cfg: Config["renotify"], receivedAt: number, now: number): boolean {
  return cfg.some((s) => s.scope === "all" && now >= receivedAt + s.minute * MINUTE);
}
