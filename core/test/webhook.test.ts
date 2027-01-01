import { beforeEach, describe, expect, it } from "vitest";
import { call, eventInput, MINUTE, runUntil, seedContact, seedDevice, seedHome, seedRoute, setupCore, sqlOf, T0, testEnv, type Ctx } from "./helpers";

let ctx: Ctx;
beforeEach(async () => { ctx = await setupCore(); });
const at = (min: number) => runUntil(ctx, T0 + min * MINUTE);
const group = (g: string, u = "U1") => ({ type: "group", groupId: g, userId: u });

async function sign(raw: string, secret = testEnv.LINE_CHANNEL_SECRET) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(raw)))));
}
async function webhook(events: object[], signature?: string) {
  const raw = JSON.stringify({ destination: "x", events });
  return call("/line/webhook", { body: raw, headers: { "x-line-signature": signature ?? (await sign(raw)) } });
}
const say = (text: string, source: object, id = crypto.randomUUID()) =>
  webhook([{ type: "message", webhookEventId: id, replyToken: "rt", source, message: { type: "text", text } }]);
const answers = () => ctx.http.calls.filter((c) => c.url.endsWith("/message/reply")).map((c) => c.body.messages[0].text as string);

/** 名前の問い合わせに、U1 は太郎、U2 は花子と答える */
const names = (c: { url: string }) => {
  const m = /\/(?:member|profile)\/(U\d)$/.exec(c.url);
  return m ? Response.json({ displayName: { U1: "太郎", U2: "花子" }[m[1]!] }) : undefined;
};

async function pressed(primary = ["G1"], backup: string[] = [], over = {}) {
  ctx.http.handler = names;
  const device = await seedHome(ctx, primary, backup);
  const input = eventInput(over);
  await ctx.stub.createEvent(device.id, input);
  await at(0.1);
  return { device, view: async () => (await ctx.stub.getEvent(device.id, input.event_id))! };
}

describe("返答", () => {
  it("replied になり、誰がどうするかが端末に伝わる", async () => {
    const e = await pressed();
    expect((await say("向かいます #1", group("G1"))).status).toBe(200);
    const v = await e.view();
    expect(v.state).toBe("replied");
    expect(v.replies).toEqual([{ text: "太郎さんが向かいます", at: "2036-12-26T21:14:06+09:00" }]);
  });

  it("返答するたびに、同じグループへ対応状況を流す (通数に数えられない応答メッセージ)", async () => {
    await pressed();
    ctx.http.calls = [];
    await say("確認しました #1", group("G1", "U1"), "W1");
    await say("確認しました #1", group("G1", "U1"), "W1"); // LINE の再送では繰り返さない
    await say("向かいます #1", group("G1", "U2"), "W2");
    expect(answers()).toEqual([
      "太郎さんが確認しました\n(「お母さん」の通知 #1)\n「お母さん」にも表示します",
      "花子さんが向かいます\n(「お母さん」の通知 #1)\n「お母さん」にも表示します",
    ]);
    await at(1);
    expect(ctx.http.pushes).toHaveLength(0);
  });

  it("返答した後に、解決したら押してもらうボタンを出す", async () => {
    await pressed();
    ctx.http.calls = [];
    await say("向かいます #1", group("G1"));
    const [reply] = ctx.http.calls.filter((c) => c.url.endsWith("/message/reply"));
    expect(reply!.body.messages).toHaveLength(2);
    expect(reply!.body.messages[1].template).toEqual({ type: "buttons", text: "状況が確認できて解決したら「対応しました」を押してください (通知 #1 を終了します)",
      actions: [{ type: "message", label: "対応しました", text: "対応しました #1" }] });
  });

  it("「対応しました」で通知を終え、M5 と、ほかのトークにも伝える", async () => {
    const e = await pressed(["G1", "G2"]);
    await say("向かいます #1", group("G1", "U1"));
    await at(1);
    ctx.http.calls = [];
    await say("対応しました #1", group("G1", "U2"));
    expect(answers()).toEqual(["花子さんが対応しました\n(「お母さん」の通知 #1)\n通知を終了しました。「お母さん」も元の画面に戻ります"]);
    expect(ctx.http.calls.find((c) => c.url.endsWith("/message/reply"))!.body.messages).toHaveLength(1);
    const v = await e.view();
    expect([v.state, v.replies.length]).toEqual(["closed", 2]);
    await at(60);
    expect(ctx.http.pushes.map((p) => p.body.messages[0].text)).toEqual(["花子さんが対応しました\n(「お母さん」の通知 #1)"]);
    await say("向かいます #1", group("G1"));
    expect(answers().at(-1)).toBe("この通知は終了しています");
    expect((await e.view()).state).toBe("closed");
  });

  it("最初の返答が「対応しました」でも、再通知を止めて終える", async () => {
    const e = await pressed();
    await say("対応しました #1", group("G1"));
    ctx.http.calls = [];
    await at(120);
    expect((await e.view()).state).toBe("closed");
    expect(ctx.http.calls).toHaveLength(0);
  });

  it("返答後は再通知しない", async () => {
    await pressed(["G1"], ["G2"]);
    await say("向かいます #1", group("G1"));
    ctx.http.calls = [];
    await at(120);
    expect(ctx.http.calls).toHaveLength(0);
  });

  it("2 人が同時に返答したら、2 件とも残る", async () => {
    const e = await pressed();
    await Promise.all([say("確認しました #1", group("G1", "U1")), say("向かいます #1", group("G1", "U2"))]);
    expect((await e.view()).replies.map((r) => r.text).sort()).toEqual(["太郎さんが確認しました", "花子さんが向かいます"].sort());
  });

  it("同じ webhookEventId は 1 件だけ記録する", async () => {
    const e = await pressed();
    await Promise.all([say("向かいます #1", group("G1"), "W1"), say("向かいます #1", group("G1"), "W1")]);
    await say("向かいます #1", group("G1"), "W1");
    expect((await e.view()).replies).toHaveLength(1);
  });

  it("別の家の連絡先からの返答は受け付けない", async () => {
    const e = await pressed();
    await seedHome(ctx, ["G9"], [], "お義母さん");
    await say("向かいます #1", group("G9"));
    await say("向かいます #1", group("G404"));
    expect((await e.view()).state).toBe("notified");
  });

  it("名前を取得できなければ「ご家族が向かいます」", async () => {
    const e = await pressed();
    ctx.http.handler = () => new Response("", { status: 404 });
    await say("向かいます #1", group("G1"));
    expect((await e.view()).replies[0]!.text).toBe("ご家族が向かいます");
  });

  it("終了した通知への返答には、終了していると応答する", async () => {
    const e = await pressed(["G1"], [], { drill: true });
    await at(31);
    await say("向かいます #1", group("G1"));
    expect(answers()).toEqual(["この通知は終了しています"]);
    expect((await e.view()).state).toBe("closed");
  });

  it("通知を受け取った他の連絡先に、返答を知らせる", async () => {
    ctx.http.handler = names;
    const d = await seedDevice(ctx);
    await seedRoute(ctx, d.id, await seedContact(ctx, "U1", "太郎", "line_user"));
    await seedRoute(ctx, d.id, await seedContact(ctx, "U2", "花子", "line_user"));
    await seedRoute(ctx, d.id, await seedContact(ctx, "U3", "次郎", "line_user"), "backup");
    await ctx.stub.createEvent(d.id, eventInput());
    await at(0.1);
    ctx.http.calls = [];
    await say("向かいます #1", { type: "user", userId: "U1" });
    await at(1);
    expect(ctx.http.pushes.map((c) => [c.body.to, c.body.messages[0].text])).toEqual([["U2", "太郎さんが向かいます\n(「お母さん」の通知 #1)"]]);
  });

  it("LINE が不調で未送信の分は、返答があれば送らない", async () => {
    const e = await pressed();
    await sqlOf(ctx.stub, "UPDATE deliveries SET status='pending', next_attempt_at=?", T0 + 2 * MINUTE);
    await say("向かいます #1", group("G1"));
    ctx.http.calls = [];
    await at(10);
    expect(ctx.http.pushes).toHaveLength(0);
    expect((await e.view()).state).toBe("replied");
  });

  it("雑談、写真、友だち追加には何も応答しない", async () => {
    await pressed();
    ctx.http.calls = [];
    await say("今日は寒いね", group("G1"));
    await webhook([{ type: "message", webhookEventId: "a", source: group("G1"), message: { type: "image" } }, { type: "follow", webhookEventId: "b", source: { type: "user", userId: "U1" } }]);
    expect(ctx.http.calls).toHaveLength(0);
  });

  it("グループから外されたら、管理者へ知らせる", async () => {
    await seedHome(ctx, ["G1"]);
    await webhook([{ type: "leave", webhookEventId: "a", source: { type: "group", groupId: "G1" } }]);
    await at(1);
    expect(ctx.http.admin[0]!.body.text).toContain("「G1」に通知を送れなくなりました");
  });
});

describe("端末の状態を尋ねる", () => {
  const checked = (id: string, at: number) => sqlOf(ctx.stub, "UPDATE devices SET last_check_at=? WHERE id=?", at, id);
  const DAY = 24 * 60 * MINUTE;
  const NOTE = "\n点検は 1 時間ごとです。その後に切れた場合は、すぐには分かりません";

  it.each(["状態", "接続状態", "端末の状態は？", "接続状況を教えて", "状態を確認", " 状態? "])("「%s」に、最後の点検の結果を応答する (通数に数えられない)", async (text) => {
    const d = await seedHome(ctx, ["G1"]);
    await checked(d.id, T0 - 60 * MINUTE);
    await say(text, group("G1"));
    expect(answers()).toEqual([`「お母さん」: 正常 (最後の点検 12月26日(金) 20:14)${NOTE}`]);
    expect(ctx.http.pushes).toHaveLength(0);
  });

  it("点検が途切れた、まだない、停止中の端末を区別する", async () => {
    const old = await seedHome(ctx, ["G1"], [], "父");
    const none = await seedDevice(ctx, "母");
    const off = await seedDevice(ctx, "祖母");
    for (const d of [none, off]) await seedRoute(ctx, d.id, "con_G1", "backup");
    await checked(old.id, T0 - DAY);
    await sqlOf(ctx.stub, "UPDATE devices SET enabled=0 WHERE id=?", off.id);
    await say("状態", group("G1"));
    expect(answers()[0]!.split("\n").slice(0, 3).sort()).toEqual([
      "「父」: 点検が届いていません (最後の点検 12月25日(木) 21:14)",
      "「母」: まだ点検がありません",
      "「祖母」: 停止中です。ボタンを押しても通知されません",
    ].sort());
  });

  it("最後の点検から 3 時間までは正常とみなす", async () => {
    const d = await seedHome(ctx, ["G1"]);
    await checked(d.id, T0 - 60 * MINUTE);
    ctx.clock.now = T0 + 119 * MINUTE;
    await say("状態", group("G1"));
    ctx.clock.now = T0 + 120 * MINUTE;
    await say("状態", group("G1"));
    expect(answers().map((a) => /」: (\S+)/.exec(a)![1])).toEqual(["正常", "点検が届いていません"]);
  });

  it("別の家の端末は見せず、登録していない相手には応答しない", async () => {
    await seedHome(ctx, ["G1"]);
    await seedHome(ctx, ["G9"], [], "お義母さん");
    await say("状態", group("G9"));
    await say("状態", group("G404"));
    expect(answers()).toHaveLength(1);
    expect(answers()[0]).toContain("お義母さん");
    expect(answers()[0]).not.toContain("お母さん");
  });

  it("通知先になっていない連絡先には、端末がないと応答する", async () => {
    await seedContact(ctx, "G1");
    await say("状態", group("G1"));
    expect(answers()).toEqual(["このトークに通知する端末はありません"]);
  });

  it("状態という語を含むだけの雑談には応答しない", async () => {
    await seedHome(ctx, ["G1"]);
    for (const t of ["今日の体の状態はいいよ", "状態が悪いらしい", "道路状況"]) await say(t, group("G1"));
    expect(ctx.http.calls).toHaveLength(0);
  });
});

describe("使い方の案内", () => {
  const HELP = `使える言葉
・状態 … 端末の最後の点検の結果
・ヘルプ … この案内

通知への返答 (番号は通知の # の数字)
・確認しました #12
・電話します #12
・向かいます #12
・対応しました #12

使い方の説明書
https://example.com/manual.pdf`;
  const user = { type: "user", userId: "U1" };
  const seedUser = () => sqlOf(ctx.stub, "UPDATE contacts SET kind='line_user'");
  const mention = (text: string, isSelf: boolean) => webhook([{ type: "message", webhookEventId: crypto.randomUUID(), replyToken: "rt", source: group("G1"),
    message: { type: "text", text: `@見守り ${text}`, mention: { mentionees: [{ index: 0, length: 4, type: "user", isSelf }] } } }]);

  it("個人のトークでは、分からない文に必ず案内を返す", async () => {
    await seedHome(ctx, ["U1"]);
    await seedUser();
    await say("元気ですか", user);
    expect(answers()).toEqual([HELP]);
    expect(ctx.http.pushes).toHaveLength(0);
  });

  it.each(["ヘルプ", "使い方", "使い方は？", "コマンド", "help", "向かいます＃", "むかいます #1"])("グループでは「%s」に案内を返す", async (text) => {
    await seedHome(ctx, ["G1"]);
    await say(text, group("G1"));
    expect(answers()).toEqual([HELP]);
  });

  it("発信スマホの番号があれば、電話帳への登録を頼む。使わないスマホの番号は出さない", async () => {
    await seedHome(ctx, ["G1"]);
    const [a, b] = [await ctx.stub.createCaller("発信スマホ"), await ctx.stub.createCaller("前のスマホ")];
    expect(await ctx.stub.adminPatch("callers", a.id, { number: "０９０ 0000 0001" })).toBe("ok");
    await ctx.stub.adminPatch("callers", b.id, { number: "09000000002", enabled: false });
    await say("ヘルプ", group("G1"));
    await ctx.stub.adminPatch("callers", a.id, { number: null });
    await say("ヘルプ", group("G1"));
    await say("ヘルプ", group("G404"));
    expect(answers()).toEqual([`${HELP}\n\n緊急のとき、次の番号から電話がかかることがあります。「見守り 緊急」の名前で電話帳に登録してください\n090-0000-0001`, HELP]);
  });

  it("グループの雑談には返さない", async () => {
    await seedHome(ctx, ["G1"]);
    for (const t of ["今日は寒いね", "確認しました", "向かいます", "ヘルプの人が来る", "使い方が分からない", "登録しておいて", "1番 #桜"]) await say(t, group("G1"));
    await mention("元気？", false);
    expect(ctx.http.calls).toHaveLength(0);
  });

  it("メンションされたら、分かる文には答え、分からない文には案内を返す", async () => {
    await seedHome(ctx, ["G1"]);
    await mention("元気？", true);
    await mention("状態", true);
    expect(answers()[0]).toBe(HELP);
    expect(answers()[1]).toContain("まだ点検がありません");
  });

  it("新しい通知がある間は、番号を付け忘れた返答に案内を返す", async () => {
    const e = await pressed();
    await say("向かいます", group("G1"));
    expect(answers()).toEqual([`番号がないため、返答を受け付けていません\n\n${HELP}`]);
    expect((await e.view()).state).toBe("notified");
    ctx.clock.now += 25 * 60 * MINUTE;
    await say("向かいます", group("G1"));
    expect(answers()).toHaveLength(1);
  });

  it("全角の番号でも返答を受け付ける", async () => {
    const e = await pressed();
    await say("向かいます ＃１", group("G1"));
    expect((await e.view()).state).toBe("replied");
  });

  it("ない番号への返答は、受け付けていないと伝える", async () => {
    await pressed();
    await say("向かいます #9", group("G1"));
    expect(answers()).toEqual([`#9 の通知が見つからないため、返答を受け付けていません\n\n${HELP}`]);
  });

  it("登録の番号を書き間違えたら、書き方を返す", async () => {
    for (const t of ["登録", "登録 1234", "登録 123456789"]) await say(t, group("G404"));
    expect(answers()).toEqual(Array(3).fill("「登録 12345678」のように、管理画面に出た 8 桁の番号を付けて送ってください"));
  });

  it("登録していない相手には案内を返さない", async () => {
    await say("ヘルプ", group("G404"));
    await say("元気ですか", { type: "user", userId: "U9" });
    await say("向かいます #1", group("G404"));
    expect(ctx.http.calls).toHaveLength(0);
  });
});

describe("連絡先の登録", () => {
  it("登録番号でグループが連絡先になり、宛先は暗号化されている", async () => {
    const { code } = await ctx.stub.createEnrollCode("親族グループ");
    expect(code).toMatch(/^\d{8}$/);
    await say(`登録 ${code}`, group("G1"));
    const [c] = await sqlOf<Record<string, string>>(ctx.stub, "SELECT * FROM contacts");
    expect([c!.name, c!.kind]).toEqual(["親族グループ", "line_group"]);
    expect(JSON.stringify(c)).not.toContain('"G1"');
    expect(answers()).toEqual(["「親族グループ」を登録しました"]);
  });

  it("個人も登録できる", async () => {
    const { code } = await ctx.stub.createEnrollCode("太郎");
    await say(`登録${code}`, { type: "user", userId: "U1" });
    expect((await sqlOf<{ kind: string }>(ctx.stub, "SELECT kind FROM contacts"))[0]!.kind).toBe("line_user");
  });

  it("使用済み、期限切れ、でたらめな番号は登録できない", async () => {
    const used = await ctx.stub.createEnrollCode("A");
    await say(`登録 ${used.code}`, group("G1"));
    await say(`登録 ${used.code}`, group("G2"));
    const old = await ctx.stub.createEnrollCode("B");
    ctx.clock.now += 10 * MINUTE + 1;
    await say(`登録 ${old.code}`, group("G3"));
    expect(await sqlOf(ctx.stub, "SELECT id FROM contacts")).toHaveLength(1);
    expect(answers().slice(1)).toEqual(Array(2).fill("登録番号が違うか、期限が切れています"));
  });

  it("5 回続けて間違えた送信元は、10 分間受け付けない", async () => {
    const { code } = await ctx.stub.createEnrollCode("A");
    const wrong = code === "00000000" ? "11111111" : "00000000";
    for (let i = 0; i < 5; i++) await say(`登録 ${wrong}`, group("G1"));
    await say(`登録 ${code}`, group("G1"));
    expect(await sqlOf(ctx.stub, "SELECT id FROM contacts")).toHaveLength(0);
    ctx.clock.now += 10 * MINUTE + 1;
    const again = await ctx.stub.createEnrollCode("A");
    await say(`登録 ${again.code}`, group("G1"));
    expect(await sqlOf(ctx.stub, "SELECT id FROM contacts")).toHaveLength(1);
  });

  it("同じグループを登録し直すと、名前だけが変わる", async () => {
    await say(`登録 ${(await ctx.stub.createEnrollCode("旧")).code}`, group("G1"));
    await say(`登録 ${(await ctx.stub.createEnrollCode("新")).code}`, group("G1"));
    expect((await sqlOf<{ name: string }>(ctx.stub, "SELECT name FROM contacts")).map((c) => c.name)).toEqual(["新"]);
  });
});

describe("署名", () => {
  it("署名がない、または違うと 401 で、何も記録しない", async () => {
    const e = await pressed();
    const ev = [{ type: "message", webhookEventId: "a", source: group("G1"), message: { type: "text", text: "向かいます #1" } }];
    expect((await webhook(ev, "")).status).toBe(401);
    expect((await webhook(ev, await sign("other"))).status).toBe(401);
    expect((await e.view()).state).toBe("notified");
  });
  it("LINE の接続確認 (空の events) は 200", async () => expect((await webhook([])).status).toBe(200));
});
