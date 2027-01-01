import type { Core } from "./core";

/** 時刻と通信。試験で差し替えられるように、直接呼ばずに必ずここを通す */
export interface Deps { now(): number; fetch: typeof fetch }
export interface CoreDeps extends Deps {
  /** 応答を待たせずに続ける処理を引き受ける */
  background(work: Promise<void>): void;
}

/** `.env` の項目。値はすべて Worker の Secret として渡る */
export interface Settings {
  LINE_CHANNEL_ACCESS_TOKEN: string; LINE_CHANNEL_SECRET: string; ENCRYPTION_KEY: string;
  ADMIN_WEBHOOK_URL: string; ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string;
  RENOTIFY_SCHEDULE: string; REPLY_LABELS: string; ACK_LABEL: string; DONE_LABEL: string; FOLLOWUP_MINUTES: string; LINE_QUOTA_WARN: string; REQUEST_WARN: string;
  CHECK_SILENT_MINUTES: string; DEVICE_BATTERY_WARN: string; DRILL_DAILY_MAX: string; AGENT_SILENT_MINUTES: string; RETENTION_DAYS: string;
  CALL_START_MINUTES: string; CALL_RING_SECONDS: string; CALL_ANSWER_WAIT_SECONDS: string; CALL_ROUND_PAUSE_SECONDS: string; CALL_ROUNDS: string;
  CALL_POLL_SECONDS: string; CALL_WATCH_SECONDS: string; CALLER_SILENT_MINUTES: string; CALLER_BATTERY_WARN: string; SIM_REMIND_DAYS: string;
  MANUAL_URL: string;
  HOOK_MAX: string; HOOK_RETRY_MINUTES: string; HOOK_TIMEOUT_SECONDS: string;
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

export type BackupRow = Record<string, string | number | null>;
/** 書き出した設定と履歴。宛先は暗号化されたまま、鍵はハッシュのまま */
export interface BackupV1 { version: 1; schema: number; exported_at: string; tables: Record<string, BackupRow[]> }
