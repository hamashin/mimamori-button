import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// 試験用の値。実在する鍵や宛先ではない
const bindings = {
  LINE_CHANNEL_ACCESS_TOKEN: "test-line-token",
  LINE_CHANNEL_SECRET: "test-line-secret",
  ENCRYPTION_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
  ADMIN_WEBHOOK_URL: "https://admin.example.com/hook",
  ACCESS_TEAM_DOMAIN: "team.example.com",
  ACCESS_AUD: "test-aud",
  RENOTIFY_SCHEDULE: "3:primary,6:primary,9:primary,10:all,20:all,30:all",
  REPLY_LABELS: "確認しました,電話します,向かいます",
  LINE_QUOTA_WARN: "150",
  REQUEST_WARN: "50000",
  ACK_LABEL: "確認しました",
  DONE_LABEL: "対応しました",
  FOLLOWUP_MINUTES: "15",
  CHECK_SILENT_MINUTES: "180",
  DEVICE_BATTERY_WARN: "50",
  DRILL_DAILY_MAX: "20",
  AGENT_SILENT_MINUTES: "15",
  RETENTION_DAYS: "365",
  CALL_START_MINUTES: "3",
  CALL_RING_SECONDS: "20",
  CALL_ANSWER_WAIT_SECONDS: "60",
  CALL_ROUND_PAUSE_SECONDS: "120",
  CALL_ROUNDS: "3",
  CALL_POLL_SECONDS: "10",
  MANUAL_URL: "https://example.com/manual.pdf",
  CALL_WATCH_SECONDS: "3",
  CALLER_SILENT_MINUTES: "15",
  CALLER_BATTERY_WARN: "30",
  SIM_REMIND_DAYS: "14",
  HOOK_MAX: "10",
  HOOK_RETRY_MINUTES: "10",
  HOOK_TIMEOUT_SECONDS: "10",
};

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { bindings } })],
  test: { setupFiles: ["./test/setup.ts"] },
});
