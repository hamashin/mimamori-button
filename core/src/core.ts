import { DurableObject } from "cloudflare:workers";
import { configProblems, loadConfig, type Config } from "./config";
import { decrypt, encrypt, issueCredential, lookupHash, parseBearer, verifyToken } from "./crypto";
import { Hooks, type HookError, type HookInput, type HookPatch, type HookTarget, type HookType } from "./hooks";
import { LineClient, type LineSource, type PushResult } from "./line";
import { migrate } from "./migrations";
import { jstDay, jstDayStart, missingChecks, utcDay, type DeviceRow, checkState } from "./monitor";
import { Phone, type CallerStatus, type CallJob, type CallReport } from "./phone";
import { backupIncluded, MINUTE, nextStep, resolvePressedAt, retryDelayMs } from "./schedule";
import { closedMessage, dateTimeText, followupMessage, stoppedMessage, hookText, quoted, resolveMessage, lineMessage, parseReply, replyText, shareMessage, speechText, type EventText, type AlertKind, type NoticeKind, asksHelp, asksStatus, helpText, statusText } from "./text";
import type { AgentEvent, BackupRow, BackupV1, CoreDeps, Env, EventState, EventView, Scope, Tier } from "./types";

const SECOND = 1000;
const HOUR = 3600 * SECOND;
const LEASE = 30 * SECOND; // 送信を始めてから、結果が分からないまま次に試すまでの時間
const DELIVERY_BATCH = 20; // 1 回のアラームで送る数。無料枠の外部通信 50 件に収める
const NOTICE_BATCH = 10;
const NOTICE_ATTEMPTS_MAX = 10;
const EMERGENCY_NOTICE_LIFETIME = 24 * HOUR; // 緊急の内容は、回数ではなくこの時間まで送り直す
const FAILURE_PAUSE = 5 * SECOND; // 予期しない失敗の後、同じ処理を休みなく繰り返さないための間隔
const DELIVERY_LIFETIME = 23 * HOUR; // LINE の再試行キーの有効期間 24 時間を超えない
const DRILL_LIFETIME = 30 * MINUTE;
// LINE の通数を守るため、押し直しが続いたら再通知の間隔を空ける
const NUDGE_INTERVAL = MINUTE;
const NUDGE_FAST = 3;
const NUDGE_SLOW_INTERVAL = 5 * MINUTE;
const NAME_TIMEOUT = 3 * SECOND; // 返答を端末に早く出すため、名前の取得は長く待たない
const HELP_WINDOW = 24 * 60 * MINUTE; // 番号のない返答に気づかせる期間
const SEEN_INTERVAL = 5 * MINUTE; // ホームラボの生存を書き込む間隔
const PURGE_BATCH = 100;
const ANNOUNCE_WINDOW = 2 * MINUTE; // 返答の内容をホームラボに伝え続ける時間
/** 書き出す表。外部キーの親が先 */
const BACKUP_TABLES = ["devices", "agents", "contacts", "routes", "events", "event_aliases", "deliveries", "replies", "notices", "callers", "phones", "phone_routes", "calls", "hooks", "hook_routes", "hook_jobs"] as const;
const HISTORY_MAX = 30; // 端末ごと。ある家の訓練が続いても、別の家の履歴が隠れない
const ENROLL_LIFETIME = 10 * MINUTE;
const ENROLL_FAILURES_MAX = 5;
const TROUBLE_ATTEMPTS = 2; // この回数失敗したら管理者へ知らせる

export interface CreateEventInput { event_id: string; pressed_at: number | null; elapsed_ms: number | null; drill: boolean }

export interface CheckInput { firmware: string; rssi: number; battery: number | null }
export interface CheckResult { ok: true; line_ok: boolean; server_time: string; press_sound: boolean }
export interface AdminPatch { name?: string; enabled?: boolean; press_sound?: boolean; monthly?: boolean; sim_due?: string | null; number?: string | null }
export interface RouteInput { contact_id: string; tier: Tier }
export type AdminTable = "devices" | "agents" | "contacts" | "callers" | "phones";
export type DeleteResult = "ok" | "not_found" | "in_use";
export type AdminResult = "ok" | "not_found" | "invalid" | "no_primary";
export interface LineWebhookEvent {
  type: string; webhookEventId: string; replyToken?: string; source?: LineSource;
  message?: { type: string; text?: string; mention?: { mentionees: { index: number; length: number; isSelf?: boolean }[] } };
}

type EventRow = {
  // call_name は、通知を受けたときの端末の名前
  number: number; id: string; device_id: string; call_name: string; drill: number; pressed_at: number; time_estimated: number;
  received_at: number; state: EventState; step: number; next_step_at: number | null; last_nudge_at: number | null; ended_at: number | null; followup: number; nudges: number;
};
type DeliveryRow = {
  id: number; event_id: string; contact_id: string; kind: NoticeKind; tier: Tier; retry_key: string; body: string; attempts: number; created_at: number;
};
type NoticeRow = { id: number; dedup_key: string; text: string; attempts: number; created_at: number };
type Dest = { name: string; dest_enc: string; lost_at: number | null };

const textOf = (e: EventRow): EventText =>
  ({ number: e.number, device: e.call_name, pressedAt: e.pressed_at, timeEstimated: !!e.time_estimated, drill: !!e.drill });

/** ISO 8601 の日本時間。例: 2026-12-26T21:14:00+09:00 */
const isoJst = (at: number): string => `${new Date(at + 9 * HOUR).toISOString().slice(0, 19)}+09:00`;

/** 設定・通知・送信待ちを持つ、ただ 1 つの Durable Object */
export class Core extends DurableObject<Env> {
  deps: CoreDeps = { now: () => Date.now(), fetch: (input, init) => fetch(input, init), background: (work) => this.ctx.waitUntil(work) };
  private readonly sql: SqlStorage;
  private readonly phone: Phone;
  private readonly hooks: Hooks;
  /** 登録番号を続けて間違えた送信元。再起動で消えてもよい */
  private readonly enrollFailures = new Map<string, { count: number; until: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.phone = new Phone({
      sql: this.sql, storage: ctx.storage, deps: () => this.deps, config: () => this.config,
      notice: (key, text) => this.insertNotice(key, text), noticed: (key) => this.noticed(key),
    });
    this.hooks = new Hooks({ sql: this.sql, storage: ctx.storage, deps: () => this.deps, config: () => this.config, notice: (key, text) => this.insertNotice(key, text) });
    void ctx.blockConcurrencyWhile(async () => { migrate(ctx.storage); });
  }

  private get config(): Config { return loadConfig(this.env); }
  private get line(): LineClient { return new LineClient(this.config.lineToken, this.deps); }
  private all<T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]): T[] {
    return this.sql.exec<T>(query, ...args).toArray();
  }

  // ---- 認証 ----

  /** 正しい鍵なら端末、ホームラボ、発信スマホの ID を返す */
  async authenticate(header: string | null, kind: "device" | "agent" | "caller"): Promise<string | null> {
    await this.countRequest();
    const given = parseBearer(header);
    if (!given) return null;
    const [row] = this.all<{ salt: string; hash: string }>(
      `SELECT salt, hash FROM ${{ device: "devices", agent: "agents", caller: "callers" }[kind]} WHERE id=? AND enabled=1`, given.id);
    if (!row || !(await verifyToken(given.token, row.salt, row.hash))) return null;
    if (kind === "agent") await this.agentSeen(given.id);
    return given.id;
  }

  /** 無料枠の使いすぎに早く気づくために数える。目安に達したら、その日は書き込みをやめる */
  private async countRequest(): Promise<void> {
    const day = utcDay(this.deps.now()); // 無料枠は UTC の 0 時に戻る
    const warn = this.config.requestWarn;
    const [row] = this.all<{ requests: number }>("SELECT requests FROM counters WHERE day=?", day);
    if ((row?.requests ?? 0) >= warn) return;
    this.sql.exec("INSERT INTO counters(day, requests) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET requests = requests + 1", day);
    if ((row?.requests ?? 0) + 1 >= warn) await this.addNotice(`requests:${day}`, `今日の受付数が ${warn} 回に達しました。無料枠を使い切ると、日本時間の午前 9 時まで緊急通知を受け付けられません`);
  }

  private async agentSeen(id: string): Promise<void> {
    const now = this.deps.now();
    const { name, last_seen_at: last } = this.sql.exec<{ name: string; last_seen_at: number | null }>("SELECT name, last_seen_at FROM agents WHERE id=?", id).one();
    if (last !== null && now - last < SEEN_INTERVAL) return;
    this.sql.exec("UPDATE agents SET last_seen_at=? WHERE id=?", now, id);
    if (last !== null && this.noticed(`agent-silent:${id}:${last}`)) await this.addNotice(`agent-back:${id}:${last}`, `「${name}」との接続が復旧しました`);
  }

  // ---- 通知の受付 ----

  /** 通知を保存し、送信を予約する。同じ ID の 2 回目以降は最初の内容を返す。他の端末の ID なら null */
  async createEvent(deviceId: string, input: CreateEventInput): Promise<EventView | null> {
    const existing = this.eventRow(input.event_id);
    if (existing) return existing.device_id === deviceId ? this.view(existing) : null;

    const now = this.deps.now();
    if (!input.drill && (await this.mergeEvent(deviceId, input.event_id))) return this.view(this.eventRow(input.event_id)!);
    const pressed = resolvePressedAt(input.pressed_at, input.elapsed_ms, now);
    const firstStepAt = input.drill ? now + DRILL_LIFETIME : (nextStep(this.config.renotify, 0, now)?.at ?? null);
    const event = this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO events(id, device_id, call_name, drill, pressed_at, time_estimated, received_at, state, next_step_at)
         SELECT ?, id, name, ?, ?, ?, ?, 'sending', ? FROM devices WHERE id=?`,
        input.event_id, input.drill ? 1 : 0, pressed.at, pressed.estimated ? 1 : 0, now, firstStepAt, deviceId);
      const row = this.eventRow(input.event_id)!;
      if (!this.enqueue(row, "first", "primary")) this.trouble(row, "この端末には有効な通知先がありません");
      return row;
    });
    this.tellHooks(event, "pressed");
    await this.reschedule();
    this.deps.background(this.flush());
    return this.view(event);
  }

  /**
   * 再通知を続けている間に新しい ID で届いた緊急通知は、同じ通知の押し直しとして扱う。
   * 盗まれた端末や故障した端末に、LINE の通数を使い切られないようにするため。
   */
  private async mergeEvent(deviceId: string, id: string): Promise<boolean> {
    const [open] = this.all<EventRow>(
      "SELECT * FROM events WHERE device_id=? AND drill=0 AND state IN ('sending','notified') AND next_step_at IS NOT NULL ORDER BY number DESC LIMIT 1", deviceId);
    if (!open) return false;
    this.sql.exec("INSERT INTO event_aliases(id, event_id) VALUES (?, ?)", id, open.id);
    await this.nudge(deviceId, open.id);
    return true;
  }

  /** 訓練を受け付けられるか。同じ ID の送り直しは数えない */
  async acceptsDrill(deviceId: string, eventId: string): Promise<boolean> {
    if (this.eventRow(eventId)) return true;
    const { n } = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE device_id=? AND drill=1 AND received_at >= ?", deviceId, jstDayStart(this.deps.now())).one();
    return n < this.config.drillDailyMax;
  }

  async getEvent(deviceId: string, eventId: string): Promise<EventView | null> {
    const row = this.eventRow(eventId);
    return row?.device_id === deviceId ? this.view(row) : null;
  }

  /** 返答待ちの間に、もう一度ボタンが押された */
  async nudge(deviceId: string, eventId: string): Promise<{ status: 202 | 404 | 409 | 429; view?: EventView }> {
    const e = this.eventRow(eventId);
    if (e?.device_id !== deviceId) return { status: 404 };
    if (e.drill || (e.state !== "sending" && e.state !== "notified")) return { status: 409 };
    const now = this.deps.now();
    if (e.last_nudge_at !== null && now - e.last_nudge_at < (e.nudges < NUDGE_FAST ? NUDGE_INTERVAL : NUDGE_SLOW_INTERVAL)) return { status: 429 };
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE events SET last_nudge_at=?, nudges=nudges+1 WHERE id=?", now, e.id);
      this.enqueue(e, "nudge", backupIncluded(this.config.renotify, e.received_at, now) ? "all" : "primary");
    });
    await this.reschedule();
    this.deps.background(this.flush());
    return { status: 202, view: this.view(e) };
  }

  /** 時刻の来た再通知を、通知ごとに独立した処理として返す。何段階も過ぎていたら、最後の 1 つだけを行う */
  private runSteps(now: number): (() => Promise<void>)[] {
    const steps = this.config.renotify;
    return this.all<EventRow>("SELECT * FROM events WHERE next_step_at <= ?", now).map((e) => async () => {
      this.ctx.storage.transactionSync(() => {
        if (e.drill) {
          this.sql.exec("UPDATE events SET state='closed', ended_at=?, next_step_at=NULL WHERE id=?", now, e.id);
          this.cancelPending(e.id);
          this.tellHooks(e, "closed");
          return;
        }
        if (e.state === "replied") return this.followUp(e, now);
        let step = e.step;
        let scope: Scope | null = null;
        for (let s = nextStep(steps, step, e.received_at); s && s.at <= now; s = nextStep(steps, ++step, e.received_at)) scope = s.scope;
        if (scope) this.enqueue(e, "renotify", scope);
        const next = nextStep(steps, step, e.received_at);
        this.sql.exec("UPDATE events SET step=?, next_step_at=? WHERE id=?", step, next?.at ?? null, e.id);
        if (!next) this.insertNotice(`event:${e.id}:unanswered`, `【緊急】${quoted(e.call_name)}の通知 #${e.number} (${dateTimeText(e.pressed_at)}) に、まだ誰からも返答がありません`);
      });
    });
  }

  /** 「確認しました」の後に動きがない。1 回目は主な連絡先へ尋ね、2 回目は管理者へ知らせる */
  private followUp(e: EventRow, now: number): void {
    const { followupMinutes, ackLabel, doneLabel, replyLabels } = this.config;
    if (!e.followup) {
      this.sql.exec("UPDATE events SET followup=1, next_step_at=? WHERE id=?", now + followupMinutes * MINUTE, e.id);
      this.enqueue(e, "followup", "primary", followupMessage(textOf(e), ackLabel, [...new Set([doneLabel, ...replyLabels.filter((l) => l !== ackLabel)])]));
      return;
    }
    this.sql.exec("UPDATE events SET next_step_at=NULL WHERE id=?", e.id);
    this.insertNotice(`event:${e.id}:followup`, `【緊急】${quoted(e.call_name)}の通知 #${e.number} (${dateTimeText(e.pressed_at)}) は「${ackLabel}」のまま、対応した人がいません`);
  }

  private cancelPending(eventId: string): void {
    this.sql.exec("UPDATE deliveries SET status='cancelled' WHERE event_id=? AND status='pending' AND kind<>'share'", eventId);
  }

  private eventRow(id: string): EventRow | undefined {
    return this.all<EventRow>("SELECT * FROM events WHERE id=? OR id=(SELECT event_id FROM event_aliases WHERE id=?)", id, id)[0];
  }

  private view(e: EventRow): EventView {
    const replies = this.all<{ name: string; label: string; at: number }>("SELECT name, label, at FROM replies WHERE event_id=? ORDER BY id", e.id);
    return {
      event_id: e.id, number: e.number, state: e.state, pressed_at: isoJst(e.pressed_at),
      replies: replies.map((r) => ({ text: replyText(r.name, r.label), at: isoJst(r.at) })),
    };
  }

  // ---- LINE の送信 ----

  /**
   * 連絡先ごとに送信待ちを作り、宛先の数を返す。
   * まだ届けられていない分が残る宛先には足さない。LINE の復旧時に同じ知らせが何通も届くのを防ぐ。
   */
  private enqueue(e: EventRow, kind: AlertKind, scope: Scope): number;
  private enqueue(e: EventRow, kind: "followup", scope: Scope, message: object): number;
  private enqueue(e: EventRow, kind: AlertKind | "followup", scope: Scope, message?: object): number {
    const targets = this.all<{ contact_id: string; tier: Tier; sent: number; waiting: number }>(
      `SELECT r.contact_id, r.tier,
         EXISTS(SELECT 1 FROM deliveries d WHERE d.event_id=? AND d.contact_id=r.contact_id) AS sent,
         EXISTS(SELECT 1 FROM deliveries d WHERE d.event_id=? AND d.contact_id=r.contact_id AND d.status='pending') AS waiting
       FROM routes r JOIN contacts c ON c.id = r.contact_id
       WHERE r.device_id=? AND c.enabled=1 AND (r.tier='primary' OR ?='all')`, e.id, e.id, e.device_id, scope);
    for (const t of targets) {
      if (t.waiting) continue;
      const actual = kind === "renotify" && !t.sent ? "first" : kind; // 初めて受け取る人に「再通知」とは書かない
      this.insertDelivery(e.id, t.contact_id, actual, t.tier, JSON.stringify(message ?? lineMessage(textOf(e), actual as AlertKind, this.config.replyLabels)));
    }
    return targets.length;
  }

  private insertDelivery(eventId: string, contactId: string, kind: NoticeKind, tier: Tier, body: string): void {
    const now = this.deps.now();
    this.sql.exec(
      `INSERT INTO deliveries(event_id, contact_id, kind, tier, retry_key, body, status, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`, eventId, contactId, kind, tier, crypto.randomUUID(), body, now, now);
  }

  /** 期限の来た送信を取り出す。先に次の時刻を書くので、途中で落ちても LEASE 後に同じキーで再開できる */
  claimDue(now: number): DeliveryRow[] {
    return this.all<DeliveryRow>(
      `UPDATE deliveries SET attempts = attempts + 1, next_attempt_at = ?
       WHERE id IN (SELECT id FROM deliveries WHERE status='pending' AND next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ?)
       RETURNING id, event_id, contact_id, kind, tier, retry_key, body, attempts, created_at`, now + LEASE, now, DELIVERY_BATCH);
  }

  /** 宛先を取り出す。暗号鍵が変わったなどで読めなければ null */
  private async destOf(enc: string): Promise<string | null> {
    try { return await decrypt(enc, this.config.encryptionKey); } catch { return null; }
  }

  private async push(contact: Dest | undefined, d: DeliveryRow): Promise<PushResult> {
    if (!contact) return { kind: "failed", error: "連絡先が削除されています" };
    const to = await this.destOf(contact.dest_enc);
    if (to === null) return { kind: "failed", error: "宛先を読み取れません。暗号鍵が登録したときと違います" };
    const result = await this.line.push(to, JSON.parse(d.body), d.retry_key);
    // LINE は、ブロックした相手への送信にも 200 を返す。届いたことにしない
    if (result.kind === "accepted" && contact.lost_at !== null) return { kind: "failed", error: "ブロックされているか、グループから外されています" };
    return result;
  }

  private async deliver(d: DeliveryRow): Promise<void> {
    const [contact] = this.all<Dest>("SELECT name, dest_enc, lost_at FROM contacts WHERE id=?", d.contact_id);
    const result = await this.push(contact, d);
    const now = this.deps.now();
    if (result.kind === "accepted") {
      this.sql.exec("UPDATE deliveries SET status='accepted', accepted_at=?, last_error=NULL WHERE id=?", now, d.id);
      if (d.tier === "primary") this.sql.exec("UPDATE events SET state='notified' WHERE id=? AND state='sending'", d.event_id);
      return;
    }
    const expired = now - d.created_at > DELIVERY_LIFETIME;
    const failed = result.kind === "failed" || expired;
    this.sql.exec("UPDATE deliveries SET status=?, next_attempt_at=?, last_error=? WHERE id=? AND status='pending'",
      failed ? "failed" : "pending", now + retryDelayMs(d.attempts), result.error, d.id);
    if (d.kind !== "share" && (failed || d.attempts >= TROUBLE_ATTEMPTS)) {
      const event = this.eventRow(d.event_id);
      if (event) this.trouble(event, `LINE で「${contact?.name ?? "不明"}」に届けられません (${result.error})`, d.contact_id);
    }
  }

  // ---- LINE からの返答と登録 ----

  /** 署名を確かめた後の Webhook を処理する */
  async handleWebhook(events: LineWebhookEvent[]): Promise<void> {
    for (const ev of events) {
      const dest = ev.source?.type === "group" ? ev.source.groupId : ev.source?.type === "user" ? ev.source.userId : undefined;
      if (!dest || !ev.source) continue;
      const lookup = await lookupHash(dest, this.config.encryptionKey);
      if (ev.type === "leave" || ev.type === "unfollow") await this.contactLost(ev, lookup);
      if (ev.type === "join" || ev.type === "follow") this.sql.exec("UPDATE contacts SET lost_at=NULL WHERE dest_lookup=?", lookup);
      const said = ev.type === "message" && ev.message?.type === "text" ? ev.message.text ?? "" : "";
      const me = ev.message?.mention?.mentionees.find((m) => m.isSelf);
      const text = me ? said.slice(0, me.index) + said.slice(me.index + me.length) : said;
      const enroll = /^登録\s*(\d{8})$/.exec(text.trim());
      const reply = parseReply(text, this.allLabels());
      const answer = enroll ? await this.enroll(enroll[1]!, ev.source, dest, lookup)
        : reply ? await this.recordReply(ev, ev.source, lookup, reply)
        : asksStatus(text) ? this.deviceStatus(lookup)
        : /^登録[\s\d]*$/.test(text.trim()) ? "「登録 12345678」のように、管理画面に出た 8 桁の番号を付けて送ってください"
        : said ? await this.help(lookup, text, ev.source.type === "user" || !!me) : null;
      if (answer && ev.replyToken) await this.line.reply(ev.replyToken, answer);
    }
    await this.reschedule();
  }

  private allLabels(): string[] {
    return [...this.config.replyLabels, this.config.doneLabel];
  }

  /** 分からない文への案内。登録していない相手には返さない。グループでは雑談を邪魔しないよう、尋ねられたときと書き間違いにだけ返す */
  private async help(lookup: string, text: string, addressed: boolean): Promise<string | null> {
    const [contact] = this.all<{ id: string }>("SELECT id FROM contacts WHERE dest_lookup=? AND enabled=1", lookup);
    if (!contact) return null;
    // 番号のない返答は、届いたと思い込まれると危ないので、新しい通知がある間は受け付けていないことを伝える
    if (this.allLabels().includes(text.trim()) && this.all(
      "SELECT 1 FROM events e JOIN routes r ON r.device_id=e.device_id WHERE r.contact_id=? AND e.state<>'closed' AND e.received_at>? LIMIT 1",
      contact.id, this.deps.now() - HELP_WINDOW).length) return `番号がないため、返答を受け付けていません\n\n${await this.helpMessage()}`;
    return addressed || asksHelp(text) ? await this.helpMessage() : null;
  }

  private async helpMessage(): Promise<string> {
    return helpText(this.allLabels(), await this.phone.callerNumbers(), this.config.manualUrl);
  }

  /** 尋ねた連絡先を通知先にしている端末だけの状態を答える。登録していない相手には答えない */
  private deviceStatus(lookup: string): string | null {
    const [contact] = this.all<{ id: string }>("SELECT id FROM contacts WHERE dest_lookup=? AND enabled=1", lookup);
    if (!contact) return null;
    const now = this.deps.now();
    return statusText(this.all<{ name: string; enabled: number; last_check_at: number | null }>(
      "SELECT d.name, d.enabled, d.last_check_at FROM devices d JOIN routes r ON r.device_id=d.id WHERE r.contact_id=? ORDER BY d.created_at, d.id", contact.id)
      .map((d) => ({ name: d.name, state: checkState(d, now, this.config.checkSilentMinutes), lastCheckAt: d.last_check_at })));
  }

  /** 返答を記録し、再通知を止める。応答すべき文があれば返す */
  private async recordReply(ev: LineWebhookEvent, source: LineSource, lookup: string, reply: { label: string; number: number }): Promise<string | object[] | null> {
    // その端末の通知先に登録された相手からの返答だけを受け付ける
    const find = () => this.all<EventRow & { contact_id: string; contact_name: string }>(
      `SELECT e.*, c.id AS contact_id, c.name AS contact_name FROM events e
       JOIN routes r ON r.device_id = e.device_id JOIN contacts c ON c.id = r.contact_id
       WHERE e.number=? AND c.dest_lookup=? AND c.enabled=1`, reply.number, lookup)[0];
    const before = find();
    if (!before) {
      const help = await this.help(lookup, "", true);
      return help && `#${reply.number} の通知が見つからないため、返答を受け付けていません\n\n${help}`;
    }
    if (before.state === "closed") return "この通知は終了しています";
    const name = source.type === "user" ? before.contact_name
      : (await new LineClient(this.config.lineToken, this.deps, NAME_TIMEOUT).memberName(source)) ?? "ご家族";

    const e = find(); // 名前を待つ間に状態が変わりうるので読み直す
    if (!e) return null;
    if (e.state === "closed") return "この通知は終了しています";
    const now = this.deps.now();
    return this.ctx.storage.transactionSync(() => {
      const added = this.sql.exec(
        "INSERT OR IGNORE INTO replies(webhook_event_id, event_id, contact_id, name, label, at) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
        ev.webhookEventId, e.id, e.contact_id, name, reply.label, now).toArray();
      if (!added.length) return null; // LINE が同じ返答を送り直した
      const { followupMinutes, ackLabel, doneLabel } = this.config;
      const done = reply.label === doneLabel;
      // 確認しただけの返答では、対応した人がいるかを後で尋ねる。尋ねる時刻は最初の返答で決め、対応の返答があればやめる
      const next = e.drill || !followupMinutes || reply.label !== ackLabel ? null : e.state === "replied" ? e.next_step_at : now + followupMinutes * MINUTE;
      this.sql.exec("UPDATE events SET state=?, ended_at=COALESCE(ended_at, ?), next_step_at=? WHERE id=?", done ? "closed" : "replied", now, next, e.id);
      this.cancelPending(e.id);
      const message = shareMessage(textOf(e), replyText(name, reply.label));
      this.share(e.id, message, e.contact_id);
      this.tellHooks(e, "replied", { name, label: reply.label });
      if (done) this.tellHooks(e, "closed");
      // 返答元のトークには、通数に数えられない応答メッセージで流す
      if (done) return `${message.text}\n通知を終了しました。${quoted(e.call_name)}も元の画面に戻ります`;
      return [{ type: "text", text: `${message.text}\n${quoted(e.call_name)}にも表示します` }, resolveMessage(e.number, doneLabel)];
    });
  }

  /** 通知を受け取った連絡先に、対応状況を知らせる */
  private share(eventId: string, message: object, exceptContact = ""): void {
    for (const t of this.all<{ contact_id: string; tier: Tier }>(
      "SELECT DISTINCT contact_id, tier FROM deliveries WHERE event_id=? AND status='accepted' AND kind<>'share' AND contact_id<>?", eventId, exceptContact)) {
      this.insertDelivery(eventId, t.contact_id, "share", t.tier, JSON.stringify(message));
    }
  }

  /** 連絡先を登録するための 1 回限りの番号を作る */
  async createEnrollCode(name: string): Promise<{ code: string; expiresAt: number }> {
    const now = this.deps.now();
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 100_000_000).padStart(8, "0");
    const expiresAt = now + ENROLL_LIFETIME;
    const hash = await lookupHash(`enroll:${code}`, this.config.encryptionKey);
    this.sql.exec("DELETE FROM enroll_codes WHERE expires_at < ?", now);
    this.sql.exec("INSERT OR REPLACE INTO enroll_codes(code_hash, name, expires_at) VALUES (?, ?, ?)", hash, name, expiresAt);
    return { code, expiresAt };
  }

  private async enroll(code: string, source: LineSource, dest: string, lookup: string): Promise<string> {
    const now = this.deps.now();
    const failures = this.enrollFailures.get(lookup);
    if (failures && failures.until <= now) this.enrollFailures.delete(lookup);
    else if (failures && failures.count >= ENROLL_FAILURES_MAX) return "しばらくたってから、もう一度お試しください";

    const hash = await lookupHash(`enroll:${code}`, this.config.encryptionKey);
    const enc = await encrypt(dest, this.config.encryptionKey);
    const [row] = this.all<{ name: string }>("DELETE FROM enroll_codes WHERE code_hash=? AND expires_at >= ? RETURNING name", hash, now);
    if (!row) {
      const count = (this.enrollFailures.get(lookup)?.count ?? 0) + 1;
      this.enrollFailures.set(lookup, { count, until: now + ENROLL_LIFETIME });
      return "登録番号が違うか、期限が切れています";
    }
    this.enrollFailures.delete(lookup);
    this.sql.exec(
      `INSERT INTO contacts(id, name, kind, dest_enc, dest_lookup, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(dest_lookup) DO UPDATE SET name=excluded.name, dest_enc=excluded.dest_enc, enabled=1, lost_at=NULL`,
      `con_${crypto.randomUUID()}`, row.name, source.type === "group" ? "line_group" : "line_user", enc, lookup, now);
    return `「${row.name}」を登録しました`;
  }

  /** グループから外された、またはブロックされた。緊急時まで気づけないことを防ぐ */
  private async contactLost(ev: LineWebhookEvent, lookup: string): Promise<void> {
    this.sql.exec("UPDATE contacts SET lost_at=? WHERE dest_lookup=?", this.deps.now(), lookup);
    const [c] = this.all<{ name: string }>("SELECT name FROM contacts WHERE dest_lookup=? AND enabled=1", lookup);
    if (c) this.insertNotice(`lost:${ev.webhookEventId}`, `LINE の連絡先「${c.name}」に通知を送れなくなりました (グループから外されたか、ブロックされました)`);
  }

  // ---- ホームラボとの連携 ----

  /** 返答待ちの通知すべてと、終わってから間もない通知 */
  async openEvents(): Promise<AgentEvent[]> {
    const rows = this.all<EventRow>(
      "SELECT * FROM events WHERE state IN ('sending','notified') OR ended_at >= ? ORDER BY number", this.deps.now() - ANNOUNCE_WINDOW);
    return rows.map((e) => {
      const last = this.view(e).replies.at(-1);
      return {
        event_id: e.id, number: e.number, state: e.state, drill: !!e.drill,
        speech: speechText(textOf(e)), reply_speech: last ? `${last.text}。` : null,
      };
    });
  }

  private get schemaVersion(): number {
    return this.sql.exec<{ v: number }>("SELECT MAX(version) AS v FROM schema_version").one().v;
  }

  async exportBackup(): Promise<BackupV1> {
    const tables = Object.fromEntries(BACKUP_TABLES.map((t) => [t, this.all<BackupRow>(`SELECT * FROM ${t}`)]));
    return { version: 1, schema: this.schemaVersion, exported_at: isoJst(this.deps.now()), tables };
  }

  /** 書き出した内容に戻す。過去の通知を送り直さないように、途中だった送信と再通知は終わらせる */
  async importBackup(b: BackupV1, opts: { replace: boolean }): Promise<{ ok: true } | { ok: false; error: "invalid" | "not_empty" | "wrong_key" }> {
    const known = (t: string) => new Set(this.all<{ name: string }>("SELECT name FROM pragma_table_info(?)", t).map((c) => c.name));
    const valid = b?.version === 1 && b.schema === this.schemaVersion && BACKUP_TABLES.every((t) => {
      const columns = known(t);
      return Array.isArray(b.tables?.[t]) && b.tables[t].every((row) => Object.keys(row).length > 0 && Object.keys(row).every((k) => columns.has(k)));
    });
    if (!valid) return { ok: false, error: "invalid" };
    // 違う鍵で書き出した宛先は読めない。戻しても緊急通知が届かないので断る
    for (const c of b.tables.contacts!) if ((await this.destOf(String(c.dest_enc))) === null) return { ok: false, error: "wrong_key" };
    for (const p of b.tables.phones!) if (!(await this.phone.readable(String(p.number_enc)))) return { ok: false, error: "wrong_key" };
    for (const h of b.tables.hooks!) if (!(await this.hooks.readable(String(h.config_enc)))) return { ok: false, error: "wrong_key" };
    const used = ["devices", "contacts", "events"].some((t) => this.all(`SELECT 1 AS x FROM ${t} LIMIT 1`).length > 0);
    if (used && !opts.replace) return { ok: false, error: "not_empty" };

    try {
      this.ctx.storage.transactionSync(() => {
        for (const t of [...BACKUP_TABLES].reverse()) this.sql.exec(`DELETE FROM ${t}`);
        for (const t of BACKUP_TABLES) for (const row of b.tables[t]!) {
          const keys = Object.keys(row);
          this.sql.exec(`INSERT INTO ${t}(${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`, ...Object.values(row));
        }
        this.sql.exec("UPDATE deliveries SET status='cancelled' WHERE status='pending'");
        this.sql.exec("UPDATE hook_jobs SET status='cancelled' WHERE status='pending'");
        this.sql.exec("UPDATE calls SET status='cancelled', ended_at=? WHERE ended_at IS NULL", this.deps.now());
        this.sql.exec("UPDATE notices SET status='cancelled' WHERE status='pending'");
        this.sql.exec("UPDATE events SET next_step_at=NULL");
        this.sql.exec("UPDATE events SET state='closed' WHERE state IN ('sending','notified')");
      });
    } catch { return { ok: false, error: "invalid" }; } // 値の型や参照が壊れている。まとめて取り消されている
    await this.reschedule();
    return { ok: true };
  }

  // ---- 電話での呼び出し ----

  async pollCaller(callerId: string, status: CallerStatus): Promise<{ call: CallJob | null; poll_seconds: number; watch_seconds: number }> {
    const call = await this.phone.poll(callerId, status);
    await this.reschedule();
    return { call, poll_seconds: this.config.callPollSeconds, watch_seconds: this.config.callWatchSeconds };
  }

  async reportCall(callerId: string, id: string, status: CallReport): Promise<boolean | null> {
    const proceed = this.phone.report(callerId, id, status);
    await this.reschedule();
    return proceed;
  }

  // ---- 外部連携 ----

  private tellHooks(e: EventRow, type: HookType, reply?: { name: string; label: string }): void {
    this.hooks.enqueue({
      type, event_id: e.id, number: e.number, device_id: e.device_id, device: e.call_name, drill: !!e.drill,
      pressed_at: isoJst(e.pressed_at), time_estimated: !!e.time_estimated, occurred_at: isoJst(this.deps.now()),
      text: hookText(textOf(e), type, reply?.label), reply: reply?.label ?? null, reply_name: reply?.name ?? null,
    });
  }

  /** 外部の API を呼ぶ。必ず LINE の送信を終えてから、応答を待たせない場所で動かす */
  private async runHooks(pause: number): Promise<void> {
    let count = 0;
    const ok = await this.runAll([async () => { count = await this.hooks.run(); }]);
    // 送っていなければ予約を触らない。直前の処理が失敗したときの間隔も縮めない
    if (count || !ok) await this.reschedule(ok ? pause : FAILURE_PAUSE);
  }

  async createHook(input: HookInput, ownHost: string): Promise<{ id: string; secret: string } | { error: HookError }> { return this.hooks.create(input, ownHost); }
  async setHookTarget(id: string, target: Partial<HookTarget>, ownHost: string): Promise<"ok" | "not_found" | HookError> { return this.hooks.setTarget(id, target, ownHost); }
  async patchHook(id: string, patch: HookPatch): Promise<AdminResult> { return this.hooks.patch(id, patch); }
  async deleteHook(id: string): Promise<AdminResult> { return this.hooks.remove(id); }
  async setHookRoutes(deviceId: string, ids: string[]): Promise<AdminResult> { return this.hooks.setRoutes(deviceId, ids); }
  async testHook(id: string): Promise<{ ok: true } | { ok: false; error: string } | null> {
    const now = isoJst(this.deps.now());
    return this.hooks.test(id, {
      type: "test", event_id: crypto.randomUUID(), number: 0, device_id: "test", device: "試し", drill: true, pressed_at: now, time_estimated: false,
      occurred_at: now, text: "【訓練】見守りボタンからの試し送りです", reply: null, reply_name: null,
    });
  }

  // ---- 管理画面 ----

  async adminState() {
    const iso = (at: number | null) => (at === null ? null : isoJst(at));
    const routes = this.all<{ device_id: string; contact_id: string; tier: Tier }>("SELECT * FROM routes ORDER BY contact_id");
    const deliveries = (id: string) => this.all<{ contact: string; kind: string; status: string; error: string | null; attempts: number }>(
      `SELECT COALESCE(c.name, '不明') AS contact, d.kind, d.status, d.last_error AS error, d.attempts
       FROM deliveries d LEFT JOIN contacts c ON c.id = d.contact_id WHERE d.event_id=? ORDER BY d.id`, id);
    const { callers, phones, tests } = await this.phone.state();
    return {
      hooks: await this.hooks.state(),
      callers: callers.map((c) => ({ ...c, last_seen_at: iso(c.last_seen_at) })), phones,
      phone_tests: tests.map((t) => ({ ...t, created_at: isoJst(t.created_at) })),
      now: isoJst(this.deps.now()),
      webhook_ok: (this.all<{ status: string }>("SELECT status FROM notices WHERE attempts > 0 AND status<>'cancelled' ORDER BY id DESC LIMIT 1")[0]?.status ?? "sent") === "sent",
      check_silent_minutes: this.config.checkSilentMinutes,
      line: { used: (await this.ctx.storage.get<number>("quota_used")) ?? null, warn: this.config.lineQuotaWarn },
      devices: this.all<{ id: string; name: string; enabled: number; press_sound: number; last_check_at: number | null; last_check_json: string | null }>(
        "SELECT id, name, enabled, press_sound, last_check_at, last_check_json FROM devices ORDER BY created_at, id").map((d) => ({
        id: d.id, name: d.name, enabled: !!d.enabled, press_sound: !!d.press_sound, last_check_at: iso(d.last_check_at),
        last_check: d.last_check_json ? (JSON.parse(d.last_check_json) as CheckInput) : null,
        routes: routes.filter((r) => r.device_id === d.id).map(({ contact_id, tier }) => ({ contact_id, tier })),
        phones: this.phone.routesOf(d.id), hooks: this.hooks.routesOf(d.id),
      })),
      contacts: this.all<{ id: string; name: string; kind: string; enabled: number; lost_at: number | null }>("SELECT id, name, kind, enabled, lost_at FROM contacts ORDER BY created_at, id")
        .map(({ lost_at, ...c }) => ({ ...c, enabled: !!c.enabled, lost: lost_at !== null })),
      agents: this.all<{ id: string; name: string; enabled: number; last_seen_at: number | null }>("SELECT id, name, enabled, last_seen_at FROM agents ORDER BY created_at, id")
        .map((a) => ({ id: a.id, name: a.name, enabled: !!a.enabled, last_seen_at: iso(a.last_seen_at) })),
      events: this.all<EventRow>("SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY device_id ORDER BY number DESC) AS nth FROM events) WHERE nth <= ? ORDER BY number DESC", HISTORY_MAX)
        .map((e) => ({ ...this.view(e), drill: !!e.drill, device: e.call_name, device_id: e.device_id, deliveries: deliveries(e.id), calls: this.phone.callsOf(e.id), hooks: this.hooks.jobsOf(e.id) })),
    };
  }

  async createDevice(name: string): Promise<{ id: string; bearer: string }> {
    const c = await issueCredential("dev");
    this.sql.exec("INSERT INTO devices(id, name, call_name, salt, hash, created_at) VALUES (?, ?, ?, ?, ?, ?)", c.id, name, name, c.salt, c.hash, this.deps.now());
    return { id: c.id, bearer: c.bearer };
  }

  async createAgent(name: string): Promise<{ id: string; bearer: string }> {
    const c = await issueCredential("agt");
    this.sql.exec("INSERT INTO agents(id, name, salt, hash, created_at) VALUES (?, ?, ?, ?, ?)", c.id, name, c.salt, c.hash, this.deps.now());
    return { id: c.id, bearer: c.bearer };
  }

  async createCaller(name: string): Promise<{ id: string; bearer: string }> {
    const c = await issueCredential("cal");
    this.sql.exec("INSERT INTO callers(id, name, salt, hash, created_at) VALUES (?, ?, ?, ?, ?)", c.id, name, c.salt, c.hash, this.deps.now());
    return { id: c.id, bearer: c.bearer };
  }
  async createPhone(name: string, number: string) { return this.phone.create(name, number); }
  async setPhoneRoutes(deviceId: string, phoneIds: string[]): Promise<AdminResult> { return this.phone.setRoutes(deviceId, phoneIds); }
  async testCall(phoneId: string): Promise<AdminResult> { return this.phone.testCall(phoneId); }

  async adminPatch(table: AdminTable, id: string, patch: AdminPatch): Promise<AdminResult> {
    if (!this.all(`SELECT 1 AS x FROM ${table} WHERE id=?`, id).length) return "not_found";
    const { number, ...fields } = patch;
    const encrypted = number ? await this.phone.encryptNumber(number) : null;
    if (typeof number === "string" && !encrypted) return "invalid";
    const values = number === undefined ? fields : { ...fields, number_enc: encrypted };
    const result = this.guardPrimary(() => {
      if (table === "devices" && patch.enabled === false) this.stopEvents(id);
      for (const [k, v] of Object.entries(values)) this.sql.exec(`UPDATE ${table} SET ${k}=? WHERE id=?`, typeof v === "boolean" ? Number(v) : v, id);
    }, table === "contacts" && patch.enabled === false);
    await this.reschedule();
    return result;
  }

  /** 使わない端末の、続いている通知、電話、読み上げ、問い合わせを終える */
  private stopEvents(deviceId: string): void {
    for (const e of this.all<EventRow>("SELECT * FROM events WHERE device_id=? AND state IN ('sending','notified')", deviceId)) {
      this.sql.exec("UPDATE events SET state='closed', ended_at=? WHERE id=?", this.deps.now(), e.id);
      this.cancelPending(e.id);
      if (!e.drill) this.share(e.id, stoppedMessage(textOf(e)));
      this.tellHooks(e, "closed");
    }
    this.sql.exec("UPDATE events SET next_step_at=NULL WHERE device_id=?", deviceId);
  }

  /** 登録を消す。緊急時に使うものを誤って消さないように、先に「使わない」にしてもらう */
  async adminDelete(table: AdminTable, id: string): Promise<DeleteResult> {
    const [row] = this.all<{ enabled: number }>(`SELECT enabled FROM ${table} WHERE id=?`, id);
    if (!row) return "not_found";
    if (row.enabled) return "in_use";
    this.ctx.storage.transactionSync(() => {
      if (table === "devices") {
        for (const e of this.all<{ id: string }>("SELECT id FROM events WHERE device_id=?", id)) this.deleteEvent(e.id);
        for (const t of ["routes", "phone_routes", "hook_routes"]) this.sql.exec(`DELETE FROM ${t} WHERE device_id=?`, id);
      }
      if (table === "contacts") {
        this.sql.exec("DELETE FROM routes WHERE contact_id=?", id);
        this.sql.exec("UPDATE deliveries SET status='cancelled' WHERE contact_id=? AND status='pending'", id);
      }
      if (table === "phones") {
        this.sql.exec("DELETE FROM phone_routes WHERE phone_id=?", id);
        this.sql.exec("UPDATE calls SET status='cancelled', ended_at=? WHERE phone_id=? AND status='queued'", this.deps.now(), id);
      }
      this.sql.exec(`DELETE FROM ${table} WHERE id=?`, id);
    });
    await this.reschedule();
    return "ok";
  }

  private deleteEvent(id: string): void {
    for (const t of ["event_aliases", "replies", "deliveries", "calls", "hook_jobs"]) this.sql.exec(`DELETE FROM ${t} WHERE event_id=?`, id);
    this.sql.exec("DELETE FROM events WHERE id=?", id);
  }

  async setRoutes(deviceId: string, routes: RouteInput[]): Promise<AdminResult> {
    if (!this.all("SELECT 1 AS x FROM devices WHERE id=?", deviceId).length) return "not_found";
    if (!routes.some((r) => r.tier === "primary")) return "no_primary";
    const ids = new Set(routes.map((r) => r.contact_id));
    if (ids.size !== routes.length || [...ids].some((id) => !this.all("SELECT 1 AS x FROM contacts WHERE id=?", id).length)) return "invalid";
    return this.guardPrimary(() => {
      this.sql.exec("DELETE FROM routes WHERE device_id=?", deviceId);
      for (const r of routes) this.sql.exec("INSERT INTO routes(device_id, contact_id, tier) VALUES (?, ?, ?)", deviceId, r.contact_id, r.tier);
    }, true);
  }

  /** 変更の結果、通知先を持っていた端末から主な連絡先がなくなるなら取り消す */
  private guardPrimary(change: () => void, check: boolean): AdminResult {
    const broken = () => new Set(this.all<{ id: string }>(
      `SELECT id FROM devices d WHERE enabled=1 AND EXISTS(SELECT 1 FROM routes WHERE device_id=d.id) AND NOT EXISTS(
         SELECT 1 FROM routes r JOIN contacts c ON c.id=r.contact_id WHERE r.device_id=d.id AND r.tier='primary' AND c.enabled=1)`).map((d) => d.id));
    const before = broken();
    const cancelled = new Error("no_primary");
    try {
      this.ctx.storage.transactionSync(() => {
        change();
        if (check && [...broken()].some((id) => !before.has(id))) throw cancelled;
      });
      return "ok";
    } catch (e) {
      if (e === cancelled) return "no_primary";
      throw e;
    }
  }

  async startDrill(deviceId: string): Promise<EventView | "not_found" | "too_many_drills"> {
    if (!this.all("SELECT 1 AS x FROM devices WHERE id=? AND enabled=1", deviceId).length) return "not_found";
    const id = crypto.randomUUID();
    if (!(await this.acceptsDrill(deviceId, id))) return "too_many_drills";
    return (await this.createEvent(deviceId, { event_id: id, pressed_at: this.deps.now(), elapsed_ms: 0, drill: true }))!;
  }

  async adminEnrollCode(name: string): Promise<{ code: string; expires_at: string }> {
    const { code, expiresAt } = await this.createEnrollCode(name);
    return { code, expires_at: isoJst(expiresAt) };
  }

  /** 電話などで確認が取れたときに、管理者が「対応済み」にする */
  async closeEvent(id: string): Promise<AdminResult> {
    const e = this.eventRow(id);
    if (!e) return "not_found";
    if (e.state === "closed") return "ok";
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE events SET state='closed', ended_at=COALESCE(ended_at, ?), next_step_at=NULL WHERE id=?", this.deps.now(), id);
      this.cancelPending(id);
      this.share(id, closedMessage(textOf(e)));
      this.tellHooks(e, "closed");
    });
    await this.reschedule();
    return "ok";
  }

  // ---- 点検と監視 ----

  /** 端末からの 1 時間ごとの点検。LINE の鍵まで確かめるが、通数は使わない */
  async recordCheck(deviceId: string, input: CheckInput): Promise<CheckResult> {
    const tokenOk = await this.line.tokenOk();
    const primaries = this.all<Dest>(
      "SELECT c.name, c.dest_enc, c.lost_at FROM routes r JOIN contacts c ON c.id=r.contact_id WHERE r.device_id=? AND r.tier='primary' AND c.enabled=1", deviceId);
    const reachable = await Promise.all(primaries.map(async (c) => c.lost_at === null && (await this.destOf(c.dest_enc)) !== null));
    const lineOk = tokenOk && (!reachable.length || reachable.includes(true));
    const now = this.deps.now();
    const d = this.sql.exec<DeviceRow & { press_sound: number }>("SELECT * FROM devices WHERE id=?", deviceId).one();
    this.sql.exec("UPDATE devices SET last_check_at=?, last_check_json=? WHERE id=?", now, JSON.stringify(input), deviceId);
    const [missed] = this.all<{ dedup_key: string }>(
      "SELECT dedup_key FROM notices WHERE dedup_key LIKE ? AND created_at > ? ORDER BY id DESC LIMIT 1", `check-missing:${deviceId}:%`, d.last_check_at ?? 0);
    if (missed) this.insertNotice(`${missed.dedup_key}:back`, `「${d.name}」の点検が復旧しました`);
    if (input.battery !== null && input.battery <= this.config.deviceBatteryWarn) {
      this.insertNotice(`device-battery:${deviceId}:${jstDay(now)}`, `「${d.name}」の電池が残り ${input.battery}% です。電源につながっているかを確かめてください`);
    }
    if (!tokenOk) this.insertNotice(`line-token:${jstDay(now)}`, "LINE に接続できないか、アクセストークンが無効です。このままでは緊急通知が届かないおそれがあります");
    await this.reschedule();
    return { ok: true, line_ok: lineOk, server_time: isoJst(now), press_sound: !!d.press_sound };
  }

  /** 5 分ごとの見回り。止まった送信を動かし直し、異常を管理者へ知らせ、古い履歴を消す */
  async sweep(): Promise<void> {
    const now = this.deps.now();
    const { checkSilentMinutes, agentSilentMinutes, retentionDays } = this.config;
    await this.reschedule(); // 後の処理が失敗しても、送信は必ず再開する

    const devices = this.all<DeviceRow>("SELECT id, name, last_check_at, created_at FROM devices WHERE enabled=1");
    for (const { device: d, from, days } of missingChecks(devices, now, checkSilentMinutes)) {
      this.insertNotice(`check-missing:${d.id}:${from}:${days}`, `「${d.name}」から ${Math.floor((now - from) / HOUR)} 時間、点検が届いていません。停電、回線、機器の電源を確かめてください`);
    }
    for (const a of this.all<{ id: string; name: string; last_seen_at: number }>(
      "SELECT id, name, last_seen_at FROM agents WHERE enabled=1 AND last_seen_at < ?", now - agentSilentMinutes * MINUTE)) {
      this.insertNotice(`agent-silent:${a.id}:${a.last_seen_at}`, `「${a.name}」との接続が途絶えています。LINE の通知は動いています。その機器で行う監視やバックアップなどは止まっています`);
    }
    for (const c of this.all<Dest & { id: string }>("SELECT id, name, dest_enc, lost_at FROM contacts WHERE enabled=1")) {
      if ((await this.destOf(c.dest_enc)) === null) {
        this.insertNotice(`contact-key:${c.id}:${jstDay(now)}`, `「${c.name}」の宛先を読み取れないため、緊急通知が届きません。暗号鍵を元に戻すか、連絡先を登録し直してください`);
      }
    }
    for (const name of await this.hooks.broken()) this.insertNotice(`hook-key:${name}:${jstDay(now)}`, `外部連携「${name}」の送り先を読み取れません。暗号鍵を元に戻すか、登録し直してください`);
    const wrong = configProblems(this.env);
    if (wrong.length) this.insertNotice(`config:${jstDay(now)}`, `設定に誤りがあるため、既定値で動いています: ${wrong.join(", ")}`);
    this.purge(now - retentionDays * 24 * HOUR);
    await this.runAll([async () => this.phone.sweep(), async () => this.phone.purge(now - retentionDays * 24 * HOUR),
      async () => this.hooks.purge(now - retentionDays * 24 * HOUR)]);
    await this.checkQuota(now);
    await this.reschedule();
  }

  private async checkQuota(now: number): Promise<void> {
    const day = jstDay(now);
    if ((await this.ctx.storage.get<string>("quota_checked")) === day) return;
    let used: number;
    try { used = await this.line.consumption(); } catch { return; } // 次の見回りで調べ直す
    await this.ctx.storage.put({ quota_checked: day, quota_used: used });
    if (used >= this.config.lineQuotaWarn) this.insertNotice(`quota:${day.slice(0, 7)}`, `LINE の今月の送信数が ${used} 通になりました。無料枠を使い切ると通知が届きません`);
  }

  private purge(before: number): void {
    this.ctx.storage.transactionSync(() => {
      for (const { id } of this.all<{ id: string }>(
        "SELECT id FROM events WHERE received_at < ? AND next_step_at IS NULL LIMIT ?", before, PURGE_BATCH)) this.deleteEvent(id);
      this.sql.exec("DELETE FROM notices WHERE created_at < ? AND status<>'pending'", before);
      this.sql.exec("DELETE FROM counters WHERE day < ?", utcDay(before));
    });
  }

  private noticed(dedupKey: string): boolean {
    return this.all("SELECT 1 AS x FROM notices WHERE dedup_key=?", dedupKey).length > 0;
  }

  // ---- 管理者への通知 ----

  /** 緊急の内容そのものを管理者へ流す。通知と連絡先の組ごとに 1 回だけ */
  private trouble(e: EventRow, reason: string, contactId = ""): void {
    this.insertNotice(`event:${e.id}:trouble:${contactId}`,
      `${e.drill ? "【訓練】" : "【緊急】"}${quoted(e.call_name)}のボタンが押されました ${dateTimeText(e.pressed_at)} #${e.number}\n${reason}`);
  }

  private insertNotice(dedupKey: string, text: string): void {
    const now = this.deps.now();
    this.sql.exec("INSERT OR IGNORE INTO notices(dedup_key, text, status, next_attempt_at, created_at) VALUES (?, ?, 'pending', ?, ?)",
      dedupKey, text, now, now);
  }

  /** 管理者へ知らせる。同じ dedupKey は 1 回だけ */
  async addNotice(dedupKey: string, text: string): Promise<void> {
    this.insertNotice(dedupKey, text);
    await this.reschedule();
  }

  private async postAdmin(text: string): Promise<boolean> {
    try {
      const res = await this.deps.fetch(this.config.adminWebhookUrl, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10 * SECOND),
      });
      await res.body?.cancel();
      return res.ok;
    } catch { return false; }
  }

  /** 管理者への通知先が正しいかを確かめる */
  async testNotice(): Promise<boolean> {
    return this.postAdmin("見守りボタンからの試し送りです。この知らせが見えていれば、管理者への通知は届いています");
  }

  private async sendNotices(now: number): Promise<void> {
    const due = this.all<NoticeRow>(
      `UPDATE notices SET attempts = attempts + 1, next_attempt_at = ?
       WHERE id IN (SELECT id FROM notices WHERE status='pending' AND next_attempt_at <= ? ORDER BY id LIMIT ?)
       RETURNING id, dedup_key, text, attempts, created_at`, now + LEASE, now, NOTICE_BATCH);
    await Promise.all(due.map(async (n) => {
      const ok = await this.postAdmin(n.text);
      const expired = n.dedup_key.startsWith("event:") ? this.deps.now() - n.created_at > EMERGENCY_NOTICE_LIFETIME : n.attempts >= NOTICE_ATTEMPTS_MAX;
      const status = ok ? "sent" : expired ? "failed" : "pending";
      if (status === "failed") console.error("管理者への通知を諦めました", n.id);
      this.sql.exec("UPDATE notices SET status=?, next_attempt_at=? WHERE id=?", status, this.deps.now() + retryDelayMs(n.attempts), n.id);
    }));
  }

  // ---- アラーム ----

  /** 1 件の失敗でほかの処理を止めずに、すべて行う。失敗がなければ true */
  private async runAll(work: (() => Promise<void>)[]): Promise<boolean> {
    const results = await Promise.allSettled(work.map((w) => w()));
    const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason instanceof Error ? r.reason.name : "不明"] : []));
    if (errors.length) console.error("一部の処理に失敗しました", errors.join(", ")); // 例外の文には宛先が入りうるため、種類だけを残す
    return !errors.length;
  }

  /** 受け付けた直後に送る。アラームは同時に 1 つしか動かず、前の送信の応答待ちに巻き込まれるため */
  private async flush(): Promise<void> {
    const ok = await this.runAll(this.claimDue(this.deps.now()).map((d) => () => this.deliver(d)));
    const pause = ok ? 0 : FAILURE_PAUSE;
    await this.reschedule(pause);
    await this.runHooks(pause);
  }

  override async alarm(): Promise<void> {
    const now = this.deps.now();
    let ok = false;
    try {
      const stepsOk = await this.runAll(this.runSteps(now));
      ok = (await this.runAll([...this.claimDue(now).map((d) => () => this.deliver(d)), () => this.sendNotices(now)])) && stepsOk;
    } catch (e) {
      console.error("アラームの処理に失敗しました", e instanceof Error ? e.name : "不明");
    }
    const pause = ok ? 0 : FAILURE_PAUSE;
    this.deps.background(this.runHooks(pause)); // アラームは同時に 1 つしか動かない。連携先が遅くても、次の再通知を待たせない
    await this.reschedule(pause);
  }

  /** 送信待ち、再通知、管理者への通知のうち、最も早い時刻にアラームを合わせる */
  private async reschedule(pause = 0): Promise<void> {
    const { at } = this.sql.exec<{ at: number | null }>(
      `SELECT MIN(at) AS at FROM (
         SELECT MIN(next_attempt_at) AS at FROM deliveries WHERE status='pending'
         UNION ALL SELECT MIN(next_attempt_at) FROM notices WHERE status='pending'
         UNION ALL SELECT MIN(next_step_at) FROM events WHERE next_step_at IS NOT NULL)`).one();
    const times = [at, this.hooks.nextAt()].filter((t) => t !== null);
    if (!times.length) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(Math.min(...times), this.deps.now() + pause));
  }
}

export function coreStub(env: Env): DurableObjectStub<Core> {
  return env.CORE.get(env.CORE.idFromName("main"), { locationHint: "apac" });
}
