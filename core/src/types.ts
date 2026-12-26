import type { Core } from "./core";

/** 時刻と通信。試験で差し替えられるように、直接呼ばずに必ずここを通す */
export interface Deps { now(): number; fetch: typeof fetch }

/** `.env` の項目。値はすべて Worker の Secret として渡る */
export interface Settings {
  LINE_CHANNEL_ACCESS_TOKEN: string; LINE_CHANNEL_SECRET: string; ENCRYPTION_KEY: string;
  ADMIN_WEBHOOK_URL: string; ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string;
  RENOTIFY_SCHEDULE: string; REPLY_LABELS: string; LINE_QUOTA_WARN: string; REQUEST_WARN: string;
  CHECK_DEADLINE_HOUR: string; AGENT_SILENT_MINUTES: string; RETENTION_DAYS: string;
}
export interface Env extends Settings { CORE: DurableObjectNamespace<Core>; ASSETS: Fetcher }

export type Scope = "primary" | "all";
export type Tier = "primary" | "backup";
export type EventState = "sending" | "notified" | "replied" | "closed";

/** 端末に返す通知の状態 */
export interface EventView {
  event_id: string; number: number; state: EventState;
  pressed_at: string;
  replies: { text: string; at: string }[];
}

/** ホームラボの連携プログラムに返す通知 */
export interface AgentEvent {
  event_id: string; number: number; state: EventState; drill: boolean;
  speech: string;
  reply_speech: string | null;
}
