import type { Deps } from "./types";

const API = "https://api.line.me/v2/bot";
const TIMEOUT_MS = 10_000;

export interface LineSource { type: string; userId?: string; groupId?: string }
export type PushResult = { kind: "accepted" } | { kind: "retry" | "failed"; error: string };

export class LineClient {
  constructor(private readonly token: string, private readonly deps: Deps, private readonly timeoutMs = TIMEOUT_MS) {}

  /** 応答がないまま待ち続けないように、必ず時間で打ち切る */
  private async call(path: string, init: { headers?: Record<string, string>; body?: object } = {}): Promise<Response> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), this.timeoutMs); });
    try {
      return await Promise.race([timeout, this.deps.fetch(`${API}${path}`, {
        method: init.body ? "POST" : "GET",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json", ...init.headers },
        body: init.body ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      })]);
    } finally { clearTimeout(timer); }
  }

  /** 同じ retryKey で送り直しても、LINE は 24 時間以内なら 1 通しか届けない (受付済みは 409) */
  async push(to: string, body: object, retryKey: string): Promise<PushResult> {
    let status: number;
    try {
      const res = await this.call("/message/push", { headers: { "x-line-retry-key": retryKey }, body: { to, messages: [body] } });
      status = res.status;
      await res.body?.cancel();
    } catch { return { kind: "retry", error: "通信エラー" }; }
    if (status === 200 || status === 409) return { kind: "accepted" };
    // 応答の本文には宛先が含まれることがあるため、番号だけを残す
    return { kind: status === 429 || status >= 500 ? "retry" : "failed", error: `HTTP ${status}` };
  }

  /** 応答メッセージ。通数に数えられない。失敗しても通知には影響しないため無視する */
  async reply(replyToken: string, answer: string | object[]): Promise<void> {
    try { await (await this.call("/message/reply", { body: { replyToken, messages: typeof answer === "string" ? [{ type: "text", text: answer }] : answer } })).body?.cancel(); } catch { /* 無視 */ }
  }

  async memberName(source: LineSource): Promise<string | null> {
    if (!source.userId) return null;
    const path = source.groupId ? `/group/${source.groupId}/member/${source.userId}` : `/profile/${source.userId}`;
    try {
      const res = await this.call(path);
      return res.ok ? ((await res.json()) as { displayName?: string }).displayName?.trim() || null : null;
    } catch { return null; }
  }

  async tokenOk(): Promise<boolean> {
    try {
      const res = await this.call("/info");
      await res.body?.cancel();
      return res.ok;
    } catch { return false; }
  }

  /** 今月送った通数 */
  async consumption(): Promise<number> {
    const res = await this.call("/message/quota/consumption");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return ((await res.json()) as { totalUsage: number }).totalUsage;
  }
}

/** Webhook の署名を、JSON に変換する前の本文で確かめる */
export async function verifySignature(raw: string, header: string | null, secret: string): Promise<boolean> {
  if (!header) return false;
  let given: Uint8Array<ArrayBuffer>;
  try { given = Uint8Array.from(atob(header), (ch) => ch.charCodeAt(0)); } catch { return false; }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, given, encoder.encode(raw));
}
