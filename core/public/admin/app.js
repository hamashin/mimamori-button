const REFRESH_MS = 15_000;
const $ = (id) => document.getElementById(id);

/** 要素を作る。文字は必ず文字として入れ、HTML としては解釈させない */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k in el ? (el[k] = v) : el.setAttribute(k, v);
  el.append(...children.filter((c) => c !== null && c !== false));
  return el;
}

const ERRORS = {
  invalid: "入力の内容を確かめてください。", no_primary: "主な連絡先が 1 つもなくなるため、変更できません。",
  not_empty: "すでにデータがあります。置き換える場合は、下の項目に印を付けてください。", not_found: "見つかりません。画面を読み直してください。",
  wrong_key: "書き出したときと暗号鍵が違うため、戻せません。元の ENCRYPTION_KEY を設定してから、もう一度お試しください。",
  bad_number: "この番号には電話をかけられません。0 から始まる固定電話か携帯電話の番号を入れてください。", duplicate: "この番号は登録済みです。",
  webhook_failed: "届けられませんでした。.env の ADMIN_WEBHOOK_URL を確かめてください。",
};
async function api(path, method = "GET", body) {
  const res = await fetch(`/admin/api${path}`, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(ERRORS[data.error] ?? "処理できませんでした。画面を読み直してください。");
  return data;
}

const when = (iso) => iso ? new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" }) : "まだありません";
const minutesSince = (iso, now) => (Date.parse(now) - Date.parse(iso)) / 60_000;
const button = (text, onclick, className = "quiet") => h("button", { type: "button", className, onclick }, text);
const STATES = { sending: "送信中", notified: "返答待ち", replied: "返答あり", closed: "終了" };
const KINDS = { first: "初回", renotify: "再通知", nudge: "再押下", share: "返答の知らせ" };
const RESULTS = { accepted: "送信済み", pending: "送信待ち", failed: "失敗", cancelled: "取り消し" };
const CALLS = { queued: "待機中", assigned: "かける直前", dialing: "呼び出し中", answered: "通話中", done: "出た", no_answer: "出なかった", failed: "失敗", cancelled: "中止" };
const isOpen = (e) => e.state === "sending" || e.state === "notified";

/** 入力の窓を開く。onOk が値を返したら、その内容を続けて表示する */
function openDialog({ title, body, ok, onOk, danger = false }) {
  $("dialog-title").textContent = title;
  $("dialog-body").replaceChildren(...body);
  $("dialog-error").textContent = "";
  $("dialog-ok").hidden = !ok;
  $("dialog-ok").textContent = ok ?? "";
  $("dialog-ok").className = danger ? "alarm" : "";
  $("dialog").querySelector("form").onsubmit = async (ev) => {
    ev.preventDefault();
    $("dialog-ok").disabled = true;
    try {
      const next = await onOk();
      await refresh();
      if (next) openDialog(next); else $("dialog").close();
    } catch (e) { $("dialog-error").textContent = e.message; } finally { $("dialog-ok").disabled = false; }
  };
  if (!$("dialog").open) $("dialog").showModal();
}
const field = (label, value = "", placeholder = "") => {
  const input = h("input", { value, placeholder, maxLength: 50, required: true });
  return { input, el: h("label", {}, label, input) };
};
const check = (label, checked) => {
  const input = h("input", { type: "checkbox", checked });
  return { input, el: h("label", { className: "check" }, input, label) };
};
const showKey = (title, bearer) => ({
  title, body: [h("p", {}, "この鍵は今だけ表示します。機器に設定してから閉じてください。"), h("code", {}, bearer)],
});

function editDialog(kind, item) {
  const name = field("名前", item.name);
  const call = kind === "devices" ? field("通知に出す呼び名", item.call_name) : null;
  const enabled = check("使う", item.enabled);
  const sound = kind === "devices" ? check("ボタンを押したときと、返答が来たときに音を鳴らす", item.press_sound) : null;
  const note = sound && h("p", { className: "sub" }, "強盗などのときに気づかれないように、最初は鳴らさない設定です。変えた内容は、次の毎日の点検か、M5 の電源を入れ直したときに反映されます。通信できないときの昼間の警報は、この設定に関わらず鳴ります。");
  openDialog({
    title: `「${item.name}」の変更`, body: [name.el, call?.el, sound?.el, note, enabled.el].filter(Boolean), ok: "保存",
    onOk: () => api(`/${kind}/${item.id}`, "PATCH", { name: name.input.value, ...(call && { call_name: call.input.value, press_sound: sound.input.checked }), enabled: enabled.input.checked }).then(() => null),
  });
}

function callerDialog(caller) {
  const [name, enabled] = [field("名前", caller.name), check("使う", caller.enabled)];
  const due = h("input", { type: "date", value: caller.sim_due ?? "" });
  openDialog({
    title: `「${caller.name}」の変更`, ok: "保存",
    body: [name.el, enabled.el, h("label", {}, "SIM の次の手続きの日 (なければ空)", due), h("p", { className: "sub" }, "使わないと止まる SIM のために、期限の前に管理者へ知らせます。")],
    onOk: () => api(`/callers/${caller.id}`, "PATCH", { name: name.input.value, enabled: enabled.input.checked, sim_due: due.value || null }).then(() => null),
  });
}

function phoneDialog(phone) {
  const [name, enabled, monthly] = [field("名前", phone.name), check("使う", phone.enabled), check("毎月 1 日の 11 時ごろ、試しに電話をかける", phone.monthly)];
  openDialog({
    title: `「${phone.name}」の変更`, ok: "保存", body: [name.el, enabled.el, monthly.el],
    onOk: () => api(`/phones/${phone.id}`, "PATCH", { name: name.input.value, enabled: enabled.input.checked, monthly: monthly.input.checked }).then(() => null),
  });
}

function testCallDialog(phone) {
  openDialog({
    title: "試しに電話をかける", ok: "電話をかける", danger: true,
    body: [h("p", {}, `発信スマホから「${phone.name}」へ、1 回だけ電話をかけます。相手が出ると通話料がかかります。`)],
    onOk: () => api(`/phones/${phone.id}/test`, "POST", {}).then(() => null),
  });
}

function phoneRoutesDialog(device, phones) {
  const usable = phones.filter((p) => p.enabled);
  const selects = usable.map((_, i) => h("select", {}, h("option", { value: "" }, "かけない"),
    ...usable.map((p) => h("option", { value: p.id, selected: device.phones.filter((id) => usable.some((u) => u.id === id))[i] === p.id }, p.name))));
  openDialog({
    title: `「${device.name}」で電話をかける順番`, ok: usable.length ? "保存" : null,
    body: usable.length ? [h("p", { className: "sub" }, "LINE で返答がないときに、上から順にかけます。"), ...selects.map((s, i) => h("label", { className: "route" }, `${i + 1} 番目`, s))]
      : [h("p", {}, "先に「電話」で掛け先を追加してください。")],
    onOk: async () => {
      const ids = selects.map((s) => s.value).filter(Boolean);
      if (new Set(ids).size !== ids.length) throw new Error("同じ人を 2 回選んでいます。");
      await api(`/devices/${device.id}/phones`, "PUT", ids);
      return null;
    },
  });
}

function routesDialog(device, contacts) {
  const rows = contacts.filter((c) => c.enabled).map((c) => {
    const current = device.routes.find((r) => r.contact_id === c.id)?.tier ?? "";
    const select = h("select", {}, ...[["", "送らない"], ["primary", "主な連絡先"], ["backup", "予備"]].map(([value, text]) => h("option", { value, selected: value === current }, text)));
    return { id: c.id, select, el: h("label", { className: "route" }, c.name, select) };
  });
  openDialog({
    title: `「${device.name}」の通知先`,
    body: rows.length ? [h("p", { className: "sub" }, "主な連絡先にはすぐに、予備には返答がないときに送ります。"), ...rows.map((r) => r.el)] : [h("p", {}, "先に連絡先を追加してください。")],
    ok: rows.length ? "保存" : null,
    onOk: () => api(`/devices/${device.id}/routes`, "PUT", rows.filter((r) => r.select.value).map((r) => ({ contact_id: r.id, tier: r.select.value }))).then(() => null),
  });
}

function drillDialog(device) {
  openDialog({
    title: "訓練の通知を送る", ok: "訓練を送る", danger: true,
    body: [h("p", {}, `「${device.name}」の主な連絡先に、「【訓練】」と付けた通知を送ります。LINE の通数を使います。`)],
    onOk: () => api(`/devices/${device.id}/drill`, "POST", {}).then(() => null),
  });
}

function closeDialog(event) {
  openDialog({
    title: "対応済みにする", ok: "対応済みにする",
    body: [h("p", {}, `${event.call_name}の通知 #${event.number} を終わらせ、再通知と読み上げを止めます。通知を受け取った人にも、対応済みになったことを知らせます。本人の無事を確かめてから押してください。`)],
    onOk: () => api(`/events/${event.event_id}/close`, "POST", {}).then(() => null),
  });
}

const ACTIONS = {
  "add-device"() {
    const [name, call] = [field("名前", "", "実家の居間"), field("通知に出す呼び名", "", "お母さん")];
    openDialog({
      title: "端末を追加", body: [name.el, call.el], ok: "追加",
      onOk: async () => showKey("端末の鍵", (await api("/devices", "POST", { name: name.input.value, call_name: call.input.value })).bearer),
    });
  },
  "add-agent"() {
    const name = field("名前", "ホームラボ");
    openDialog({ title: "ホームラボを追加", body: [name.el], ok: "追加", onOk: async () => showKey("ホームラボの鍵", (await api("/agents", "POST", { name: name.input.value })).bearer) });
  },
  "add-caller"() {
    const name = field("名前", "発信スマホ");
    openDialog({ title: "発信スマホを追加", body: [name.el], ok: "追加", onOk: async () => showKey("発信スマホの鍵", (await api("/callers", "POST", { name: name.input.value })).bearer) });
  },
  "add-phone"() {
    const [name, number] = [field("名前", "", "太郎"), field("電話番号", "", "090-0000-0000")];
    number.input.type = "tel";
    openDialog({
      title: "掛け先を追加", body: [name.el, number.el, h("p", { className: "sub" }, "緊急のときに電話がかかることを、本人に伝えてから登録してください。本人のスマホには、発信スマホの番号を「見守り 緊急」として連絡先に登録してもらい、自動応答を切ってもらいます。番号は暗号化して保存し、後からは末尾 4 桁だけを表示します。")], ok: "追加",
      onOk: () => api("/phones", "POST", { name: name.input.value, number: number.input.value }).then(() => null),
    });
  },
  "add-contact"() {
    const name = field("名前", "", "親族グループ");
    openDialog({
      title: "連絡先を追加", body: [name.el], ok: "登録番号を発行",
      onOk: async () => {
        const { code, expires_at } = await api("/enroll-codes", "POST", { name: name.input.value });
        return { title: "LINE で登録する", body: [
          h("p", {}, "公式アカウントを友だちに追加するか、LINE グループに招待してから、そのトークに次の文を送ってください。"),
          h("code", { className: "big" }, `登録 ${code}`), h("p", { className: "sub" }, `${when(expires_at)} まで、1 回だけ使えます。`)] };
      },
    });
  },
  "test-notice"() {
    openDialog({
      title: "管理者への通知を試す", ok: "試しに送る", body: [h("p", {}, "異常を知らせる先に、試しの知らせを 1 通送ります。")],
      onOk: async () => { await api("/test-notice", "POST", {}); return { title: "送りました", body: [h("p", {}, "届いていることを確かめてください。")] }; },
    });
  },
  restore() {
    const file = h("input", { type: "file", accept: "application/json", required: true });
    const replace = check("今の設定と履歴を消して置き換える", false);
    openDialog({
      title: "書き出した内容に戻す", ok: "戻す", body: [h("label", {}, "書き出したファイル", file), replace.el],
      onOk: async () => {
        let backup;
        try { backup = JSON.parse(await file.files[0].text()); } catch { throw new Error("書き出したファイルを選んでください。"); }
        await api("/restore", "POST", { backup, replace: replace.input.checked });
        return null;
      },
    });
  },
};
for (const b of document.querySelectorAll("[data-action]")) b.onclick = ACTIONS[b.dataset.action];
$("dialog-cancel").onclick = () => $("dialog").close();

function problems(s) {
  const list = [];
  for (const d of s.devices.filter((x) => x.enabled)) {
    if (!d.routes.some((r) => r.tier === "primary")) list.push(`「${d.name}」の通知先が決まっていません`);
    if (d.last_check_at && minutesSince(d.last_check_at, s.now) > 25 * 60) list.push(`「${d.name}」の点検が届いていません`);
  }
  for (const a of s.agents.filter((x) => x.enabled && x.last_seen_at)) if (minutesSince(a.last_seen_at, s.now) > 15) list.push(`「${a.name}」との接続が途絶えています`);
  for (const c of s.callers.filter((x) => x.enabled && x.last_seen_at)) if (minutesSince(c.last_seen_at, s.now) > 15) list.push(`「${c.name}」との接続が途絶えています。電話がかかりません`);
  for (const p of s.phones.filter((x) => x.enabled && x.last4 === null)) list.push(`「${p.name}」の電話番号を読み取れません`);
  if (s.devices.some((d) => d.enabled && d.phones.length) && !s.callers.some((c) => c.enabled)) list.push("電話の順番を決めていますが、使える発信スマホがありません");
  for (const c of s.contacts.filter((x) => x.enabled && x.lost)) list.push(`「${c.name}」に LINE が届きません。ブロックを解除してもらうか、グループに招待し直してください`);
  if (!s.webhook_ok) list.push("管理者への通知が届いていません");
  if (s.line.used !== null && s.line.used >= s.line.warn) list.push("LINE の送信数が残り少なくなっています");
  return list;
}
const empty = (text) => h("li", { className: "sub" }, text);

function render(s) {
  const waiting = s.events.filter((e) => isOpen(e) && !e.drill);
  const bad = problems(s);
  $("summary").textContent = waiting.length ? `返答待ちの通知が ${waiting.length} 件あります` : bad.length ? `確かめることが ${bad.length} 件あります` : "異常はありません";
  $("summary").className = waiting.length || bad.length ? "bad" : "";

  $("open").hidden = !waiting.length;
  $("open").replaceChildren(...waiting.map((e) => h("article", {}, h("h2", {}, `${e.call_name}がボタンを押しました`),
    h("p", {}, `${when(e.pressed_at)}  #${e.number}  ${STATES[e.state]}`), h("p", { className: "actions" }, button("対応済みにする", () => closeDialog(e), "alarm")))));

  $("now").replaceChildren(
    h("dt", {}, "確かめること"), h("dd", {}, ...(bad.length ? bad.map((b) => h("div", { className: "bad" }, b)) : ["ありません"])),
    h("dt", {}, "LINE の送信数"), h("dd", {}, s.line.used === null ? "まだ調べていません" : `今月 ${s.line.used} 通`),
    h("dt", {}, "表示した時刻"), h("dd", {}, when(s.now)));

  const names = new Map(s.contacts.map((c) => [c.id, c.name]));
  const phoneNames = new Map(s.phones.map((p) => [p.id, p.name]));
  const tier = (d, t) => d.routes.filter((r) => r.tier === t).map((r) => names.get(r.contact_id)).join("、") || "なし";
  $("devices").replaceChildren(...(s.devices.length ? s.devices.map((d) => h("li", { className: d.enabled ? "" : "off" },
    h("div", {}, h("p", {}, h("strong", {}, d.name), ` (${d.call_name})`),
      h("p", { className: "sub" }, `主な連絡先: ${tier(d, "primary")} / 予備: ${tier(d, "backup")}`),
      d.phones.length > 0 && h("p", { className: "sub" }, `電話の順番: ${d.phones.map((id) => phoneNames.get(id)).join(" → ")}`),
      h("p", { className: "sub" }, `最後の点検: ${when(d.last_check_at)}${d.last_check ? `、電波 ${d.last_check.rssi} dBm、版 ${d.last_check.firmware}` : ""}`),
      h("p", { className: "sub" }, `押したときの音: ${d.press_sound ? "鳴らす" : "鳴らさない"}`)),
    h("div", { className: "actions" }, button("通知先", () => routesDialog(d, s.contacts)), button("電話", () => phoneRoutesDialog(d, s.phones)), d.enabled && button("訓練", () => drillDialog(d), "quiet red"), button("変更", () => editDialog("devices", d)))))
    : [empty("端末はまだありません。先に連絡先を追加してから、端末を追加してください。")]));

  $("contacts").replaceChildren(...(s.contacts.length ? s.contacts.map((c) => h("li", { className: c.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, c.name), h("p", { className: "sub" }, c.kind === "line_group" ? "LINE グループ" : "LINE 個人")),
    h("div", { className: "actions" }, button("変更", () => editDialog("contacts", c))))) : [empty("連絡先はまだありません。")]));

  $("phones").replaceChildren(...(s.phones.length ? s.phones.map((p) => h("li", { className: p.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, p.name), h("p", { className: "sub" }, `${p.last4 === null ? "番号を読み取れません" : `末尾 ${p.last4}`}${p.monthly ? "、毎月 1 日に試す" : ""}`)),
    h("div", { className: "actions" }, p.enabled && button("試す", () => testCallDialog(p), "quiet red"), button("変更", () => phoneDialog(p))))) : [empty("掛け先はまだありません。")]));

  $("callers").replaceChildren(...(s.callers.length ? s.callers.map((c) => h("li", { className: c.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, c.name), h("p", { className: "sub" }, `最後の接続: ${when(c.last_seen_at)}${c.status ? `、電池 ${c.status.battery}%${c.status.charging ? " (充電中)" : ""}、${c.status.in_service ? "電波あり" : "圏外"}` : ""}`),
      c.sim_due && h("p", { className: "sub" }, `SIM の次の手続き: ${c.sim_due}`)),
    h("div", { className: "actions" }, button("変更", () => callerDialog(c))))) : [empty("発信スマホはまだありません。")]));

  $("phone-tests").replaceChildren(...(s.phone_tests.length ? s.phone_tests.map((t) => h("li", {},
    h("div", {}, `${when(t.created_at)}  ${t.phone}${t.kind === "monthly" ? " (毎月の確認)" : ""}`), h("div", {}, CALLS[t.status]))) : [empty("試しの発信はまだありません。")]));

  $("agents").replaceChildren(...(s.agents.length ? s.agents.map((a) => h("li", { className: a.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, a.name), h("p", { className: "sub" }, `最後の接続: ${when(a.last_seen_at)}`)),
    h("div", { className: "actions" }, button("変更", () => editDialog("agents", a))))) : [empty("つながっているホームラボはありません。なくても LINE の通知は動きます。")]));

  $("history").replaceChildren(...(s.events.length ? s.events.map((e) => h("li", {},
    h("div", {}, h("p", {}, e.drill && h("span", { className: "drill" }, "訓練 "), h("strong", {}, `#${e.number} ${e.call_name}`), `  ${when(e.pressed_at)}`),
      ...e.replies.map((r) => h("p", {}, `${when(r.at)}  ${r.text}`)),
      h("p", { className: "sub" }, e.deliveries.map((d) => `${d.contact}: ${KINDS[d.kind]} ${RESULTS[d.status]}${d.error ? ` (${d.error})` : ""}`).join("、") || "送信なし"),
      e.calls.length > 0 && h("p", { className: "sub" }, `電話: ${e.calls.map((c) => `${c.phone} ${CALLS[c.status]}`).join("、")}`)),
    h("div", {}, STATES[e.state]))) : [empty("通知はまだありません。")]));
}

async function refresh() {
  try { render(await api("/state")); } catch {
    $("summary").textContent = "最新の状態を読み込めません。ログインの期限が切れていれば、画面を読み直してください。";
    $("summary").className = "bad";
  }
}
// 見ていない間は読み込まない。無料枠を使わないため
setInterval(() => { if (!document.hidden) void refresh(); }, REFRESH_MS);
document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
await refresh();
