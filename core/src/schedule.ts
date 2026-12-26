const SECOND = 1000;
const MINUTE = 60 * SECOND;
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
  if (elapsedMs !== null) return { at: now - elapsedMs, estimated: false };
  return { at: now, estimated: true };
}
