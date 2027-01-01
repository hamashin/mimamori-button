import type { Scope, Settings } from "./types";

export interface Config {
  lineToken: string; lineSecret: string; encryptionKey: string; adminWebhookUrl: string;
  renotify: { minute: number; scope: Scope }[];
  replyLabels: string[]; ackLabel: string; doneLabel: string; followupMinutes: number; lineQuotaWarn: number; requestWarn: number;
  checkSilentMinutes: number; deviceBatteryWarn: number; drillDailyMax: number; agentSilentMinutes: number; retentionDays: number;
  callStartMinutes: number; callRingSeconds: number; callAnswerWaitSeconds: number; callRoundPauseSeconds: number; callRounds: number;
  callPollSeconds: number; callWatchSeconds: number; callerSilentMinutes: number; callerBatteryWarn: number; simRemindDays: number;
  hookMax: number; hookRetryMinutes: number; hookTimeoutSeconds: number;
  accessTeamDomain: string; accessAud: string; manualUrl: string;
}

const REQUIRED = ["LINE_CHANNEL_ACCESS_TOKEN", "LINE_CHANNEL_SECRET", "ENCRYPTION_KEY", "ADMIN_WEBHOOK_URL"] as const;
/** 不正な値の代わりに使う。.env.sample と同じ値にする */
const DEFAULTS = {
  RENOTIFY_SCHEDULE: "3:primary,6:primary,9:primary,10:all,20:all,30:all", REPLY_LABELS: "確認しました,電話します,向かいます",
  ACK_LABEL: "確認しました", DONE_LABEL: "対応しました", FOLLOWUP_MINUTES: 15,
  LINE_QUOTA_WARN: 150, REQUEST_WARN: 50_000, CHECK_SILENT_MINUTES: 180, DEVICE_BATTERY_WARN: 50, DRILL_DAILY_MAX: 20, AGENT_SILENT_MINUTES: 15, RETENTION_DAYS: 365,
  CALL_START_MINUTES: 3, CALL_RING_SECONDS: 20, CALL_ANSWER_WAIT_SECONDS: 60, CALL_ROUND_PAUSE_SECONDS: 120, CALL_ROUNDS: 3,
  CALL_POLL_SECONDS: 10, CALL_WATCH_SECONDS: 3, CALLER_SILENT_MINUTES: 15, CALLER_BATTERY_WARN: 30, SIM_REMIND_DAYS: 14,
  HOOK_MAX: 10, HOOK_RETRY_MINUTES: 10, HOOK_TIMEOUT_SECONDS: 10,
} as const;
type TextKey = "RENOTIFY_SCHEDULE" | "REPLY_LABELS" | "ACK_LABEL" | "DONE_LABEL";
const LABEL_MAX = 20; // LINE のボタンの文字数の上限
const LABEL_COUNT_MAX = 4; // LINE のボタンの数の上限

function parseRenotify(value: string): Config["renotify"] | null {
  const steps: Config["renotify"] = [];
  for (const part of value.split(",")) {
    const m = /^(\d+):(primary|all)$/.exec(part.trim());
    if (!m || Number(m[1]) <= (steps.at(-1)?.minute ?? 0)) return null;
    steps.push({ minute: Number(m[1]), scope: m[2] as Scope });
  }
  return steps;
}

function parseLabels(value: string): string[] | null {
  const labels = value.split(",").map((s) => s.trim());
  return labels.length > LABEL_COUNT_MAX || labels.some((l) => !l || [...l].length > LABEL_MAX) ? null : labels;
}

const parseLabel = (value: string): string | null => { const l = value.trim(); return l && !l.includes(",") && [...l].length <= LABEL_MAX ? l : null; };

/** missing は送信に欠かせない項目。defaulted は不正なので既定値に替えた項目 */
function parse(env: Settings): { config: Config; missing: string[]; defaulted: string[] } {
  const missing = new Set<string>(REQUIRED.filter((k) => !env[k]?.trim()));
  try { if (atob(env.ENCRYPTION_KEY ?? "").length !== 32) missing.add("ENCRYPTION_KEY"); } catch { missing.add("ENCRYPTION_KEY"); }

  const defaulted: string[] = [];
  const text = <T>(key: TextKey, read: (v: string) => T | null): T => {
    const value = read(env[key] ?? "");
    if (value === null) defaulted.push(key);
    return value ?? read(DEFAULTS[key])!;
  };
  const int = (key: Exclude<keyof typeof DEFAULTS, TextKey>, min: number, max: number): number => {
    const n = Number(env[key]);
    if (env[key]?.trim() && Number.isInteger(n) && n >= min && n <= max) return n;
    defaulted.push(key);
    return DEFAULTS[key];
  };
  const manualUrl = env.MANUAL_URL?.trim() ?? "";
  const manualOk = !manualUrl || /^https:\/\/[^\s/]+\/\S*$/.test(manualUrl);
  if (!manualOk) defaulted.push("MANUAL_URL");
  const config: Config = {
    lineToken: env.LINE_CHANNEL_ACCESS_TOKEN, lineSecret: env.LINE_CHANNEL_SECRET,
    encryptionKey: env.ENCRYPTION_KEY, adminWebhookUrl: env.ADMIN_WEBHOOK_URL,
    renotify: text("RENOTIFY_SCHEDULE", parseRenotify), replyLabels: text("REPLY_LABELS", parseLabels),
    ackLabel: text("ACK_LABEL", parseLabel), doneLabel: text("DONE_LABEL", parseLabel), followupMinutes: int("FOLLOWUP_MINUTES", 0, 1440),
    lineQuotaWarn: int("LINE_QUOTA_WARN", 1, 1_000_000), requestWarn: int("REQUEST_WARN", 1, 1_000_000_000),
    checkSilentMinutes: int("CHECK_SILENT_MINUTES", 70, 10_080), deviceBatteryWarn: int("DEVICE_BATTERY_WARN", 1, 99),
    drillDailyMax: int("DRILL_DAILY_MAX", 1, 1000), agentSilentMinutes: int("AGENT_SILENT_MINUTES", 1, 1440),
    retentionDays: int("RETENTION_DAYS", 1, 36_500),
    callStartMinutes: int("CALL_START_MINUTES", 1, 60),
    callRingSeconds: int("CALL_RING_SECONDS", 10, 120),
    callAnswerWaitSeconds: int("CALL_ANSWER_WAIT_SECONDS", 10, 600),
    callRoundPauseSeconds: int("CALL_ROUND_PAUSE_SECONDS", 30, 3600),
    callRounds: int("CALL_ROUNDS", 1, 20),
    callPollSeconds: int("CALL_POLL_SECONDS", 5, 300),
    callWatchSeconds: int("CALL_WATCH_SECONDS", 1, 30),
    callerSilentMinutes: int("CALLER_SILENT_MINUTES", 6, 1440),
    callerBatteryWarn: int("CALLER_BATTERY_WARN", 1, 99),
    simRemindDays: int("SIM_REMIND_DAYS", 4, 90),
    hookMax: int("HOOK_MAX", 1, 100),
    hookRetryMinutes: int("HOOK_RETRY_MINUTES", 1, 1440),
    hookTimeoutSeconds: int("HOOK_TIMEOUT_SECONDS", 1, 30),
    accessTeamDomain: env.ACCESS_TEAM_DOMAIN ?? "", accessAud: env.ACCESS_AUD ?? "", manualUrl: manualOk ? manualUrl : "",
  };
  // 返答ボタンにない文だと、尋ね直す働きが黙って止まる
  if (config.followupMinutes && !config.replyLabels.includes(config.ackLabel) && !defaulted.includes("ACK_LABEL")) defaulted.push("ACK_LABEL");
  return { config, missing: [...missing], defaulted };
}

/** 直すべき項目の名前。値は秘密を含むため出さない */
export function configProblems(env: Settings): string[] {
  const { missing, defaulted } = parse(env);
  return [...missing, ...defaulted];
}

/** 送信に欠かせない項目がなければ例外にする。それ以外の誤りでは、緊急通知を止めないために既定値で動く */
export function loadConfig(env: Settings): Config {
  const { config, missing } = parse(env);
  if (missing.length) throw new Error(`設定が不足しているか不正です: ${missing.join(", ")}`);
  return config;
}
