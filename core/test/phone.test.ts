import { beforeEach, describe, expect, it } from "vitest";
import { normalizeNumber } from "../src/phone";
import numbers from "./fixtures/numbers.json";
import { call, eventInput, MINUTE, runUntil, seedDevice, seedHome, setupCore, sqlOf, testEnv, T0, type Ctx } from "./helpers";

const SECOND = 1000;
let ctx: Ctx;
beforeEach(async () => { ctx = await setupCore(); });

const status = { battery: 80, charging: true, in_service: true, app: "test" };
type Job = { id: string; number: string; ring_seconds: number; talk_seconds: number; test: boolean };
async function poll(auth: string, over: object = {}): Promise<Job | null> {
  const res = await call("/v1/caller/poll", { auth, body: { ...status, ...over } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { call: Job | null }).call;
}
async function report(auth: string, id: string, state: string): Promise<boolean> {
  const res = await call(`/v1/caller/calls/${id}`, { auth, body: { status: state } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { continue: boolean }).continue;
}
const advance = (ms: number) => runUntil(ctx, ctx.clock.now + ms);
const NUMBERS = ["09000000001", "09000000002", "09000000003"];

async function addCaller(name = "発信スマホ") {
  const { id, bearer } = await ctx.stub.createCaller(name);
  return { id, auth: `Bearer ${bearer}` };
}
async function addPhone(number: string, name = `掛け先${number.slice(-1)}`) {
  const r = await ctx.stub.createPhone(name, number);
  if (!("id" in r)) throw new Error(r.error);
  return r.id;
}
/** 端末、発信スマホ、掛け先を用意する */
async function setup(numbers = NUMBERS) {
  const device = await seedHome(ctx, ["G1"]);
  const caller = await addCaller();
  const phones: string[] = [];
  for (const n of numbers) phones.push(await addPhone(n));
  expect(await ctx.stub.setPhoneRoutes(device.id, phones)).toBe("ok");
  return { device, caller, phones };
}
/** 1 件かけて、出なかったことにする */
async function noAnswer(auth: string): Promise<string | null> {
  const job = await poll(auth);
  if (!job) return null;
  expect(await report(auth, job.id, "dialing")).toBe(true);
  await advance(30 * SECOND);
  await report(auth, job.id, "no_answer");
  return job.number;
}
const reply = (number: number) => ctx.stub.handleWebhook([{
  type: "message", webhookEventId: crypto.randomUUID(), replyToken: "r", source: { type: "group", groupId: "G1", userId: "U1" },
  message: { type: "text", text: `向かいます #${number}` },
}]);
const notices = async (like: string) => (await sqlOf<{ text: string }>(ctx.stub, "SELECT text FROM notices WHERE dedup_key LIKE ?", like)).map((n) => n.text);

describe("掛け先の番号", () => {
  // 発信スマホのアプリの試験でも同じ一覧を使う
  it.each(numbers.allowed as [string, string][])("%s は %s", (given, expected) => expect(normalizeNumber(given)).toBe(expected));
  it.each(numbers.refused)("%s は拒む", (given) => expect(normalizeNumber(given)).toBeNull());
  it("同じ番号は 2 回登録できず、番号は暗号化して保存する", async () => {
    await addPhone("090-0000-0001");
    expect(await ctx.stub.createPhone("別名", "09000000001")).toEqual({ error: "duplicate" });
    expect(await ctx.stub.createPhone("緊急", "110")).toEqual({ error: "bad_number" });
    expect(JSON.stringify(await sqlOf(ctx.stub, "SELECT * FROM phones"))).not.toContain("0000000");
  });
});

describe("発信の認証", () => {
  it("発信スマホの鍵だけが使え、ほかの API には使えない", async () => {
    const { device, caller } = await setup();
    const agent = `Bearer ${(await ctx.stub.createAgent("ホームラボ")).bearer}`;
    for (const auth of [device.auth, agent, "Bearer cal_x.y"]) expect((await call("/v1/caller/poll", { auth, body: status })).status).toBe(401);
    expect((await call("/v1/caller/poll", { body: status })).status).toBe(401);
    expect((await call("/v1/agent/open-events", { auth: caller.auth })).status).toBe(401);
    expect((await call("/v1/agent/backup", { auth: caller.auth })).status).toBe(401);
    expect((await call("/v1/events", { auth: caller.auth, body: eventInput() })).status).toBe(401);
  });
  it("形の違う状態は 400、他の発信スマホの発信は 404", async () => {
    const { device, caller } = await setup();
    expect((await call("/v1/caller/poll", { auth: caller.auth, body: { battery: "x" } })).status).toBe(400);
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    const job = (await poll(caller.auth))!;
    const other = await addCaller("もう 1 台");
    expect((await call(`/v1/caller/calls/${job.id}`, { auth: other.auth, body: { status: "dialing" } })).status).toBe(404);
    expect((await call(`/v1/caller/calls/${job.id}`, { auth: caller.auth, body: { status: "x" } })).status).toBe(400);
  });
});

describe("呼び出しの順番", () => {
  it("3 分たつまではかけず、たったら 1 人目へかける", async () => {
    const { device, caller } = await setup();
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE - SECOND);
    expect(await poll(caller.auth)).toBeNull();
    await advance(SECOND);
    expect(await poll(caller.auth)).toMatchObject({ number: NUMBERS[0], ring_seconds: 20, talk_seconds: 60, test: false });
  });

  it("出なければ次の人へ。一巡したら 2 分休み、3 巡で終えて管理者へ知らせる", async () => {
    const { device, caller } = await setup();
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    for (let round = 1; round <= 3; round++) {
      for (const n of NUMBERS) expect(await noAnswer(caller.auth)).toBe(n);
      expect(await poll(caller.auth)).toBeNull();
      await advance(2 * MINUTE - SECOND);
      expect(await poll(caller.auth)).toBeNull();
      expect(await notices("event:%:calls:%")).toHaveLength(round === 3 ? 1 : 0);
      await advance(SECOND);
    }
    await advance(10 * MINUTE);
    expect(await poll(caller.auth)).toBeNull();
  });

  it("3 巡の後にもう一度ボタンが押されたら、またかける", async () => {
    const { device, caller } = await setup([NUMBERS[0]!]);
    const { event_id } = (await ctx.stub.createEvent(device.id, eventInput()))!;
    await advance(3 * MINUTE);
    for (let i = 0; i < 3; i++) { expect(await noAnswer(caller.auth)).toBe(NUMBERS[0]); await advance(2 * MINUTE); }
    expect(await poll(caller.auth)).toBeNull();
    await ctx.stub.nudge(device.id, event_id);
    expect(await noAnswer(caller.auth)).toBe(NUMBERS[0]);
  });

  it("電話に出ても止めず、60 秒返答がなければ次の人へかける", async () => {
    const { device, caller } = await setup();
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    const job = (await poll(caller.auth))!;
    await report(caller.auth, job.id, "dialing");
    expect(await report(caller.auth, job.id, "answered")).toBe(true);
    await advance(5 * SECOND);
    await report(caller.auth, job.id, "ended"); // 留守番電話などで、すぐに切れた
    expect(await poll(caller.auth)).toBeNull();
    await advance(55 * SECOND);
    expect(await poll(caller.auth)).toMatchObject({ number: NUMBERS[1] });
  });

  it("LINE で返答があれば、かけている電話を止め、次の人にもかけない", async () => {
    const { device, caller } = await setup();
    const { number } = (await ctx.stub.createEvent(device.id, eventInput()))!;
    await advance(3 * MINUTE);
    const job = (await poll(caller.auth))!;
    expect(await report(caller.auth, job.id, "dialing")).toBe(true);
    await reply(number);
    expect(await report(caller.auth, job.id, "dialing")).toBe(false);
    await advance(10 * MINUTE);
    expect(await poll(caller.auth)).toBeNull();
  });

  it("受け取った直後に返答があれば、かける前に止める。対応済みでも止まる", async () => {
    const { device, caller } = await setup();
    const { event_id } = (await ctx.stub.createEvent(device.id, eventInput()))!;
    await advance(3 * MINUTE);
    const job = (await poll(caller.auth))!;
    await ctx.stub.closeEvent(event_id);
    expect(await report(caller.auth, job.id, "dialing")).toBe(false);
  });

  it("訓練では電話をかけない", async () => {
    const { device, caller } = await setup();
    await ctx.stub.createEvent(device.id, eventInput({ drill: true }));
    await advance(5 * MINUTE);
    expect(await poll(caller.auth)).toBeNull();
  });

  it("端末ごとの掛け先だけにかけ、2 つの通知が重なれば交互にかける", async () => {
    const { device, caller, phones } = await setup();
    const other = await seedDevice(ctx, "お義母さん");
    await ctx.stub.setPhoneRoutes(device.id, phones.slice(0, 2));
    await ctx.stub.setPhoneRoutes(other.id, phones.slice(2));
    await ctx.stub.createEvent(device.id, eventInput());
    await ctx.stub.createEvent(other.id, eventInput());
    await advance(3 * MINUTE);
    expect([await noAnswer(caller.auth), await noAnswer(caller.auth), await noAnswer(caller.auth)]).toEqual([NUMBERS[0], NUMBERS[2], NUMBERS[1]]);
  });

  it("2 つの通知の掛け先が同じ人でも、2 分以内に続けてかけない", async () => {
    const { device, caller, phones } = await setup([NUMBERS[0]!]);
    const other = await seedDevice(ctx, "お義母さん");
    await ctx.stub.setPhoneRoutes(other.id, phones);
    await ctx.stub.createEvent(device.id, eventInput());
    await ctx.stub.createEvent(other.id, eventInput());
    await advance(3 * MINUTE);
    expect(await noAnswer(caller.auth)).toBe(NUMBERS[0]);
    expect(await poll(caller.auth)).toBeNull();
    await advance(2 * MINUTE);
    expect(await poll(caller.auth)).toMatchObject({ number: NUMBERS[0] });
  });

  it("使わない掛け先は飛ばし、1 日より古い通知にはかけない", async () => {
    const { device, caller, phones } = await setup();
    await ctx.stub.adminPatch("phones", phones[0]!, { enabled: false });
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    expect(await noAnswer(caller.auth)).toBe(NUMBERS[1]);
    await advance(24 * 60 * MINUTE);
    expect(await poll(caller.auth)).toBeNull();
  });
});

describe("発信の途中の異常", () => {
  it("応答が届かずに取り直しても、同じ発信を返す", async () => {
    const { device, caller } = await setup();
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    const first = await poll(caller.auth);
    expect(await poll(caller.auth)).toEqual(first);
    expect(await sqlOf(ctx.stub, "SELECT id FROM calls")).toHaveLength(1);
  });

  it("発信中にアプリが再起動したら、次の人へ進む", async () => {
    const { device, caller } = await setup();
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    await report(caller.auth, (await poll(caller.auth))!.id, "dialing");
    expect(await poll(caller.auth)).toMatchObject({ number: NUMBERS[1] });
  });

  it("別の発信スマホは、発信中は待ち、3 分結果がなければ引き継ぐ", async () => {
    const { device, caller } = await setup();
    const spare = await addCaller("予備");
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    const job = (await poll(caller.auth))!;
    await report(caller.auth, job.id, "dialing");
    expect(await poll(spare.auth)).toBeNull();
    await advance(3 * MINUTE + SECOND);
    expect(await poll(spare.auth)).toMatchObject({ number: NUMBERS[1] });
    expect(await report(caller.auth, job.id, "answered")).toBe(false); // 遅れて届いた結果は使わない
  });

  it("2 回続けて失敗したら、管理者へ 1 回だけ知らせる", async () => {
    const { device, caller } = await setup();
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    for (let i = 0; i < 3; i++) {
      expect(await notices("caller-fail:%")).toHaveLength(i >= 2 ? 1 : 0);
      await report(caller.auth, (await poll(caller.auth))!.id, "failed");
    }
    expect(await notices("caller-fail:%")).toHaveLength(1);
  });

  it("番号を読み取れなければ、知らせて次の人へ進む", async () => {
    const { device, caller, phones } = await setup();
    await sqlOf(ctx.stub, "UPDATE phones SET number_enc='v1.AAAA.AAAA' WHERE id=?", phones[0]);
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    expect(await poll(caller.auth)).toMatchObject({ number: NUMBERS[1] });
    expect(await notices("phone-key:%")).toHaveLength(1);
  });

  it("電話の表が壊れていても、LINE の通知と再通知は届く", async () => {
    const { device } = await setup();
    await sqlOf(ctx.stub, "DROP TABLE calls");
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(4 * MINUTE);
    await ctx.stub.sweep();
    expect(ctx.http.pushesTo("G1")).toHaveLength(2);
  });
});

describe("発信スマホの監視", () => {
  it("15 分途絶えたら知らせ、つながったら復旧を知らせる", async () => {
    const { caller } = await setup();
    await poll(caller.auth);
    await advance(16 * MINUTE);
    await ctx.stub.sweep(); await ctx.stub.sweep();
    expect(await notices("caller-silent:%")).toHaveLength(1);
    await poll(caller.auth);
    expect(await notices("caller-back:%")).toHaveLength(1);
  });

  it("電池 30% 以下と、15 分続く圏外を知らせる", async () => {
    const { caller } = await setup();
    await poll(caller.auth, { battery: 31, in_service: false });
    await ctx.stub.sweep();
    expect([await notices("caller-battery:%"), await notices("caller-signal:%")]).toEqual([[], []]);
    for (let i = 0; i < 4; i++) { await advance(5 * MINUTE); await poll(caller.auth, { battery: 30, in_service: false }); }
    await ctx.stub.sweep(); await ctx.stub.sweep();
    expect(await notices("caller-battery:%")).toHaveLength(1);
    expect(await notices("caller-signal:%")).toHaveLength(1);
  });

  it("発信スマホがつながっているのに掛け先のない端末を、30 分後に 1 回だけ知らせる", async () => {
    const { caller, device, phones } = await setup();
    const check = async () => { await poll(caller.auth); await ctx.stub.sweep(); return notices("no-phones:%"); };
    await advance(31 * MINUTE);
    expect(await check()).toEqual([]); // 掛け先がある
    await ctx.stub.setPhoneRoutes(device.id, [phones[0]!]);
    await ctx.stub.adminPatch("phones", phones[0]!, { enabled: false }); // 使わない掛け先だけでは、かからない
    expect(await check()).toHaveLength(1);
    expect(await check()).toHaveLength(1);
    expect((await notices("no-phones:%"))[0]).toContain("電話の掛け先");
  });

  it("設定の途中、発信スマホがつながる前、使わない端末では、掛け先がないと知らせない", async () => {
    const { caller, device } = await setup([]);
    await poll(caller.auth); await ctx.stub.sweep();
    expect(await notices("no-phones:%")).toEqual([]); // 登録したばかり
    await ctx.stub.adminPatch("devices", device.id, { enabled: false });
    await advance(31 * MINUTE); await poll(caller.auth); await ctx.stub.sweep();
    expect(await notices("no-phones:%")).toEqual([]);
    await ctx.stub.adminPatch("devices", device.id, { enabled: true });
    await ctx.stub.adminPatch("callers", caller.id, { enabled: false });
    await ctx.stub.sweep();
    expect(await notices("no-phones:%")).toEqual([]);
  });

  it("折り返しの着信は 1 回だけ知らせる", async () => {
    const { caller } = await setup();
    const incoming_at = new Date(T0).toISOString();
    await poll(caller.auth, { incoming_at }); await poll(caller.auth, { incoming_at });
    expect(await notices("caller-incoming:%")).toHaveLength(1);
  });

  it("SIM の手続きの日を、14 日前・3 日前・当日に知らせる", async () => {
    const { caller } = await setup();
    await ctx.stub.adminPatch("callers", caller.id, { sim_due: "2037-01-10" }); // T0 は 2036-12-26
    const DAY = 24 * 60 * MINUTE;
    const counts: number[] = [];
    for (const at of [T0, T0 + DAY, T0 + 2 * DAY, T0 + 12 * DAY, T0 + 15 * DAY]) {
      ctx.clock.now = at;
      await ctx.stub.sweep();
      counts.push((await notices("sim-due:%")).length);
    }
    expect(counts).toEqual([0, 1, 1, 2, 3]);
  });
});

describe("試しの発信", () => {
  it("選んだ 1 人に 1 回だけかける。出なくても管理者へは知らせない", async () => {
    const { caller, phones } = await setup();
    expect(await ctx.stub.testCall(phones[1]!)).toBe("ok");
    expect(await ctx.stub.testCall("ph_x")).toBe("not_found");
    const job = (await poll(caller.auth))!;
    expect(job).toMatchObject({ number: NUMBERS[1], test: true });
    expect(await report(caller.auth, job.id, "dialing")).toBe(true);
    await report(caller.auth, job.id, "no_answer");
    expect(await poll(caller.auth)).toBeNull();
    expect(await notices("test-call:%")).toHaveLength(0);
  });

  it("緊急の通知を先にかける", async () => {
    const { device, caller, phones } = await setup();
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    await ctx.stub.testCall(phones[2]!);
    expect(await poll(caller.auth)).toMatchObject({ number: NUMBERS[0], test: false });
  });

  it("1 時間かけられなければ諦めて、管理者へ知らせる", async () => {
    const { caller, phones } = await setup();
    await ctx.stub.testCall(phones[0]!);
    await advance(61 * MINUTE);
    await ctx.stub.sweep();
    expect(await notices("test-call:%")).toHaveLength(1);
    expect(await poll(caller.auth)).toBeNull();
  });

  it("毎月 1 日の 11 時に、選んだ番号へ 1 回だけかける", async () => {
    const { caller, phones } = await setup();
    await ctx.stub.adminPatch("phones", phones[0]!, { monthly: true });
    await ctx.stub.sweep();
    expect(await poll(caller.auth)).toBeNull();
    ctx.clock.now = Date.parse("2037-01-01T10:59:00+09:00");
    await ctx.stub.sweep();
    expect(await poll(caller.auth)).toBeNull();
    ctx.clock.now = Date.parse("2037-01-01T11:00:00+09:00");
    await ctx.stub.sweep();
    expect(await noAnswer(caller.auth)).toBe(NUMBERS[0]);
    await advance(24 * 60 * MINUTE);
    await ctx.stub.sweep();
    expect(await poll(caller.auth)).toBeNull();
  });
});

describe("控えと履歴", () => {
  it("書き出して戻せる。途中の発信は終わらせる", async () => {
    const { device, caller, phones } = await setup();
    await ctx.stub.createEvent(device.id, eventInput());
    await advance(3 * MINUTE);
    await poll(caller.auth);
    const backup = await ctx.stub.exportBackup();
    expect(JSON.stringify(backup)).not.toContain(NUMBERS[0]);
    expect(await ctx.stub.importBackup(backup, { replace: true })).toEqual({ ok: true });
    expect(await poll(caller.auth)).toBeNull();
    expect((await ctx.stub.adminState()).devices[0]!.phones).toEqual(phones);
  });

  it("保存期間を過ぎた発信の履歴を消す", async () => {
    const { device, caller, phones } = await setup();
    const { number } = (await ctx.stub.createEvent(device.id, eventInput()))!;
    await ctx.stub.testCall(phones[0]!);
    await advance(3 * MINUTE);
    await noAnswer(caller.auth);
    await reply(number);
    expect(await noAnswer(caller.auth)).toBe(NUMBERS[0]); // 試しの発信
    await advance(MINUTE);
    ctx.clock.now += (Number(testEnv.RETENTION_DAYS) + 1) * 24 * 60 * MINUTE;
    await ctx.stub.sweep(); await ctx.stub.sweep();
    expect(await sqlOf(ctx.stub, "SELECT id FROM calls")).toHaveLength(0);
  });
});
