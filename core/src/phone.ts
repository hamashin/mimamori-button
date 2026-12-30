import type { Config } from "./config";
import { decrypt, encrypt, lookupHash } from "./crypto";
import { jstDay } from "./monitor";
import { MINUTE } from "./schedule";
import type { Deps } from "./types";

const SECOND = 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const EVENT_LIFETIME = DAY; // これより古い通知には、後からつながった発信スマホでもかけない
const REPORT_GRACE = 90 * SECOND; // 呼び出しと通話の時間を過ぎてから、結果を待つ時間
const STATUS_INTERVAL = 5 * MINUTE; // 発信スマホの状態を書き込む間隔
const TEST_LIFETIME = HOUR;
const FAILURES_WARN = 2;
const NO_SERVICE_WARN = 15 * MINUTE;
const SETUP_GRACE = 30 * MINUTE; // 登録の途中では、掛け先がないことを知らせない
const MONTHLY = { lastDay: 3, fromHour: 11, untilHour: 19 }; // 1 日に発信スマホが止まっていても、3 日までは試す
const SIM_REMIND_DAYS = [0, 3] as const; // 最初の予告の日数は設定で決める

export type CallReport = "dialing" | "answered" | "ended" | "no_answer" | "failed";
export const CALL_REPORTS: readonly string[] = ["dialing", "answered", "ended", "no_answer", "failed"] satisfies CallReport[];
/** 発信スマホの状態。incoming_at は、折り返しなどの着信があった時刻 */
export interface CallerStatus { battery: number; charging: boolean; in_service: boolean; app: string; incoming_at: number | null }
export interface CallJob { id: string; number: string; ring_seconds: number; talk_seconds: number; test: boolean }

type CallRow = {
  n: number; id: string; event_id: string | null; phone_id: string; caller_id: string | null; round: number; kind: "event" | "test" | "monthly";
  status: string; created_at: number; assigned_at: number | null; answered_at: number | null; ended_at: number | null;
};
type CallerRow = { id: string; name: string; last_seen_at: number | null; status_json: string | null; no_service_since: number | null; sim_due: string | null };
type OpenEvent = { id: string; number: number; call_name: string; device_id: string; last_nudge_at: number | null };

export interface PhoneHost {
  sql: SqlStorage; storage: DurableObjectStorage;
  deps(): Deps; config(): Config;
  notice(dedupKey: string, text: string): void;
  noticed(dedupKey: string): boolean;
}

/** 数字だけの番号にする。かけてはいけない番号と、形の違う番号は null。アプリ側でも同じ判定をする */
export function normalizeNumber(value: string): string | null {
  const n = value.normalize("NFKC").replace(/[\s()‐-―−-]/g, "");
  if (/^0(?:120|170|180|570|990|800)/.test(n)) return null; // 無料通話、情報料のかかる番号、案内用の番号
  return /^0[5-9]0\d{8}$/.test(n) || /^0[1-9][1-9]\d{7}$/.test(n) ? n : null;
}

/**
 * 電話での呼び出し。発信スマホが取りに来たときに、次の 1 件を決める。
 * ここが失敗しても LINE の送信と再通知に影響しないように、Core からは独立した処理として呼ぶ。
 */
export class Phone {
  constructor(private readonly host: PhoneHost) {}

  private get now(): number { return this.host.deps().now(); }
  private all<T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]): T[] {
    return this.host.sql.exec<T>(query, ...args).toArray();
  }

  // ---- 発信スマホとのやり取り ----

  async poll(callerId: string, status: CallerStatus): Promise<CallJob | null> {
    this.seen(callerId, status);
    // 番号を読み取れない相手は飛ばすので、掛け先の数だけ試せば足りる
    const tries = this.all("SELECT 1 AS x FROM phones").length + 1;
    for (let i = 0; i < tries; i++) {
      const row = this.host.storage.transactionSync(() => this.take(callerId));
      if (!row) return null;
      const number = await this.numberOf(row.phone_id);
      const { callRingSeconds, callAnswerWaitSeconds } = this.host.config();
      if (number) return { id: row.id, number, ring_seconds: callRingSeconds, talk_seconds: callAnswerWaitSeconds, test: row.kind !== "event" };
      this.finish(row.id, "failed");
      this.host.notice(`phone-key:${row.phone_id}:${jstDay(this.now)}`, "電話の掛け先の番号を読み取れません。暗号鍵を元に戻すか、掛け先を登録し直してください");
    }
    return null;
  }

  /** 状態を受け取り、このまま続けてよいかを返す。他の発信スマホの発信なら null */
  report(callerId: string, id: string, status: CallReport): boolean | null {
    this.expire();
    const [c] = this.all<CallRow>("SELECT * FROM calls WHERE id=? AND caller_id=?", id, callerId);
    if (!c) return null;
    if (c.ended_at !== null) return false;
    if (status === "dialing" || status === "answered") {
      if (c.event_id && !this.all("SELECT 1 AS x FROM events WHERE id=? AND state IN ('sending','notified')", c.event_id).length) {
        this.finish(c.id, "cancelled");
        return false;
      }
      if (c.status !== status && c.status !== "answered") {
        this.host.sql.exec("UPDATE calls SET status=?, answered_at=? WHERE id=?", status, status === "answered" ? this.now : null, c.id);
      }
      return true;
    }
    this.finish(c.id, status === "ended" ? (c.answered_at === null ? "no_answer" : "done") : status);
    if (status === "failed") this.warnFailures(callerId);
    return false;
  }

  private finish(id: string, status: string): void {
    this.host.sql.exec("UPDATE calls SET status=?, ended_at=? WHERE id=?", status, this.now, id);
  }

  /** 結果が返らない発信と、かけられないまま時間の過ぎた試しの発信を終わらせる */
  private expire(): void {
    const { callRingSeconds, callAnswerWaitSeconds } = this.host.config();
    const limit = this.now - (callRingSeconds + callAnswerWaitSeconds) * SECOND - REPORT_GRACE;
    this.host.sql.exec("UPDATE calls SET status='failed', ended_at=? WHERE ended_at IS NULL AND assigned_at < ?", this.now, limit);
    for (const c of this.all<{ id: string; name: string | null }>(
      `UPDATE calls SET status='failed', ended_at=? WHERE status='queued' AND created_at < ?
       RETURNING id, (SELECT name FROM phones WHERE id=phone_id) AS name`, this.now, this.now - TEST_LIFETIME)) {
      this.host.notice(`test-call:${c.id}`, `「${c.name ?? "不明"}」への試しの電話をかけられませんでした。発信スマホの電源と通信を確かめてください`);
    }
  }

  /** 次にかける 1 件を決めて、割り当てる */
  private take(callerId: string): CallRow | null {
    this.expire();
    const [active] = this.all<CallRow>("SELECT * FROM calls WHERE ended_at IS NULL AND assigned_at IS NOT NULL LIMIT 1");
    if (active && active.caller_id !== callerId) return null;
    if (active?.status === "assigned") {
      if (!active.event_id || this.openEvents().some((e) => e.id === active.event_id)) return active; // 応答が届かなかった
      this.finish(active.id, "cancelled");
    } else if (active) {
      this.finish(active.id, "failed"); // かけている途中で、アプリが再起動した
    }

    const events = this.openEvents().map((e) => ({ e, calls: this.all<CallRow>("SELECT * FROM calls WHERE event_id=? ORDER BY n", e.id) }));
    // かけた回数の少ない通知を先にし、別の家の通知を長く待たせない
    for (const { e, calls } of events.sort((a, b) => a.calls.length - b.calls.length || a.e.number - b.e.number)) {
      const next = this.next(e, calls);
      if (next) return this.assign(callerId, this.insert("event", next.phoneId, next.round, e.id));
    }
    const [test] = this.all<{ id: string }>("SELECT id FROM calls WHERE status='queued' ORDER BY n LIMIT 1");
    return test ? this.assign(callerId, test.id) : null;
  }

  private openEvents(): OpenEvent[] {
    return this.all<OpenEvent>(
      `SELECT id, number, call_name, device_id, last_nudge_at FROM events
       WHERE drill=0 AND state IN ('sending','notified') AND received_at <= ? AND received_at > ? ORDER BY number`,
      this.now - this.host.config().callStartMinutes * MINUTE, this.now - EVENT_LIFETIME);
  }

  private next(e: OpenEvent, calls: CallRow[]): { phoneId: string; round: number } | null {
    const { callRounds, callRoundPauseSeconds, callAnswerWaitSeconds } = this.host.config();
    const pause = callRoundPauseSeconds * SECOND;
    const phones = this.all<{ id: string }>(
      "SELECT p.id FROM phone_routes r JOIN phones p ON p.id=r.phone_id WHERE r.device_id=? AND p.enabled=1 ORDER BY r.position", e.device_id).map((p) => p.id);
    if (!phones.length) return null;
    const last = calls.at(-1);
    if (last?.answered_at && this.now < last.answered_at + callAnswerWaitSeconds * SECOND) return null;

    let round = last?.round ?? 1;
    const done = new Set(calls.filter((c) => c.round === round).map((c) => c.phone_id));
    let phoneId = phones.find((p) => !done.has(p));
    if (!phoneId && last) {
      const again = e.last_nudge_at !== null && e.last_nudge_at > last.created_at; // 終えた後に、もう一度ボタンが押された
      if (round % callRounds === 0 && !again) {
        this.host.notice(`event:${e.id}:calls:${round}`, `【緊急】「${e.call_name}」の通知 #${e.number} について電話を ${callRounds} 巡かけましたが、LINE での返答がありません`);
        return null;
      }
      if (this.now < last.ended_at! + pause) return null;
      round++;
      phoneId = phones[0];
    }
    // 別の通知でかけたばかりの相手に、続けてかけない
    const recent = this.all("SELECT 1 AS x FROM calls WHERE phone_id=? AND ended_at > ? AND kind='event'", phoneId!, this.now - pause).length > 0;
    return recent ? null : { phoneId: phoneId!, round };
  }

  private insert(kind: CallRow["kind"], phoneId: string, round: number, eventId: string | null): string {
    const id = `call_${crypto.randomUUID()}`;
    this.host.sql.exec("INSERT INTO calls(id, event_id, phone_id, round, kind, status, created_at) VALUES (?, ?, ?, ?, ?, 'queued', ?)", id, eventId, phoneId, round, kind, this.now);
    return id;
  }

  private assign(callerId: string, id: string): CallRow {
    return this.all<CallRow>("UPDATE calls SET status='assigned', caller_id=?, assigned_at=? WHERE id=? RETURNING *", callerId, this.now, id)[0]!;
  }

  private warnFailures(callerId: string): void {
    const ended = this.all<{ id: string; status: string }>("SELECT id, status FROM calls WHERE caller_id=? AND ended_at IS NOT NULL ORDER BY n DESC LIMIT 50", callerId);
    const good = ended.findIndex((c) => c.status !== "failed");
    const failures = good < 0 ? ended : ended.slice(0, good);
    if (failures.length < FAILURES_WARN) return;
    this.host.notice(`caller-fail:${callerId}:${failures.at(-1)!.id}`, "電話の発信に続けて失敗しています。発信スマホの SIM、電波、通話の設定を確かめてください");
  }

  private seen(id: string, s: CallerStatus): void {
    const now = this.now;
    const c = this.host.sql.exec<CallerRow>("SELECT * FROM callers WHERE id=?", id).one();
    const last = c.last_seen_at;
    if (s.incoming_at !== null) this.host.notice(`caller-incoming:${id}:${s.incoming_at}`, `「${c.name}」に着信がありました。折り返しの電話かもしれません。この番号では電話を受けられません`);
    const before = c.status_json ? (JSON.parse(c.status_json) as { in_service: boolean }) : null;
    if (last !== null && now - last < STATUS_INTERVAL && before?.in_service === s.in_service) return;
    const { battery, charging, in_service, app } = s;
    this.host.sql.exec("UPDATE callers SET last_seen_at=?, status_json=?, no_service_since=? WHERE id=?",
      now, JSON.stringify({ battery, charging, in_service, app }), in_service ? null : (c.no_service_since ?? now), id);
    if (battery <= this.host.config().callerBatteryWarn) {
      this.host.notice(`caller-battery:${id}:${jstDay(now)}`, `「${c.name}」の電池が残り ${battery}% です。充電を確かめてください`);
    }
    if (last !== null && this.host.noticed(`caller-silent:${id}:${last}`)) this.host.notice(`caller-back:${id}:${last}`, `「${c.name}」との接続が復旧しました`);
  }

  // ---- 見回り ----

  sweep(): void {
    const now = this.now;
    const { callerSilentMinutes, simRemindDays } = this.host.config();
    this.expire();
    const today = jstDay(now);
    for (const c of this.all<CallerRow>("SELECT * FROM callers WHERE enabled=1")) {
      if (c.last_seen_at !== null && c.last_seen_at < now - callerSilentMinutes * MINUTE) {
        this.host.notice(`caller-silent:${c.id}:${c.last_seen_at}`, `「${c.name}」との接続が途絶えています。LINE の通知は動いていますが、電話はかかりません`);
      } else if (c.no_service_since !== null && c.no_service_since <= now - NO_SERVICE_WARN) {
        this.host.notice(`caller-signal:${c.id}:${c.no_service_since}`, `「${c.name}」が圏外のままです。電話をかけられません`);
      }
      if (!c.sim_due) continue;
      const left = Math.round((Date.parse(c.sim_due) - Date.parse(today)) / DAY);
      const stage = [...SIM_REMIND_DAYS, simRemindDays].find((d) => left <= d);
      if (stage !== undefined) this.host.notice(`sim-due:${c.id}:${c.sim_due}:${stage}`, `「${c.name}」の SIM の手続きの日 (${c.sim_due}) ${left > 0 ? `まであと ${left} 日です` : "になりました"}。手続きを終えたら、管理画面で次の日を登録してください`);
    }
    // 発信スマホだけを用意して、掛け先を決め忘れると、緊急のときに初めて気づくことになる
    for (const d of this.all<{ id: string; name: string }>(
      `SELECT id, name FROM devices d WHERE enabled=1 AND created_at <= ?1
         AND EXISTS(SELECT 1 FROM callers WHERE enabled=1 AND last_seen_at IS NOT NULL AND created_at <= ?1)
         AND NOT EXISTS(SELECT 1 FROM phone_routes r JOIN phones p ON p.id=r.phone_id WHERE r.device_id=d.id AND p.enabled=1)`, now - SETUP_GRACE)) {
      this.host.notice(`no-phones:${d.id}:${today.slice(0, 7)}`, `発信スマホはつながっていますが、「${d.name}」に電話の掛け先がありません。ボタンが押されても電話はかかりません。管理画面の端末の「電話」で決めてください`);
    }
    this.queueMonthly(now, today);
  }

  private queueMonthly(now: number, today: string): void {
    const hour = new Date(now + 9 * HOUR).getUTCHours();
    if (Number(today.slice(8)) > MONTHLY.lastDay || hour < MONTHLY.fromHour || hour >= MONTHLY.untilHour) return;
    const monthStart = Date.parse(`${today.slice(0, 7)}-01T00:00:00+09:00`);
    for (const p of this.all<{ id: string }>(
      `SELECT id FROM phones WHERE enabled=1 AND monthly=1 AND EXISTS(SELECT 1 FROM callers WHERE enabled=1)
         AND NOT EXISTS(SELECT 1 FROM calls WHERE phone_id=phones.id AND kind='monthly' AND created_at >= ?)`, monthStart)) {
      this.insert("monthly", p.id, 0, null);
    }
  }

  purge(before: number): void {
    this.host.sql.exec("DELETE FROM calls WHERE ended_at < ? AND (event_id IS NULL OR NOT EXISTS(SELECT 1 FROM events WHERE id=event_id))", before);
  }

  // ---- 管理画面 ----

  async create(name: string, value: string): Promise<{ id: string } | { error: "bad_number" | "duplicate" }> {
    const number = normalizeNumber(value);
    if (!number) return { error: "bad_number" };
    const key = this.host.config().encryptionKey;
    const [enc, lookup] = [await encrypt(number, key), await lookupHash(`phone:${number}`, key)];
    const id = `ph_${crypto.randomUUID()}`;
    const added = this.all("INSERT INTO phones(id, name, number_enc, number_lookup, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(number_lookup) DO NOTHING RETURNING id", id, name, enc, lookup, this.now);
    return added.length ? { id } : { error: "duplicate" };
  }

  /** 端末からの通知で電話をかける相手を、順番どおりに決める。空ならかけない */
  setRoutes(deviceId: string, phoneIds: string[]): "ok" | "not_found" | "invalid" {
    if (!this.all("SELECT 1 AS x FROM devices WHERE id=?", deviceId).length) return "not_found";
    if (new Set(phoneIds).size !== phoneIds.length || phoneIds.some((id) => !this.all("SELECT 1 AS x FROM phones WHERE id=?", id).length)) return "invalid";
    this.host.storage.transactionSync(() => {
      this.host.sql.exec("DELETE FROM phone_routes WHERE device_id=?", deviceId);
      phoneIds.forEach((id, i) => this.host.sql.exec("INSERT INTO phone_routes(device_id, phone_id, position) VALUES (?, ?, ?)", deviceId, id, i));
    });
    return "ok";
  }

  testCall(phoneId: string): "ok" | "not_found" {
    if (!this.all("SELECT 1 AS x FROM phones WHERE id=? AND enabled=1", phoneId).length) return "not_found";
    if (!this.all("SELECT 1 AS x FROM calls WHERE phone_id=? AND kind='test' AND ended_at IS NULL", phoneId).length) this.insert("test", phoneId, 0, null);
    return "ok";
  }

  private async numberOf(phoneId: string): Promise<string | null> {
    return this.read(this.all<{ number_enc: string }>("SELECT number_enc FROM phones WHERE id=?", phoneId)[0]?.number_enc ?? null);
  }

  private async read(enc: string | null): Promise<string | null> {
    try { return enc ? normalizeNumber(await decrypt(enc, this.host.config().encryptionKey)) : null; } catch { return null; }
  }

  /** 形の違う番号は null */
  async encryptNumber(value: string): Promise<string | null> {
    const number = normalizeNumber(value);
    return number && encrypt(number, this.host.config().encryptionKey);
  }

  /** 家族の電話帳に登録してもらう、発信スマホ自身の番号。登録がないか読めないものは省く */
  async callerNumbers(): Promise<string[]> {
    const rows = this.all<{ number_enc: string | null }>("SELECT number_enc FROM callers WHERE enabled=1 ORDER BY created_at, id");
    return (await Promise.all(rows.map((r) => this.read(r.number_enc)))).filter((n) => n !== null);
  }

  /** 番号は末尾 4 桁だけを見せる */
  async state() {
    const phones = this.all<{ id: string; name: string; enabled: number; monthly: number }>("SELECT id, name, enabled, monthly FROM phones ORDER BY created_at, id");
    const calls = this.all<CallRow & { phone: string | null }>(
      "SELECT c.*, p.name AS phone FROM calls c LEFT JOIN phones p ON p.id=c.phone_id WHERE c.event_id IS NULL ORDER BY c.n DESC LIMIT 10");
    return {
      callers: await Promise.all(this.all<CallerRow & { enabled: number; number_enc: string | null }>("SELECT * FROM callers ORDER BY created_at, id").map(async (c) => ({
        id: c.id, name: c.name, enabled: !!c.enabled, sim_due: c.sim_due, last_seen_at: c.last_seen_at,
        status: c.status_json ? (JSON.parse(c.status_json) as Omit<CallerStatus, "incoming_at">) : null,
        last4: (await this.read(c.number_enc))?.slice(-4) ?? null,
      }))),
      phones: await Promise.all(phones.map(async (p) => ({
        id: p.id, name: p.name, enabled: !!p.enabled, monthly: !!p.monthly, last4: (await this.numberOf(p.id))?.slice(-4) ?? null,
      }))),
      tests: calls.map((c) => ({ phone: c.phone ?? "不明", kind: c.kind, status: c.status, created_at: c.created_at })),
    };
  }

  routesOf(deviceId: string): string[] {
    return this.all<{ phone_id: string }>("SELECT phone_id FROM phone_routes WHERE device_id=? ORDER BY position", deviceId).map((r) => r.phone_id);
  }

  callsOf(eventId: string): { phone: string; status: string; round: number }[] {
    return this.all<{ phone: string; status: string; round: number }>(
      "SELECT COALESCE(p.name, '不明') AS phone, c.status, c.round FROM calls c LEFT JOIN phones p ON p.id=c.phone_id WHERE c.event_id=? ORDER BY c.n", eventId);
  }

  /** 書き出した番号を、今の暗号鍵で読めるか */
  async readable(enc: string): Promise<boolean> {
    try { return !!(await decrypt(enc, this.host.config().encryptionKey)); } catch { return false; }
  }
}
