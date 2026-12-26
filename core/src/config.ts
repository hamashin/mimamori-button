import type { Scope, Settings } from "./types";

export interface Config {
  lineToken: string; lineSecret: string; encryptionKey: string; adminWebhookUrl: string;
  renotify: { minute: number; scope: Scope }[];
  replyLabels: string[]; lineQuotaWarn: number; requestWarn: number;
  checkDeadlineHour: number; agentSilentMinutes: number; retentionDays: number;
  accessTeamDomain: string; accessAud: string;
}

const REQUIRED = ["LINE_CHANNEL_ACCESS_TOKEN", "LINE_CHANNEL_SECRET", "ENCRYPTION_KEY", "ADMIN_WEBHOOK_URL",
  "RENOTIFY_SCHEDULE", "REPLY_LABELS"] as const;
const LABEL_MAX = 20; // LINE のボタンの文字数の上限
const LABEL_COUNT_MAX = 4; // LINE のボタンの数の上限

/** 設定を検査して変換する。問題があれば項目名だけを並べて例外にする (値は秘密を含むため出さない) */
export function loadConfig(env: Settings): Config {
  const bad = new Set<string>(REQUIRED.filter((k) => !env[k]?.trim()));

  const renotify = (env.RENOTIFY_SCHEDULE ?? "").split(",").map((part) => {
    const m = /^(\d+):(primary|all)$/.exec(part.trim());
    return m ? { minute: Number(m[1]), scope: m[2] as Scope } : null;
  });
  const ascending = renotify.every((s, i) => s && s.minute > (renotify[i - 1]?.minute ?? 0));
  if (!ascending) bad.add("RENOTIFY_SCHEDULE");

  const replyLabels = (env.REPLY_LABELS ?? "").split(",").map((s) => s.trim());
  if (replyLabels.length > LABEL_COUNT_MAX || replyLabels.some((l) => !l || [...l].length > LABEL_MAX)) bad.add("REPLY_LABELS");

  try { if (atob(env.ENCRYPTION_KEY ?? "").length !== 32) bad.add("ENCRYPTION_KEY"); } catch { bad.add("ENCRYPTION_KEY"); }

  const int = (key: keyof Settings, min: number, max: number): number => {
    const n = Number(env[key]);
    if (!env[key]?.trim() || !Number.isInteger(n) || n < min || n > max) bad.add(key);
    return n;
  };
  const config: Config = {
    lineToken: env.LINE_CHANNEL_ACCESS_TOKEN, lineSecret: env.LINE_CHANNEL_SECRET,
    encryptionKey: env.ENCRYPTION_KEY, adminWebhookUrl: env.ADMIN_WEBHOOK_URL,
    renotify: renotify.filter((s) => s !== null), replyLabels,
    lineQuotaWarn: int("LINE_QUOTA_WARN", 1, 1_000_000), requestWarn: int("REQUEST_WARN", 1, 1_000_000_000),
    checkDeadlineHour: int("CHECK_DEADLINE_HOUR", 0, 23), agentSilentMinutes: int("AGENT_SILENT_MINUTES", 1, 1440),
    retentionDays: int("RETENTION_DAYS", 1, 36_500),
    accessTeamDomain: env.ACCESS_TEAM_DOMAIN ?? "", accessAud: env.ACCESS_AUD ?? "",
  };
  if (bad.size) throw new Error(`設定が不足しているか不正です: ${[...bad].join(", ")}`);
  return config;
}
