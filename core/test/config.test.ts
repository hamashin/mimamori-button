import { describe, expect, it } from "vitest";
import { configProblems, loadConfig } from "../src/config";
import { testEnv } from "./helpers";

const validEnv = { ...testEnv };

describe("loadConfig", () => {
  it("既定の再通知を読み取る", () => expect(loadConfig(validEnv).renotify).toEqual([
    { minute: 3, scope: "primary" }, { minute: 6, scope: "primary" }, { minute: 9, scope: "primary" },
    { minute: 10, scope: "all" }, { minute: 20, scope: "all" }, { minute: 30, scope: "all" }]));

  it("数値と返答の文言を変換する", () => {
    const c = loadConfig(validEnv);
    expect(c.replyLabels).toEqual(["確認しました", "電話します", "向かいます"]);
    expect([c.lineQuotaWarn, c.checkSilentMinutes, c.retentionDays]).toEqual([150, 180, 365]);
    expect([c.ackLabel, c.doneLabel, c.followupMinutes]).toEqual(["確認しました", "対応しました", 15]);
  });

  it("ACK_LABEL が返答ボタンにないと、尋ね直しが動かないので知らせる。尋ねない設定なら問わない", () => {
    expect(configProblems({ ...validEnv, REPLY_LABELS: "見ました,向かいます" })).toEqual(["ACK_LABEL"]);
    expect(configProblems({ ...validEnv, REPLY_LABELS: "見ました,向かいます", ACK_LABEL: "見ました" })).toEqual([]);
    expect(configProblems({ ...validEnv, REPLY_LABELS: "見ました,向かいます", FOLLOWUP_MINUTES: "0" })).toEqual([]);
  });

  it("説明書の URL は、空なら案内せず、https でなければ知らせて使わない", () => {
    expect(loadConfig(validEnv).manualUrl).toBe("https://example.com/manual.pdf");
    expect([configProblems({ ...validEnv, MANUAL_URL: "" }), loadConfig({ ...validEnv, MANUAL_URL: "" }).manualUrl]).toEqual([[], ""]);
    expect([configProblems({ ...validEnv, MANUAL_URL: "http://example.com/a" }), loadConfig({ ...validEnv, MANUAL_URL: "http://example.com/a" }).manualUrl]).toEqual([["MANUAL_URL"], ""]);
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
    ["REPLY_LABELS", "a,b,c,d,e"], ["REPLY_LABELS", "二十文字を超える長い長い長い長い長い返答の文言"],
  ])("不正な %s は、項目名を示して既定値で動く", (key, value) => {
    const env = { ...validEnv, [key]: value };
    expect(configProblems(env)).toEqual([key]);
    expect(loadConfig(env)).toEqual(loadConfig(validEnv)); // 試験用の値は既定値と同じ
  });

  it("暗号鍵の長さが違えば拒否する", () =>
    expect(() => loadConfig({ ...validEnv, ENCRYPTION_KEY: "c2hvcnQ=" })).toThrow("ENCRYPTION_KEY"));

  it("Access の設定は空でもよい (管理画面が閉じるだけ)", () =>
    expect(loadConfig({ ...validEnv, ACCESS_AUD: "", ACCESS_TEAM_DOMAIN: "" }).accessAud).toBe(""));
});
