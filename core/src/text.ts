/** first=初回、renotify=再通知、nudge=もう一度押された、share=他の人の返答の知らせ */
export type NoticeKind = "first" | "renotify" | "nudge" | "share";

export interface EventText { number: number; callName: string; pressedAt: number; timeEstimated: boolean; drill: boolean }

const TIME_ZONE = "Asia/Tokyo";
const CALL_NAME_MAX = 30; // 絵文字だけの呼び名でも、LINE のボタン付き通知の上限 160 文字に収まる長さ

const dateFormat = new Intl.DateTimeFormat("ja-JP", { timeZone: TIME_ZONE, month: "numeric", day: "numeric", weekday: "short" });
const timeFormat = new Intl.DateTimeFormat("ja-JP", { timeZone: TIME_ZONE, hour: "numeric", minute: "numeric", hourCycle: "h23" });

const partsOf = (format: Intl.DateTimeFormat, at: number): Record<string, string> =>
  Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));

function clock(at: number): { hour: number; minute: number } {
  const p = partsOf(timeFormat, at);
  return { hour: Number(p.hour), minute: Number(p.minute) };
}

/** 例: 12月26日(土) 21:14 */
export function dateTimeText(at: number): string {
  const d = partsOf(dateFormat, at);
  const { hour, minute } = clock(at);
  return `${d.month}月${d.day}日(${d.weekday}) ${hour}:${String(minute).padStart(2, "0")}`;
}

function shorten(name: string): string {
  const chars = [...name];
  return chars.length <= CALL_NAME_MAX ? name : `${chars.slice(0, CALL_NAME_MAX - 1).join("")}…`;
}

/** 敬称で終わっていない名前に「さん」を付ける */
export function honorific(name: string): string {
  return /(さん|ちゃん|くん|君|様|さま|ご家族)$/.test(name) ? name : `${name}さん`;
}

export function lineMessage(e: EventText, kind: Exclude<NoticeKind, "share">, labels: string[]): object {
  const head = e.drill ? "【訓練】" : kind === "renotify" ? "【緊急・再通知】" : "【緊急】";
  const action = kind === "nudge" ? "もう一度ボタンを押しました" : "ボタンを押しました";
  const text = `${head}${shorten(e.callName)}が${action}\n${dateTimeText(e.pressedAt)}${e.timeEstimated ? " (受信時刻)" : ""}`;
  return {
    type: "template",
    altText: text,
    template: {
      type: "buttons",
      text,
      // postback ではグループで押した人の ID が取れないことがあるため、発言として返してもらう
      actions: labels.map((label) => ({ type: "message", label, text: `${label} #${e.number}` })),
    },
  };
}

export function replyText(name: string, label: string): string {
  return `${honorific(shorten(name))}が${label}`;
}

export function closedMessage(e: EventText): object {
  return { type: "text", text: `${e.drill ? "【訓練】" : ""}${shorten(e.callName)}の通知 #${e.number} は対応済みになりました` };
}

export function shareMessage(e: EventText, reply: string): { type: "text"; text: string } {
  return { type: "text", text: `${e.drill ? "【訓練】" : ""}${reply}\n(${shorten(e.callName)}の通知 #${e.number})` };
}

export function speechText(e: EventText): string {
  const { hour, minute } = clock(e.pressedAt);
  const pressed = `${shorten(e.callName)}が${hour}時${minute}分にボタンを押しました。`;
  return e.drill ? `訓練です。${pressed}` : `緊急です。${pressed}すぐに確認してください。`;
}

/** 「向かいます #12」を読み取る。それ以外の発言は null */
export function parseReply(text: string, labels: string[]): { label: string; number: number } | null {
  const m = /^(.+?)\s*[#＃](\d{1,9})$/.exec(text.trim());
  return m && labels.includes(m[1]!) ? { label: m[1]!, number: Number(m[2]) } : null;
}
