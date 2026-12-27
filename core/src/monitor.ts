import { MINUTE } from "./schedule";

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const JST = 9 * HOUR;

/** 日本時間の日付。例: 2026-12-26 */
export const jstDay = (at: number): string => new Date(at + JST).toISOString().slice(0, 10);
export const utcDay = (at: number): string => new Date(at).toISOString().slice(0, 10);
/** その時刻を含む日の、日本時間の 0 時 */
export const jstDayStart = (at: number): number => Math.floor((at + JST) / DAY) * DAY - JST;

export type DeviceRow = { id: string; name: string; last_check_at: number | null; created_at: number };

export type CheckState = "off" | "never" | "ok" | "missing";

/** 尋ねられたときに答える端末の状態 */
export function checkState(d: { enabled: number; last_check_at: number | null }, now: number, silentMinutes: number): CheckState {
  if (!d.enabled) return "off";
  if (d.last_check_at === null) return "never";
  return now - d.last_check_at < silentMinutes * MINUTE ? "ok" : "missing";
}

/** 点検が途絶えた端末。days は途絶えてからの日数で、1 日ごとに知らせ直すために使う。登録しただけの端末は 1 日待つ */
export function missingChecks(devices: DeviceRow[], now: number, silentMinutes: number): { device: DeviceRow; from: number; days: number }[] {
  return devices.flatMap((device) => {
    const from = device.last_check_at ?? device.created_at;
    const limit = device.last_check_at === null ? DAY : silentMinutes * MINUTE;
    return now - from < limit ? [] : [{ device, from, days: Math.floor((now - from) / DAY) }];
  });
}
