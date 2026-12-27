import type { Config } from "./config";
import { decrypt, encrypt, randomToken } from "./crypto";
import { MINUTE, retryDelayMs } from "./schedule";
import type { Deps } from "./types";

const SECOND = 1000;
const LEASE = 60 * SECOND; // 送信中に落ちたとき、次に試すまでの時間。応答を待つ時間の上限より長くする
const BATCH = 10; // 1 回に呼ぶ数。LINE と管理者への通知と合わせて、無料枠の外部通信 50 件に収める
const HEADERS_MAX = 10;
const HEADER_VALUE_MAX = 2000;
const URL_MAX = 2000;
const BODY_MAX = 4000;
const NAMES = ["type", "event_id", "number", "device_id", "device", "drill", "pressed_at", "time_estimated", "occurred_at", "text", "reply", "reply_name"] as const;
const PLACEHOLDER = /\{\{(\w+)\}\}/g;

export type HookType = "pressed" | "replied" | "closed";
const TYPES: readonly HookType[] = ["pressed", "replied", "closed"];
export type HookVars = {
  type: HookType | "test"; event_id: string; number: number; device_id: string; device: string; drill: boolean; pressed_at: string;
  time_estimated: boolean; occurred_at: string; text: string; reply: string | null; reply_name: string | null;
};
export interface HookTarget { url: string; method: "POST" | "PUT" | "GET"; headers: [string, string][]; body: string | null }
type Raw = { url?: unknown; method?: unknown; headers?: unknown; body?: unknown };
export type HookInput = Raw & { name: string; events: unknown };
export interface HookPatch { name?: string; enabled?: boolean; events?: HookType[] }
export type HookError = "invalid" | "bad_url" | "private_url" | "bad_header" | "bad_body" | "too_many";
export type HookView = { id: string; name: string; enabled: boolean; events: string[]; host: string | null; method: string; headers: string[]; custom: boolean };

type Saved = HookTarget & { secret: string };
type HookRow = { id: string; name: string; config_enc: string; events: string; enabled: number };
type JobRow = { id: number; key: string; event_id: string; hook_id: string; vars: string; attempts: number; created_at: number };

export interface HookHost {
  sql: SqlStorage; storage: DurableObjectStorage;
  deps(): Deps; config(): Config;
  notice(dedupKey: string, text: string): void;
}

export function parseEvents(v: unknown): HookType[] | null {
  return Array.isArray(v) && v.length && v.every((t) => TYPES.includes(t)) && new Set(v).size === v.length ? v : null;
}

/** Cloudflare から届かない宛先。家の中の機器は、トンネルなどで公開した名前で登録してもらう */
function isPrivate(host: string): boolean {
  const name = host.replace(/\.$/, "");
  return !name.includes(".") || /^[\d.]+$/.test(name) || /\.(local|lan|internal|localhost|home\.arpa)$/.test(name);
}

const contentType = (t: HookTarget): string => t.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "application/json";

/** 送り先を確かめる。ownHost はこのコア自身。自分を呼んで通知が増え続けるのを防ぐ */
export function parseTarget(raw: Raw, ownHost: string): HookTarget | { error: HookError } {
  let url: URL;
  try { url = new URL(typeof raw.url === "string" ? raw.url.trim() : ""); } catch { return { error: "bad_url" }; }
  if (url.protocol !== "https:" || url.username || url.password || url.href.length > URL_MAX || url.hostname === ownHost) return { error: "bad_url" };
  if (isPrivate(url.hostname)) return { error: "private_url" };

  const method = raw.method ?? "POST";
  if (method !== "POST" && method !== "PUT" && method !== "GET") return { error: "invalid" };

  const headers = raw.headers ?? [];
  const okHeader = (h: unknown) => Array.isArray(h) && h.length === 2 && typeof h[0] === "string" && typeof h[1] === "string"
    && /^[\w!#$%&'*+.^`|~-]+$/.test(h[0]) && !/^(host|content-length|x-mimamori-.*)$/i.test(h[0]) && /^[\x20-\x7e]{1,2000}$/.test(h[1]) && h[1].length <= HEADER_VALUE_MAX;
  if (!Array.isArray(headers) || headers.length > HEADERS_MAX || !headers.every(okHeader)) return { error: "bad_header" };

  if (raw.body !== undefined && raw.body !== null && typeof raw.body !== "string") return { error: "bad_body" };
  const body = raw.body?.trim() ? raw.body : null;
  const target: HookTarget = { url: url.href, method, headers: headers as [string, string][], body };
  if (body !== null) {
    if (method === "GET" || body.length > BODY_MAX) return { error: "bad_body" };
    if ([...body.matchAll(PLACEHOLDER)].some((m) => !(NAMES as readonly string[]).includes(m[1]!))) return { error: "bad_body" };
    if (/json/i.test(contentType(target))) {
      const sample: HookVars = { type: "test", event_id: "x", number: 1, device_id: "x", device: "x", drill: true, pressed_at: "x", time_estimated: false, occurred_at: "x", text: "x", reply: "x", reply_name: "x" };
      try { JSON.parse(render(target, sample)!); } catch { return { error: "bad_body" }; }
    }
  }
  return target;
}

/** 送る本文を作る。GET なら null。返答した人の名前は、本文を自分で決めたときだけ使える */
export function render(target: HookTarget, v: HookVars): string | null {
  if (target.method === "GET") return null;
  if (target.body === null) {
    const { device_id, device, reply_name: _name, ...rest } = v;
    return JSON.stringify({ ...rest, device: { id: device_id, name: device } });
  }
  const type = contentType(target);
  const escape = /json/i.test(type) ? (s: string) => JSON.stringify(s).slice(1, -1) : /x-www-form-urlencoded/i.test(type) ? encodeURIComponent : (s: string) => s;
  return target.body.replace(PLACEHOLDER, (_m, name: keyof HookVars) => escape(String(v[name] ?? "")));
}

/** 受け手が本物の知らせだと確かめるための署名。「時刻.本文」の HMAC-SHA256 (16 進数) */
export async function sign(secret: string, timestamp: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${body}`)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 押されたことなどを、登録された外部の API へ知らせる。失敗しても LINE と電話には影響させない */
export class Hooks {
  constructor(private readonly host: HookHost) {}

  private all<T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]): T[] {
    return this.host.sql.exec<T>(query, ...args).toArray();
  }
  private row(id: string): HookRow | undefined { return this.all<HookRow>("SELECT id, name, config_enc, events, enabled FROM hooks WHERE id=?", id)[0]; }
  private seal(saved: Saved): Promise<string> { return encrypt(JSON.stringify(saved), this.host.config().encryptionKey); }
  private async open(enc: string): Promise<Saved | null> {
    try { return JSON.parse(await decrypt(enc, this.host.config().encryptionKey)) as Saved; } catch { return null; }
  }
  async readable(enc: string): Promise<boolean> { return (await this.open(enc)) !== null; }

  // ---- 設定 ----

  async create(input: HookInput, ownHost: string): Promise<{ id: string; secret: string } | { error: HookError }> {
    const events = parseEvents(input.events);
    if (!events) return { error: "invalid" };
    const target = parseTarget(input, ownHost);
    if ("error" in target) return target;
    const [id, secret] = [`hok_${crypto.randomUUID()}`, randomToken()];
    const enc = await this.seal({ ...target, secret });
    if (this.all("SELECT id FROM hooks").length >= this.host.config().hookMax) return { error: "too_many" };
    this.host.sql.exec("INSERT INTO hooks(id, name, config_enc, events, created_at) VALUES (?, ?, ?, ?, ?)", id, input.name, enc, events.join(","), this.host.deps().now());
    return { id, secret };
  }

  async setTarget(id: string, raw: Raw, ownHost: string): Promise<"ok" | "not_found" | HookError> {
    const target = parseTarget(raw, ownHost);
    if ("error" in target) return target.error;
    const row = this.row(id);
    if (!row) return "not_found";
    const saved = await this.open(row.config_enc);
    if (!saved) return "invalid"; // 署名の鍵を引き継げない。登録し直してもらう
    this.host.sql.exec("UPDATE hooks SET config_enc=? WHERE id=?", await this.seal({ ...target, secret: saved.secret }), id);
    return "ok";
  }

  patch(id: string, p: HookPatch): "ok" | "not_found" {
    if (!this.row(id)) return "not_found";
    this.host.storage.transactionSync(() => {
      if (p.name !== undefined) this.host.sql.exec("UPDATE hooks SET name=? WHERE id=?", p.name, id);
      if (p.events !== undefined) this.host.sql.exec("UPDATE hooks SET events=? WHERE id=?", p.events.join(","), id);
      if (p.enabled !== undefined) this.host.sql.exec("UPDATE hooks SET enabled=? WHERE id=?", Number(p.enabled), id);
      if (p.enabled === false) this.cancel(id);
    });
    return "ok";
  }

  remove(id: string): "ok" | "not_found" {
    if (!this.row(id)) return "not_found";
    this.host.storage.transactionSync(() => {
      this.cancel(id);
      this.host.sql.exec("DELETE FROM hook_routes WHERE hook_id=?", id);
      this.host.sql.exec("DELETE FROM hooks WHERE id=?", id);
    });
    return "ok";
  }

  private cancel(hookId: string): void {
    this.host.sql.exec("UPDATE hook_jobs SET status='cancelled' WHERE hook_id=? AND status='pending'", hookId);
  }

  setRoutes(deviceId: string, ids: string[]): "ok" | "not_found" | "invalid" {
    if (!this.all("SELECT 1 AS x FROM devices WHERE id=?", deviceId).length) return "not_found";
    if (new Set(ids).size !== ids.length || ids.some((id) => !this.row(id))) return "invalid";
    this.host.storage.transactionSync(() => {
      this.host.sql.exec("DELETE FROM hook_routes WHERE device_id=?", deviceId);
      for (const id of ids) this.host.sql.exec("INSERT INTO hook_routes(device_id, hook_id) VALUES (?, ?)", deviceId, id);
    });
    return "ok";
  }

  routesOf(deviceId: string): string[] {
    return this.all<{ hook_id: string }>("SELECT hook_id FROM hook_routes WHERE device_id=? ORDER BY hook_id", deviceId).map((r) => r.hook_id);
  }

  /** 管理画面に出す内容。URL の全体、ヘッダーの値、本文は鍵を含みうるので出さない */
  async state(): Promise<HookView[]> {
    return Promise.all(this.all<HookRow>("SELECT id, name, config_enc, events, enabled FROM hooks ORDER BY created_at, id").map(async (r) => {
      const t = await this.open(r.config_enc);
      return {
        id: r.id, name: r.name, enabled: !!r.enabled, events: r.events.split(","), host: t && new URL(t.url).hostname,
        method: t?.method ?? "", headers: t?.headers.map(([k]) => k) ?? [], custom: !!t?.body,
      };
    }));
  }

  jobsOf(eventId: string): { hook: string; type: string; status: string; error: string | null }[] {
    return this.all(`SELECT COALESCE(h.name, '削除済み') AS hook, j.type, j.status, j.last_error AS error
      FROM hook_jobs j LEFT JOIN hooks h ON h.id=j.hook_id WHERE j.event_id=? ORDER BY j.id`, eventId);
  }

  // ---- 送信 ----

  /** 送信待ちを作る。ここで何が起きても、呼び出し元の緊急通知は止めない */
  enqueue(vars: HookVars & { type: HookType }): void {
    try {
      const now = this.host.deps().now();
      const targets = this.all<{ id: string; events: string }>(
        "SELECT h.id, h.events FROM hook_routes r JOIN hooks h ON h.id=r.hook_id WHERE r.device_id=? AND h.enabled=1", vars.device_id);
      for (const t of targets.filter((h) => h.events.split(",").includes(vars.type))) {
        this.host.sql.exec("INSERT INTO hook_jobs(key, event_id, hook_id, type, vars, status, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
          crypto.randomUUID(), vars.event_id, t.id, vars.type, JSON.stringify(vars), now, now);
      }
    } catch (e) { console.error("外部連携の予約に失敗しました", e instanceof Error ? e.name : "不明"); }
  }

  /** 次に送る時刻。同じ通知の前の知らせが残っているものは数えない */
  nextAt(): number | null {
    try { return this.all<{ at: number | null }>(`SELECT MIN(j.next_attempt_at) AS at FROM hook_jobs j WHERE ${READY}`)[0]?.at ?? null; } catch { return null; }
  }

  /** 期限の来た知らせを送り、その数を返す */
  async run(): Promise<number> {
    const now = this.host.deps().now();
    const due = this.all<JobRow>(
      `UPDATE hook_jobs SET attempts = attempts + 1, next_attempt_at = ?
       WHERE id IN (SELECT j.id FROM hook_jobs j WHERE ${READY} AND j.next_attempt_at <= ? ORDER BY j.next_attempt_at, j.id LIMIT ?)
       RETURNING id, key, event_id, hook_id, vars, attempts, created_at`, now + LEASE, now, BATCH);
    await Promise.all(due.map((j) => this.deliver(j)));
    return due.length;
  }

  private async deliver(j: JobRow): Promise<void> {
    const row = this.row(j.hook_id);
    if (!row) return;
    const r = await this.send(row, JSON.parse(j.vars) as HookVars, j.key);
    const now = this.host.deps().now();
    const next = now + retryDelayMs(j.attempts);
    const status = r.ok ? "sent" : r.retry && next - j.created_at <= this.host.config().hookRetryMinutes * MINUTE ? "pending" : "failed";
    const changed = this.all("UPDATE hook_jobs SET status=?, next_attempt_at=?, last_error=? WHERE id=? AND status='pending' RETURNING id",
      status, next, r.ok ? null : r.error, j.id).length > 0;
    if (changed && status === "failed" && !r.ok) {
      this.host.notice(`hook:${j.event_id}:${j.hook_id}`, `外部連携「${row.name}」に知らせを送れませんでした (${r.error})。LINE の通知には影響ありません`);
    }
  }

  private async send(row: HookRow, vars: HookVars, key: string): Promise<{ ok: true } | { ok: false; retry: boolean; error: string }> {
    const saved = await this.open(row.config_enc);
    if (!saved) return { ok: false, retry: false, error: "送り先を読み取れません。登録し直してください" };
    const timeoutMs = this.host.config().hookTimeoutSeconds * SECOND;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const body = render(saved, vars);
      const headers = new Headers(saved.headers);
      if (body !== null && !headers.has("content-type")) headers.set("content-type", "application/json");
      const timestamp = String(Math.floor(this.host.deps().now() / SECOND));
      headers.set("x-mimamori-id", key);
      headers.set("x-mimamori-timestamp", timestamp);
      headers.set("x-mimamori-signature", `sha256=${await sign(saved.secret, timestamp, body ?? "")}`);
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), timeoutMs); });
      // 転送先へは鍵を渡さない。ログイン画面へ送られただけなのに成功と扱うのも防ぐ
      const res = await Promise.race([late, this.host.deps().fetch(saved.url, { method: saved.method, headers, body, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) })]);
      void res.body?.cancel().catch(() => {});
      if (res.ok) return { ok: true };
      const moved = res.status >= 300 && res.status < 400;
      return { ok: false, retry: res.status >= 500 || res.status === 429 || res.status === 408, error: `HTTP ${res.status}${moved ? "。別の場所へ転送されました。URL か、ログインの設定を確かめてください" : ""}` };
    } catch { return { ok: false, retry: true, error: "接続できないか、応答がありません" }; } finally { clearTimeout(timer); }
  }

  /** 登録した内容で 1 回だけ送ってみる。連携先がなければ null */
  async test(id: string, vars: HookVars): Promise<{ ok: true } | { ok: false; error: string } | null> {
    const row = this.row(id);
    if (!row) return null;
    const r = await this.send(row, vars, crypto.randomUUID());
    return r.ok ? r : { ok: false, error: r.error };
  }

  // ---- 見回り ----

  /** 暗号鍵が変わって読めなくなった連携先の名前 */
  async broken(): Promise<string[]> {
    return (await this.state()).filter((h) => h.enabled && h.host === null).map((h) => h.name);
  }

  purge(before: number): void {
    this.host.sql.exec("DELETE FROM hook_jobs WHERE created_at < ? AND status<>'pending'", before);
  }
}

/** 押された知らせより先に、対応済みの知らせが届かないようにする */
const READY = `j.status='pending' AND NOT EXISTS(
  SELECT 1 FROM hook_jobs p WHERE p.event_id=j.event_id AND p.hook_id=j.hook_id AND p.status='pending' AND p.id<j.id)`;
