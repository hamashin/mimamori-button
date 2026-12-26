import { MINUTE } from "./schedule";

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const JST = 9 * HOUR;

/** 日本時間の日付。例: 2026-12-26 */
export const jstDay = (at: number): string => new Date(at + JST).toISOString().slice(0, 10);
export const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);
/** その時刻を含む日の、日本時間の 0 時 */
export const jstDayStart = (at: number): number => Math.floor((at + JST) / DAY) * DAY - JST;

export type DeviceRow = { id: string; call_name: string; name: string; last_check_at: number | null; created_at: number };

/** 今日の期限までに点検が届いていない端末。今日登録した端末は、まだ点検の時刻を迎えていないことがあるので除く */
export function missingChecks(devices: DeviceRow[], now: number, deadlineHour: number): DeviceRow[] {
  const start = jstDayStart(now);
  if (now < start + deadlineHour * HOUR) return [];
  return devices.filter((d) => d.created_at < start && (d.last_check_at ?? 0) < start);
}
