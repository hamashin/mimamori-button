import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";
import { testEnv } from "./helpers";

const validEnv = { ...testEnv };

describe("loadConfig", () => {
  it("既定の再通知を読み取る", () => expect(loadConfig(validEnv).renotify).toEqual([
    { minute: 3, scope: "primary" }, { minute: 6, scope: "primary" }, { minute: 9, scope: "primary" },
    { minute: 10, scope: "all" }, { minute: 20, scope: "all" }, { minute: 30, scope: "all" }]));

  it("数値と返答の文言を変換する", () => {
    const c = loadConfig(validEnv);
    expect(c.replyLabels).toEqual(["確認しました", "電話します", "向かいます"]);
    expect([c.lineQuotaWarn, c.checkDeadlineHour, c.retentionDays]).toEqual([150, 11, 365]);
  });

  it("不足した項目名をすべて示し、値は示さない", () => {
    let message = "";
    try { loadConfig({ ...validEnv, LINE_CHANNEL_SECRET: "", ADMIN_WEBHOOK_URL: "" }); } catch (e) { message = String(e); }
    expect(message).toContain("LINE_CHANNEL_SECRET");
    expect(message).toContain("ADMIN_WEBHOOK_URL");
    expect(message).not.toContain("test-line-token");
  });

  it.each([
    ["RENOTIFY_SCHEDULE", "3:everyone"], ["RENOTIFY_SCHEDULE", "6:primary,3:primary"], ["LINE_QUOTA_WARN", "many"],
    ["REPLY_LABELS", "a,b,c,d,e"], ["REPLY_LABELS", "二十文字を超える長い長い長い長い長い返答の文言"], ["ENCRYPTION_KEY", "c2hvcnQ="],
  ])("不正な %s を拒否する", (key, value) =>
    expect(() => loadConfig({ ...validEnv, [key]: value })).toThrow(key));

  it("Access の設定は空でもよい (管理画面が閉じるだけ)", () =>
    expect(loadConfig({ ...validEnv, ACCESS_AUD: "", ACCESS_TEAM_DOMAIN: "" }).accessAud).toBe(""));
});
