import { describe, expect, it } from "vitest";
import { honorific, lineMessage, parseReply, replyText, shareMessage, speechText, type EventText } from "../src/text";

const labels = ["確認しました", "電話します", "向かいます"];
const e: EventText = {
  number: 12, device: "お母さん", pressedAt: Date.parse("2026-12-26T21:14:00+09:00"), timeEstimated: false, drill: false,
};
const text = (ev: EventText, kind: "first" | "renotify" | "nudge") => (lineMessage(ev, kind, labels) as any).template.text as string;

describe("LINE の通知", () => {
  it("初回の通知", () => {
    const m = lineMessage(e, "first", labels) as any;
    expect(m.type).toBe("template");
    expect(m.template.type).toBe("buttons");
    expect(m.template.text).toBe("【緊急】「お母さん」のボタンが押されました\n12月26日(土) 21:14");
    expect(m.altText).toBe(m.template.text);
    expect(m.template.actions).toEqual(labels.map((l) => ({ type: "message", label: l, text: `${l} #12` })));
  });
  it("再通知", () => expect(text(e, "renotify")).toBe("【緊急・再通知】「お母さん」のボタンが押されました\n12月26日(土) 21:14"));
  it("再押下", () => expect(text(e, "nudge")).toBe("【緊急】「お母さん」のボタンがもう一度押されました\n12月26日(土) 21:14"));
  it("訓練", () => expect(text({ ...e, drill: true }, "first")).toBe("【訓練】「お母さん」のボタンが押されました\n12月26日(土) 21:14"));
  it("推定時刻", () => expect(text({ ...e, timeEstimated: true }, "first")).toMatch(/12月26日\(土\) 21:14 \(受信時刻\)$/));
  it("日付は日本時間で決まる", () =>
    expect(text({ ...e, pressedAt: Date.parse("2026-12-31T15:05:00Z") }, "first")).toContain("1月1日(金) 0:05"));
  it("長い名前でも 160 文字以内で、日時は残る", () => {
    const t = text({ ...e, device: "👵".repeat(100) }, "nudge");
    expect(t.length).toBeLessThanOrEqual(160);
    expect(t).toMatch(/21:14$/);
    expect(t).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/); // 絵文字を半分に切らない
  });
});

describe("返答と読み上げ", () => {
  it("読み上げ", () => expect(speechText(e)).toBe("緊急です。お母さんのボタンが21時14分に押されました。すぐに確認してください。"));
  it("訓練の読み上げ", () => expect(speechText({ ...e, drill: true })).toBe("訓練です。お母さんのボタンが21時14分に押されました。"));
  it.each([["太郎", "太郎さん"], ["お母さん", "お母さん"], ["花ちゃん", "花ちゃん"], ["次郎くん", "次郎くん"], ["山田様", "山田様"], ["ご家族", "ご家族"]])(
    "敬称: %s → %s", (name, expected) => expect(honorific(name)).toBe(expected));
  it("返答の文", () => expect(replyText("太郎", "向かいます")).toBe("太郎さんが向かいます"));
  it("他の連絡先に返答を知らせる", () =>
    expect(shareMessage(e, "太郎さんが向かいます")).toEqual({ type: "text", text: "太郎さんが向かいます\n(「お母さん」の通知 #12)" }));
  it("訓練の返答は訓練と分かる", () =>
    expect(shareMessage({ ...e, drill: true }, "太郎さんが向かいます")).toEqual({ type: "text", text: "【訓練】太郎さんが向かいます\n(「お母さん」の通知 #12)" }));
  it.each([["向かいます #12", { label: "向かいます", number: 12 }], [" 向かいます　＃12 ", { label: "向かいます", number: 12 }],
    ["今日は寒いね", null], ["向かいます", null], ["帰ります #12", null], ["明日向かいます #12", null]])(
    "%s を読み取る", (input, expected) => expect(parseReply(input, labels)).toEqual(expected));
});
