import type { CheckState } from "./monitor";

/** first=初回、renotify=再通知、nudge=もう一度押された、share=他の人の返答の知らせ、followup=「確認しました」だけのときの問い合わせ */
export type NoticeKind = "first" | "renotify" | "nudge" | "share" | "followup";

export type AlertKind = Exclude<NoticeKind, "share" | "followup">;

export interface EventText { number: number; device: string; pressedAt: number; timeEstimated: boolean; drill: boolean }

const TIME_ZONE = "Asia/Tokyo";
const NAME_MAX = 30; // 絵文字だけの名前でも、LINE のボタン付き通知の上限 160 文字に収まる長さ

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
  return chars.length <= NAME_MAX ? name : `${chars.slice(0, NAME_MAX - 1).join("")}…`;
}

/** 押したのが誰かは分からないので、人ではなく M5 の名前として示す */
export const quoted = (device: string): string => `「${shorten(device)}」`;

/** 敬称で終わっていない名前に「さん」を付ける */
export function honorific(name: string): string {
  return /(さん|ちゃん|くん|君|様|さま|ご家族)$/.test(name) ? name : `${name}さん`;
}

export function lineMessage(e: EventText, kind: AlertKind, labels: string[]): object {
  const head = e.drill ? "【訓練】" : kind === "renotify" ? "【緊急・再通知】" : "【緊急】";
  const action = kind === "nudge" ? "もう一度押されました" : "押されました";
  const text = `${head}${quoted(e.device)}のボタンが${action}\n${dateTimeText(e.pressedAt)}${e.timeEstimated ? " (受信時刻)" : ""}`;
  return withButtons(text, labels, e.number);
}

// postback ではグループで押した人の ID が取れないことがあるため、発言として返してもらう
const withButtons = (text: string, labels: string[], number: number): object => ({
  type: "template", altText: text,
  template: { type: "buttons", text, actions: labels.map((label) => ({ type: "message", label, text: `${label} #${number}` })) },
});

/** 「確認しました」だけで止まっていないかを尋ねる */
export function followupMessage(e: EventText, ackLabel: string, labels: string[]): object {
  return withButtons(`【確認】${quoted(e.device)}の通知 #${e.number} は「${ackLabel}」のままです\n対応できましたか`, labels, e.number);
}

/** 返答の後に、解決したら終えてもらうための案内 */
export function resolveMessage(number: number, doneLabel: string): object {
  return withButtons(`状況が確認できて解決したら「${doneLabel}」を押してください (通知 #${number} を終了します)`, [doneLabel], number);
}

export function replyText(name: string, label: string): string {
  return `${honorific(shorten(name))}が${label}`;
}

export function closedMessage(e: EventText): object {
  return { type: "text", text: `${e.drill ? "【訓練】" : ""}${quoted(e.device)}の通知 #${e.number} は対応済みになりました` };
}

export function stoppedMessage(e: EventText): object {
  return { type: "text", text: `管理者が${quoted(e.device)}を使わない設定にしたため、通知 #${e.number} を終了しました` };
}

/** 外部連携に渡す 1 行の文 */
export function hookText(e: EventText, type: "pressed" | "replied" | "closed", label = ""): string {
  if (type === "pressed") return `${e.drill ? "【訓練】" : "【緊急】"}${quoted(e.device)}のボタンが押されました (${dateTimeText(e.pressedAt)})`;
  return `${e.drill ? "【訓練】" : ""}${quoted(e.device)}の通知 #${e.number} ${type === "replied" ? `に返答がありました: ${label}` : "は対応済みになりました"}`;
}

export function shareMessage(e: EventText, reply: string): { type: "text"; text: string } {
  return { type: "text", text: `${e.drill ? "【訓練】" : ""}${reply}\n(${quoted(e.device)}の通知 #${e.number})` };
}

export function speechText(e: EventText): string {
  const { hour, minute } = clock(e.pressedAt);
  const pressed = `${shorten(e.device)}のボタンが${hour}時${minute}分に押されました。`;
  return e.drill ? `訓練です。${pressed}` : `緊急です。${pressed}すぐに確認してください。`;
}

/** 「向かいます #12」を読み取る。それ以外の発言は null */
export function parseReply(text: string, labels: string[]): { label: string; number: number } | null {
  const m = /^(.+?)\s*[#＃]([\d０-９]{1,9})$/.exec(text.trim());
  return m && labels.includes(m[1]!) ? { label: m[1]!, number: Number(m[2]!.normalize("NFKC")) } : null;
}

/** 使い方を尋ねる発言か、番号付きの返答の書き間違い (例: 「むかいます #1」「向かいます#」) か */
export const asksHelp = (text: string): boolean =>
  /^(?:ヘルプ|へるぷ|help|使い方|使いかた|コマンド)(?:は|を教えて)?[？?]?$/i.test(text.trim()) || /^[^\s#＃]{1,20}\s*[#＃]\s*[\d０-９]*$/.test(text.trim());

export const helpText = (labels: string[], callerNumbers: string[] = [], manualUrl = ""): string => ["使える言葉", "・状態 … 端末の最後の点検の結果", "・ヘルプ … この案内", "",
  "通知への返答 (番号は通知の # の数字)", ...labels.map((l) => `・${l} #12`),
  ...(manualUrl ? ["", "使い方の説明書", manualUrl] : []),
  ...(callerNumbers.length ? ["", "緊急のとき、次の番号から電話がかかることがあります。「見守り 緊急」の名前で電話帳に登録してください",
    ...callerNumbers.map((n) => n.replace(/^(0\d0)(\d{4})(\d{4})$/, "$1-$2-$3"))] : [])].join("\n");

/** 「状態」「接続状況を教えて」など、端末の状態を尋ねる発言か。雑談に反応しないよう、全体が一致したときだけ */
export const asksStatus = (text: string): boolean =>
  /^(?:端末の)?(?:接続)?(?:状態|状況)(?:は|を教えて|を?確認)?[？?]?$/.test(text.trim());

export function statusText(devices: { name: string; state: CheckState; lastCheckAt: number | null }[]): string {
  if (!devices.length) return "このトークに通知する端末はありません";
  const lines = devices.map((d) => {
    const last = d.lastCheckAt === null ? "" : ` (最後の点検 ${dateTimeText(d.lastCheckAt)})`;
    const state = { off: "停止中です。ボタンを押しても通知されません", never: "まだ点検がありません", ok: `正常${last}`, missing: `点検が届いていません${last}` }[d.state];
    return `${quoted(d.name)}: ${state}`;
  });
  return [...lines, "点検は 1 時間ごとです。その後に切れた場合は、すぐには分かりません"].join("\n");
}
