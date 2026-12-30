import { expect, it } from "vitest";
// @ts-expect-error 管理画面の JavaScript をそのまま試す
import { bestCaller, enrolled, firstDevice, mergeRoutes, orderPhones, setupStatus } from "../public/admin/wizard.js";

const device = (over = {}) => ({ id: "d1", name: "居間", enabled: true, last_check_at: null, routes: [], phones: [], ...over });
const state = (over = {}) => ({ devices: [device()], contacts: [], phones: [], callers: [], ...over });
const contact = (id: string, name: string, over = {}) => ({ id, name, enabled: true, lost: false, ...over });
const phone = (id: string, over = {}) => ({ id, name: id, enabled: true, ...over });
const caller = (id: string, over = {}) => ({ id, name: id, enabled: true, last_seen_at: null, last4: null, ...over });
const done = (s: object) => setupStatus(s, "d1").map((x: { ok: boolean }) => x.ok);

it("仕上がりは、使えない連絡先や掛け先を数えず、足りないものを示す", () => {
  expect(done(state())).toEqual([false, false, true]); // 電話は任意なので、使わなければ足りないとしない
  const routes = [{ contact_id: "c1", tier: "primary" }];
  const full = state({ devices: [device({ last_check_at: "2026-12-30T10:00:00+09:00", routes, phones: ["p1"] })], contacts: [contact("c1", "家族")],
    phones: [phone("p1")], callers: [caller("k1", { last_seen_at: "2026-12-30T10:00:00+09:00", last4: "0001" })] });
  expect(done(full)).toEqual([true, true, true, true, true]);
  expect(done({ ...full, contacts: [contact("c1", "家族", { lost: true })] })[1]).toBe(false);
  expect(done({ ...full, phones: [phone("p1", { enabled: false })] })[2]).toBe(false);
  expect(done({ ...full, callers: [caller("k1")] }).slice(3)).toEqual([false, false]);
  expect(done(state({ callers: [caller("k1", { last_seen_at: "x" })] }))[2]).toBe(false); // 発信スマホだけあって、掛け先がない
});

it("設定の途中の端末から始め、使わない端末は選ばない", () => {
  const ready = device({ id: "d2", last_check_at: "x", routes: [{ contact_id: "c1", tier: "primary" }] });
  const s = (devices: object[]) => state({ devices, contacts: [contact("c1", "家族")] });
  expect(firstDevice(s([ready, device({ id: "off", enabled: false }), device({ id: "d3" })]))).toBe("d3");
  expect(firstDevice(s([ready]))).toBe("d2");
  expect(firstDevice(s([]))).toBe(null);
});

it("通知先を選び直しても、予備の連絡先は残る", () => {
  const current = [{ contact_id: "a", tier: "primary" }, { contact_id: "b", tier: "backup" }, { contact_id: "c", tier: "backup" }];
  expect(mergeRoutes(current, ["b", "n"])).toEqual([{ contact_id: "b", tier: "primary" }, { contact_id: "n", tier: "primary" }, { contact_id: "c", tier: "backup" }]);
});

it("LINE の登録は、新しい連絡先でも、前からあるグループの名前の変更でも見つける", () => {
  const before = [contact("c1", "確認用")];
  expect(enrolled(before, before, "家族")).toBe(null);
  expect(enrolled(before, [...before, contact("c2", "家族")], "家族")).toBe("c2");
  expect(enrolled(before, [contact("c1", "家族")], "家族")).toBe("c1");
  expect(enrolled([contact("c1", "家族")], [contact("c1", "家族")], "家族")).toBe(null);
});

it("電話の順番は、今の順を保ち、新しく選んだ人を後ろに足す", () => {
  expect(orderPhones(["b", "a"], ["a", "b", "c"])).toEqual(["b", "a", "c"]);
  expect(orderPhones(["b", "a"], ["a"])).toEqual(["a"]);
});

it("発信スマホは、最後につながったものを選ぶ", () => {
  expect(bestCaller([caller("new"), caller("old", { last_seen_at: "2026-12-30T09:00:00+09:00" }), caller("now", { last_seen_at: "2026-12-30T11:00:00+09:00" }), caller("off", { enabled: false, last_seen_at: "2026-12-30T12:00:00+09:00" })]).id).toBe("now");
  expect(bestCaller([caller("off", { enabled: false })])).toBe(null);
});
