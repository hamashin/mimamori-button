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
  openDialog({
    title: `「${item.name}」の変更`, body: [name.el, call?.el, enabled.el].filter(Boolean), ok: "保存",
    onOk: () => api(`/${kind}/${item.id}`, "PATCH", { name: name.input.value, ...(call && { call_name: call.input.value }), enabled: enabled.input.checked }).then(() => null),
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
  const tier = (d, t) => d.routes.filter((r) => r.tier === t).map((r) => names.get(r.contact_id)).join("、") || "なし";
  $("devices").replaceChildren(...(s.devices.length ? s.devices.map((d) => h("li", { className: d.enabled ? "" : "off" },
    h("div", {}, h("p", {}, h("strong", {}, d.name), ` (${d.call_name})`),
      h("p", { className: "sub" }, `主な連絡先: ${tier(d, "primary")} / 予備: ${tier(d, "backup")}`),
      h("p", { className: "sub" }, `最後の点検: ${when(d.last_check_at)}${d.last_check ? `、電波 ${d.last_check.rssi} dBm、版 ${d.last_check.firmware}` : ""}`)),
    h("div", { className: "actions" }, button("通知先", () => routesDialog(d, s.contacts)), d.enabled && button("訓練", () => drillDialog(d), "quiet red"), button("変更", () => editDialog("devices", d)))))
    : [empty("端末はまだありません。先に連絡先を追加してから、端末を追加してください。")]));

  $("contacts").replaceChildren(...(s.contacts.length ? s.contacts.map((c) => h("li", { className: c.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, c.name), h("p", { className: "sub" }, c.kind === "line_group" ? "LINE グループ" : "LINE 個人")),
    h("div", { className: "actions" }, button("変更", () => editDialog("contacts", c))))) : [empty("連絡先はまだありません。")]));

  $("agents").replaceChildren(...(s.agents.length ? s.agents.map((a) => h("li", { className: a.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, a.name), h("p", { className: "sub" }, `最後の接続: ${when(a.last_seen_at)}`)),
    h("div", { className: "actions" }, button("変更", () => editDialog("agents", a))))) : [empty("つながっているホームラボはありません。なくても LINE の通知は動きます。")]));

  $("history").replaceChildren(...(s.events.length ? s.events.map((e) => h("li", {},
    h("div", {}, h("p", {}, e.drill && h("span", { className: "drill" }, "訓練 "), h("strong", {}, `#${e.number} ${e.call_name}`), `  ${when(e.pressed_at)}`),
      ...e.replies.map((r) => h("p", {}, `${when(r.at)}  ${r.text}`)),
      h("p", { className: "sub" }, e.deliveries.map((d) => `${d.contact}: ${KINDS[d.kind]} ${RESULTS[d.status]}${d.error ? ` (${d.error})` : ""}`).join("、") || "送信なし")),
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
