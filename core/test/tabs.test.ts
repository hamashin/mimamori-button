import { expect, it } from "vitest";
// @ts-expect-error 管理画面の JavaScript をそのまま試す
import { problems, problemsIn, tabs } from "../public/admin/tabs.js";

const NOW = "2026-12-30T12:00:00+09:00", OLD = "2026-12-30T05:00:00+09:00";
const to = (...ids: string[]) => ids.map((contact_id) => ({ contact_id, tier: "primary" }));
const device = (id: string, over = {}) => ({ id, name: id, enabled: true, last_check_at: null, routes: [], phones: [], hooks: [], ...over });
const contact = (id: string, over = {}) => ({ id, name: id, kind: "line_group", enabled: true, lost: false, ...over });
const phone = (id: string, over = {}) => ({ id, name: id, enabled: true, last4: "0001", ...over });
const state = (over = {}) => ({ now: NOW, check_silent_minutes: 180, webhook_ok: true, line: { used: 1, warn: 150 }, devices: [], contacts: [], phones: [], callers: [], hooks: [], agents: [], ...over });
type Tab = { id: string; devices: { id: string }[]; contacts: { id: string }[]; phones: { id: string }[] };
const ids = (list: { id: string }[]) => list.map((x) => x.id);
const shape = (s: object) => (tabs(s) as Tab[]).map((t) => [t.id, ids(t.devices), ids(t.contacts), ids(t.phones)]);

it("主な連絡先ごとに分け、同じグループの端末は 1 つにまとめる", () => {
  const s = state({ contacts: [contact("g1"), contact("g2"), contact("me")], phones: [phone("p1"), phone("p2")],
    devices: [device("居間", { routes: to("g1"), phones: ["p1"] }), device("寝室", { routes: [...to("g1"), { contact_id: "me", tier: "backup" }] }), device("別の家", { routes: to("g2"), phones: ["p2", "p1"] })] });
  expect(shape(s)).toEqual([["g1", ["居間", "寝室"], ["g1", "me"], ["p1"]], ["g2", ["別の家"], ["g2"], ["p1", "p2"]], ["common", [], [], []]]);
});

it("主な連絡先が 2 つある端末は、両方に出す", () => {
  const s = state({ contacts: [contact("g1"), contact("g2")], devices: [device("d", { routes: to("g1", "g2") })] });
  expect(shape(s).map((t) => [t[0], t[1]])).toEqual([["g1", ["d"]], ["g2", ["d"]], ["common", []]]);
});

it("どの家にも出ないものは「未設定」に出し、見えなくならない", () => {
  const s = state({ contacts: [contact("g1"), contact("new"), contact("予備だけ")], phones: [phone("p1"), phone("p2")],
    devices: [device("d1", { routes: to("g1"), phones: ["p1"] }), device("d2", { routes: [{ contact_id: "予備だけ", tier: "backup" }, { contact_id: "消えた", tier: "primary" }], phones: ["p2"] })] });
  expect(shape(s)[1]).toEqual(["unset", ["d2"], ["new", "予備だけ"], ["p2"]]);
  expect(shape(state()).map((t) => t[0])).toEqual(["unset", "common"]); // 始めたばかりでも、追加するボタンのある画面を出す
});

it("確かめることは関係する家にだけ出し、どこにも出ないものを作らない", () => {
  const s = state({ webhook_ok: false, callers: [{ id: "k", name: "発信", enabled: true, last_seen_at: OLD }], agents: [{ id: "a", name: "連携", enabled: true, last_seen_at: OLD }],
    contacts: [contact("g1", { lost: true }), contact("g2")], phones: [phone("p1"), phone("p2", { last4: null })], hooks: [{ id: "h", name: "照明", enabled: true, host: null }],
    devices: [device("d1", { routes: to("g1"), last_check_at: OLD, phones: ["p1"] }), device("d2", { routes: to("g2"), phones: ["p2"] }), device("d3"), device("使わない", { enabled: false })] });
  const all = problems(s), list = tabs(s) as Tab[];
  const count = (id: string) => problemsIn(list.find((t) => t.id === id), all).length;
  expect([count("g1"), count("g2"), count("unset"), count("common")]).toEqual([2, 1, 2, 4]); // 点検と LINE / 番号 / 通知先と電話 / 発信、連携、送り先、管理者
  expect(all.every((p: object) => list.some((t) => problemsIn(t, all).includes(p)))).toBe(true);
});
