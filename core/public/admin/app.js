import { qrImage } from "./qr.js";
import { problems, problemsIn, tabs } from "./tabs.js";
import { createWizard } from "./wizard.js";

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
  bad_url: "URL を確かめてください。https:// で始まり、このシステム自身ではない URL を入れてください。",
  private_url: "このアドレスには Cloudflare から届きません。家の中の機器は、Cloudflare Tunnel などで公開した名前を入れてください。",
  bad_header: "ヘッダーを確かめてください。1 行に 1 つ、「名前: 値」の形で 10 個まで、半角で書きます。",
  bad_body: "本文を確かめてください。JSON として正しいこと、使える項目だけを {{ }} で囲んでいること、4,000 文字以内であることが必要です。",
  too_many: "登録できる数の上限です。使っていない連携先を消すか、.env の HOOK_MAX を増やしてください。",
  in_use: "使っている間は消せません。先に「使う」を外して保存してください。", too_many_drills: "この端末の訓練は、今日の上限に達しました。明日、もう一度お試しください。",
  hook_failed: "届けられませんでした。",
  webhook_failed: "届けられませんでした。.env の ADMIN_WEBHOOK_URL を確かめてください。",
};
async function api(path, method = "GET", body) {
  const res = await fetch(`/admin/api${path}`, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((ERRORS[data.error] ?? "処理できませんでした。画面を読み直してください。") + (data.detail ? ` (${data.detail})` : ""));
  return data;
}

const when = (iso) => iso ? new Date(iso).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", weekday: "short", hour: "numeric", minute: "2-digit" }) : "まだありません";
const button = (text, onclick, className = "quiet") => h("button", { type: "button", className, onclick }, text);
const STATES = { sending: "送信中", notified: "返答待ち", replied: "返答あり", closed: "終了" };
const KINDS = { first: "初回", renotify: "再通知", nudge: "再押下", share: "返答の知らせ", followup: "対応の確認" };
const RESULTS = { accepted: "送信済み", pending: "送信待ち", failed: "失敗", cancelled: "取り消し" };
const CALLS = { queued: "待機中", assigned: "かける直前", dialing: "呼び出し中", answered: "通話中", done: "出た", no_answer: "出なかった", failed: "失敗", cancelled: "中止" };
const HOOK_EVENTS = { pressed: "ボタンが押された", replied: "返答があった", closed: "対応済みになった" };
const HOOK_RESULTS = { sent: "送信済み", pending: "送信待ち", failed: "失敗", cancelled: "取り消し" };
const isOpen = (e) => e.state === "sending" || e.state === "notified";

/**
 * 入力の窓を開く。onOk が値を返したら、その内容を続けて表示する。関数なら、最新の状態を渡して作らせる。
 * wait があれば、next が次の内容を返すまで、一定の間隔で状態を調べる
 */
function openDialog({ title, body, ok, onOk, danger = false, wait }) {
  const step = crypto.randomUUID();
  $("dialog").dataset.step = step;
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
      const s = await refresh();
      if (typeof next === "function" && !s) throw new Error("保存しましたが、最新の状態を読み込めません。画面を読み直してください。");
      if (next) openDialog(typeof next === "function" ? next(s) : next); else $("dialog").close();
    } catch (e) { $("dialog-error").textContent = e.message; } finally { $("dialog-ok").disabled = false; }
  };
  if (!$("dialog").open) $("dialog").showModal();
  const poll = async () => {
    const shown = () => $("dialog").open && $("dialog").dataset.step === step;
    if (!shown()) return;
    const s = document.hidden ? null : await refresh();
    if (!shown()) return;
    const next = s && wait.next(s);
    if (next) openDialog(next); else setTimeout(poll, wait.every);
  };
  if (wait) setTimeout(poll, wait.every);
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
/** 発信スマホはカメラで読み取れるので、鍵とこのシステムの場所を QR コードでも見せる。形はアプリの Setup.parse と同じ */
const showCallerKey = (bearer) => {
  const shown = showKey("発信スマホの鍵", bearer);
  shown.body.push(h("p", {}, "アプリの「QR コードで設定」で読み取ると、入力なしで設定できます。"),
    qrImage(JSON.stringify({ host: location.host, bearer }), "発信スマホの設定の QR コード"),
    h("p", { className: "sub" }, "QR コードには鍵が入っています。撮影したり、人に見せたりしないでください。"));
  return shown;
};

const DELETE_NOTES = {
  devices: "この端末の通知の履歴も、すべて消えます。端末の鍵は使えなくなります。",
  contacts: "この連絡先には通知が届かなくなります。過去の返答に残る名前は、保存期間が過ぎると消えます。",
  phones: "電話番号を消し、順番からも外します。", callers: "発信スマホの鍵は使えなくなります。", agents: "ホームラボの鍵は使えなくなります。",
};
/** 誤って消さないための入力欄。決まった文字を入れたときだけ run を行う */
const DELETE_WORD = "DELETE";
function confirmDelete(run) {
  const input = h("input", { autocomplete: "off", autocapitalize: "characters", spellcheck: false });
  return {
    el: h("label", {}, `消すときは、${DELETE_WORD} と入力してください`, input),
    onOk: async () => {
      if (input.value.normalize("NFKC").trim() !== DELETE_WORD) throw new Error(`${DELETE_WORD} と入力すると消せます。まだ消していません。`);
      await run();
      return null;
    },
  };
}
/** 誤って消さないように、使わない設定にしたものだけを消せる */
function deleteButton(kind, item) {
  if (item.enabled) return h("p", { className: "sub" }, "消すときは、先に「使う」を外して保存し、もう一度「変更」を開いてください。");
  return h("p", { className: "actions" }, button("消す", () => {
    const confirm = confirmDelete(() => api(`/${kind}/${item.id}`, "DELETE"));
    openDialog({
      title: `「${item.name}」を消す`, ok: "消す", danger: true, onOk: confirm.onOk,
      body: [h("p", {}, `${DELETE_NOTES[kind]}元に戻せません。`), h("p", { className: "sub" }, "ホームラボに書き出したバックアップには、その保存期間が過ぎるまで残ります。"), confirm.el],
    });
  }, "quiet red"));
}

function editDialog(kind, item) {
  const name = field(kind === "devices" ? "M5 の名前 (通知に出ます)" : "名前", item.name);
  const enabled = check("使う", item.enabled);
  const sound = kind === "devices" ? check("ボタンを押したときと、返答が来たときに音を鳴らす", item.press_sound) : null;
  const note = sound && h("p", { className: "sub" }, "強盗などのときに気づかれないように、最初は鳴らさない設定です。変えた内容は、次の点検 (1 時間ごと) か、M5 の電源を入れ直したときに反映されます。通信できないときの昼間の警報は、この設定に関わらず鳴ります。");
  const stop = kind === "devices" && h("p", { className: "sub" }, "「使う」を外すと、返答待ちの通知、再通知、電話も終わります。");
  openDialog({
    title: `「${item.name}」の変更`, body: [name.el, sound?.el, note, enabled.el, stop, deleteButton(kind, item)].filter(Boolean), ok: "保存",
    onOk: () => api(`/${kind}/${item.id}`, "PATCH", { name: name.input.value, ...(sound && { press_sound: sound.input.checked }), enabled: enabled.input.checked }).then(() => null),
  });
}

function callerDialog(caller) {
  const [name, enabled] = [field("名前", caller.name), check("使う", caller.enabled)];
  const due = h("input", { type: "date", value: caller.sim_due ?? "" });
  const number = h("input", { type: "tel", maxLength: 50, placeholder: caller.last4 ? `登録済み (末尾 ${caller.last4})。変えるときだけ入力` : "090-0000-0000" });
  const clear = caller.last4 ? check("登録した番号を消す", false) : null;
  openDialog({
    title: `「${caller.name}」の変更`, ok: "保存",
    body: [name.el, enabled.el, h("label", {}, "このスマホの電話番号 (なければ空)", number), clear?.el,
      h("p", { className: "sub" }, "家族が LINE で「ヘルプ」と送ったときに、電話帳に登録してもらう番号として表示します。通知先のグループの全員に見えます。"),
      h("label", {}, "SIM の次の手続きの日 (なければ空)", due), h("p", { className: "sub" }, "使わないと止まる SIM のために、期限の前に管理者へ知らせます。"), deleteButton("callers", caller)].filter(Boolean),
    onOk: () => api(`/callers/${caller.id}`, "PATCH", { name: name.input.value, enabled: enabled.input.checked, sim_due: due.value || null,
      ...(clear?.input.checked ? { number: null } : number.value.trim() && { number: number.value }) }).then(() => null),
  });
}

function phoneDialog(phone) {
  const [name, enabled, monthly] = [field("名前", phone.name), check("使う", phone.enabled), check("毎月 1 日の 11 時ごろ、試しに電話をかける", phone.monthly)];
  openDialog({
    title: `「${phone.name}」の変更`, ok: "保存", body: [name.el, enabled.el, monthly.el, deleteButton("phones", phone)].filter(Boolean),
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
      : [h("p", {}, "先に「電話の掛け先」で掛け先を追加してください。")],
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

function hookRoutesDialog(device, hooks) {
  const rows = hooks.filter((x) => x.enabled || device.hooks.includes(x.id)).map((x) => ({ id: x.id, ...check(x.name, device.hooks.includes(x.id)) }));
  openDialog({
    title: `「${device.name}」の外部連携`, ok: rows.length ? "保存" : null,
    body: rows.length ? [h("p", { className: "sub" }, "この端末の通知で呼ぶ連携先を選びます。"), ...rows.map((r) => r.el)] : [h("p", {}, "先に「共通」のタブの「外部連携」で連携先を追加してください。")],
    onOk: () => api(`/devices/${device.id}/hooks`, "PUT", rows.filter((r) => r.input.checked).map((r) => r.id)).then(() => null),
  });
}

const eventChecks = (selected) => {
  const rows = Object.entries(HOOK_EVENTS).map(([type, text]) => ({ type, ...check(text, selected.includes(type)) }));
  return { el: h("fieldset", {}, h("legend", {}, "呼ぶとき"), ...rows.map((r) => r.el)), value: () => rows.filter((r) => r.input.checked).map((r) => r.type) };
};
const needEvents = (list) => { if (!list.length) throw new Error("呼ぶときを 1 つ以上選んでください。"); return list; };

/** 送り先の入力欄。値には鍵が入りうるので、登録済みの内容は表示しない */
function targetFields() {
  const url = field("URL", "", "https://hook.example.com/mimamori");
  Object.assign(url.input, { type: "url", maxLength: 2000 });
  const method = h("select", {}, ...["POST", "PUT", "GET"].map((m) => h("option", { value: m }, m)));
  const headers = h("textarea", { rows: 3, placeholder: "Authorization: Bearer ...", spellcheck: false });
  const body = h("textarea", { rows: 4, maxLength: 4000, spellcheck: false });
  const bodyBox = h("label", { hidden: true }, "本文 ({{text}} や {{device}} などを埋め込めます)", body);
  const presets = { "": "", slack: '{"text": "{{text}}"}', discord: '{"content": "{{text}}"}', custom: null };
  const preset = h("select", {}, h("option", { value: "" }, "標準の JSON"), h("option", { value: "slack" }, "Slack 向け"), h("option", { value: "discord" }, "Discord 向け"), h("option", { value: "custom" }, "自分で書く"));
  const presetBox = h("label", {}, "送る内容", preset);
  const sync = () => { presetBox.hidden = method.value === "GET"; bodyBox.hidden = presetBox.hidden || preset.value === ""; };
  preset.onchange = () => { if (presets[preset.value] !== null) body.value = presets[preset.value]; sync(); };
  method.onchange = sync;
  return {
    els: [url.el, h("label", {}, "呼び方", method), presetBox, bodyBox, h("label", {}, "ヘッダー (任意。1 行に 1 つ)", headers)],
    value: () => ({
      url: url.input.value, method: method.value, body: bodyBox.hidden ? null : body.value,
      headers: headers.value.split("\n").filter((l) => l.trim()).map((l) => { const i = l.indexOf(":"); if (i < 1) throw new Error(ERRORS.bad_header); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; }),
    }),
  };
}

function hookDialog(hook) {
  const [name, enabled, events] = [field("名前", hook.name), check("使う", hook.enabled), eventChecks(hook.events)];
  openDialog({
    title: `「${hook.name}」の変更`, ok: "保存",
    body: [name.el, events.el, enabled.el, h("p", { className: "actions" }, button("送り先を入れ直す", () => hookTargetDialog(hook)), button("この連携先を消す", () => hookDeleteDialog(hook), "quiet red"))],
    onOk: () => api(`/hooks/${hook.id}`, "PATCH", { name: name.input.value, enabled: enabled.input.checked, events: needEvents(events.value()) }).then(() => null),
  });
}
function hookTargetDialog(hook) {
  const target = targetFields();
  openDialog({
    title: `「${hook.name}」の送り先`, ok: "入れ替える", body: [h("p", { className: "sub" }, "今の URL、ヘッダー、本文を、入力した内容にすべて置き換えます。鍵を守るため、今の内容は表示しません。署名の鍵は変わりません。"), ...target.els],
    onOk: () => api(`/hooks/${hook.id}/target`, "PUT", target.value()).then(() => null),
  });
}
function hookDeleteDialog(hook) {
  const confirm = confirmDelete(() => api(`/hooks/${hook.id}`, "DELETE"));
  openDialog({
    title: "連携先を消す", ok: "消す", danger: true, body: [h("p", {}, `「${hook.name}」を消します。元に戻すには、登録し直す必要があります。`), confirm.el],
    onOk: confirm.onOk,
  });
}
function hookTestDialog(hook) {
  openDialog({
    title: "外部連携を試す", ok: "試しに送る", danger: true,
    body: [h("p", {}, `「${hook.name}」を 1 回だけ呼びます。照明やサイレンなどにつないでいる場合は、実際に動くことがあります。`)],
    onOk: async () => { await api(`/hooks/${hook.id}/test`, "POST", {}); return { title: "送りました", body: [h("p", {}, "連携先に届いていることを確かめてください。")] }; },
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
    body: [h("p", {}, `「${event.device}」の通知 #${event.number} を終わらせ、再通知と電話を止めます。通知を受け取った人にも、対応済みになったことを知らせます。本人の無事を確かめてから押してください。`)],
    onOk: () => api(`/events/${event.event_id}/close`, "POST", {}).then(() => null),
  });
}

const wizard = createWizard({ h, api, openDialog, field, check, button, showKey, showCallerKey, drillDialog, testCallDialog });

const ACTIONS = {
  async wizard() { const s = await refresh(); if (s) openDialog(wizard(s)); },
  "add-device"() {
    const name = field("M5 の名前", "", "実家の居間");
    openDialog({
      title: "端末を追加", body: [name.el, h("p", { className: "sub" }, "通知に「実家の居間」のボタンが押されました、のように出ます。誰が押したかは分からないので、置く場所や家の名前がおすすめです。後から変えられます。")], ok: "追加",
      onOk: async () => showKey("端末の鍵", (await api("/devices", "POST", { name: name.input.value })).bearer),
    });
  },
  "add-agent"() {
    const name = field("名前", "ホームラボ");
    openDialog({ title: "ホームラボを追加", body: [name.el], ok: "追加", onOk: async () => showKey("ホームラボの鍵", (await api("/agents", "POST", { name: name.input.value })).bearer) });
  },
  "add-caller"() {
    const name = field("名前", "発信スマホ");
    openDialog({ title: "発信スマホを追加", body: [name.el], ok: "追加", onOk: async () => showCallerKey((await api("/callers", "POST", { name: name.input.value })).bearer) });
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
  "add-hook"() {
    const [name, events, target] = [field("名前", "", "居間の照明"), eventChecks(["pressed"]), targetFields()];
    openDialog({
      title: "連携先を追加", ok: "追加", body: [name.el, events.el, ...target.els],
      onOk: async () => {
        const { secret } = await api("/hooks", "POST", { name: name.input.value, events: needEvents(events.value()), ...target.value() });
        return { title: "追加しました", body: [
          h("p", {}, "「端末」の「連携」で、この連携先を使う端末を選んでください。選ぶまでは呼びません。"),
          h("p", {}, "次の鍵は、知らせが本物だと受け手が確かめるときに使います。今だけ表示します。Slack などでは不要です。"), h("code", {}, secret)] };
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

const empty = (text) => h("li", { className: "sub" }, text);

/** 選んだタブは URL の # に残し、読み直しても同じ家を開く */
function renderTabs(s, list, current, bad) {
  const select = (id) => { history.replaceState(null, "", `#${id}`); render(s); };
  const focused = $("tabs").contains(document.activeElement);
  $("tabs").replaceChildren(...list.map((t, i) => {
    const count = problemsIn(t, bad).length;
    return h("button", {
      type: "button", id: `tab-${t.id}`, role: "tab", "aria-selected": String(t === current), "aria-controls": "panel", tabIndex: t === current ? 0 : -1,
      onclick: () => select(t.id),
      onkeydown: (ev) => {
        const step = { ArrowRight: 1, ArrowLeft: -1 }[ev.key];
        if (step) { ev.preventDefault(); select(list[(i + step + list.length) % list.length].id); }
      },
    }, t.name, count > 0 && h("span", { className: "count" }, `確認 ${count}`));
  }));
  if (focused) $(`tab-${current.id}`).focus();
  $("panel").setAttribute("aria-labelledby", `tab-${current.id}`);
  for (const el of document.querySelectorAll("[data-tab]")) el.hidden = (el.dataset.tab === "common") !== (current.id === "common");
}

function render(s) {
  const waiting = s.events.filter((e) => isOpen(e) && !e.drill);
  const bad = problems(s);
  $("summary").textContent = waiting.length ? `返答待ちの通知が ${waiting.length} 件あります` : bad.length ? `確かめることが ${bad.length} 件あります` : "異常はありません";
  $("summary").className = waiting.length || bad.length ? "bad" : "";

  $("open").hidden = !waiting.length;
  $("open").replaceChildren(...waiting.map((e) => h("article", {}, h("h2", {}, `「${e.device}」のボタンが押されました`),
    h("p", {}, `${when(e.pressed_at)}  #${e.number}  ${STATES[e.state]}`), h("p", { className: "actions" }, button("対応済みにする", () => closeDialog(e), "alarm")))));

  const list = tabs(s);
  const tab = list.find((t) => `#${t.id}` === location.hash) ?? list[0];
  renderTabs(s, list, tab, bad);
  const here = problemsIn(tab, bad);
  $("now").replaceChildren(
    h("dt", {}, "確かめること"), h("dd", {}, ...(here.length ? here.map((b) => h("div", { className: "bad" }, b.text)) : ["ありません"])),
    ...(tab.id === "common" ? [h("dt", {}, "LINE の送信数"), h("dd", {}, s.line.used === null ? "まだ調べていません" : `今月 ${s.line.used} 通`)] : []),
    h("dt", {}, "表示した時刻"), h("dd", {}, when(s.now)));

  const names = new Map(s.contacts.map((c) => [c.id, c.name]));
  const phoneNames = new Map(s.phones.map((p) => [p.id, p.name]));
  const hookNames = new Map(s.hooks.map((x) => [x.id, x.name]));
  const tier = (d, t) => d.routes.filter((r) => r.tier === t).map((r) => names.get(r.contact_id)).join("、") || "なし";
  $("devices").replaceChildren(...(tab.devices.length ? tab.devices.map((d) => h("li", { className: d.enabled ? "" : "off" },
    h("div", {}, h("p", {}, h("strong", {}, d.name)),
      h("p", { className: "sub" }, `主な連絡先: ${tier(d, "primary")} / 予備: ${tier(d, "backup")}`),
      d.phones.length > 0 && h("p", { className: "sub" }, `電話の順番: ${d.phones.map((id) => phoneNames.get(id)).join(" → ")}`),
      d.hooks.length > 0 && h("p", { className: "sub" }, `外部連携: ${d.hooks.map((id) => hookNames.get(id)).join("、")}`),
      h("p", { className: "sub" }, `最後の点検: ${when(d.last_check_at)}${d.last_check ? `、電波 ${d.last_check.rssi} dBm${d.last_check.battery === null ? "" : `、電池 ${d.last_check.battery}%`}、版 ${d.last_check.firmware}` : ""}`),
      h("p", { className: "sub" }, `押したときの音: ${d.press_sound ? "鳴らす" : "鳴らさない"}`)),
    h("div", { className: "actions" }, button("通知先", () => routesDialog(d, s.contacts)), button("電話", () => phoneRoutesDialog(d, s.phones)), button("連携", () => hookRoutesDialog(d, s.hooks)), d.enabled && button("訓練", () => drillDialog(d), "quiet red"), button("変更", () => editDialog("devices", d)))))
    : [empty(s.devices.length ? "通知先が決まっていない端末はありません。" : "端末はまだありません。「順番に設定する」から始めてください。")]));

  $("contacts").replaceChildren(...(tab.contacts.length ? tab.contacts.map((c) => h("li", { className: c.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, c.name), h("p", { className: "sub" }, c.kind === "line_group" ? "LINE グループ" : "LINE 個人")),
    h("div", { className: "actions" }, button("変更", () => editDialog("contacts", c))))) : [empty(s.contacts.length ? "使っていない連絡先はありません。" : "連絡先はまだありません。")]));

  $("phones").replaceChildren(...(tab.phones.length ? tab.phones.map((p) => h("li", { className: p.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, p.name), h("p", { className: "sub" }, `${p.last4 === null ? "番号を読み取れません" : `末尾 ${p.last4}`}${p.monthly ? "、毎月 1 日に試す" : ""}`)),
    h("div", { className: "actions" }, p.enabled && button("試す", () => testCallDialog(p), "quiet red"), button("変更", () => phoneDialog(p))))) : [empty(tab.id === "unset" && s.phones.length ? "使っていない掛け先はありません。" : "掛け先はまだありません。")]));

  $("callers").replaceChildren(...(s.callers.length ? s.callers.map((c) => h("li", { className: c.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, c.name), h("p", { className: "sub" }, `最後の接続: ${when(c.last_seen_at)}${c.status ? `、電池 ${c.status.battery}%${c.status.charging ? " (充電中)" : ""}、${c.status.in_service ? "電波あり" : "圏外"}` : ""}`),
      h("p", { className: "sub" }, c.last4 ? `電話番号: 末尾 ${c.last4} (「ヘルプ」に表示)` : "電話番号が未登録です。「変更」で入れると「ヘルプ」に表示します"),
      c.sim_due && h("p", { className: "sub" }, `SIM の次の手続き: ${c.sim_due}`)),
    h("div", { className: "actions" }, button("変更", () => callerDialog(c))))) : [empty("発信スマホはまだありません。")]));

  $("phone-tests").replaceChildren(...(s.phone_tests.length ? s.phone_tests.map((t) => h("li", {},
    h("div", {}, `${when(t.created_at)}  ${t.phone}${t.kind === "monthly" ? " (毎月の確認)" : ""}`), h("div", {}, CALLS[t.status]))) : [empty("試しの発信はまだありません。")]));

  const used = new Set(s.devices.flatMap((d) => d.hooks));
  $("hooks").replaceChildren(...(s.hooks.length ? s.hooks.map((x) => h("li", { className: x.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, x.name), h("p", { className: "sub" }, x.host === null ? "送り先を読み取れません" : `${x.method} ${x.host}、${x.events.map((t) => HOOK_EVENTS[t]).join("・")}とき`),
      !used.has(x.id) && h("p", { className: "sub" }, "まだどの端末でも使っていません")),
    h("div", { className: "actions" }, x.enabled && button("試す", () => hookTestDialog(x), "quiet red"), button("変更", () => hookDialog(x))))) : [empty("連携先はまだありません。")]));

  $("agents").replaceChildren(...(s.agents.length ? s.agents.map((a) => h("li", { className: a.enabled ? "" : "off" },
    h("div", {}, h("strong", {}, a.name), h("p", { className: "sub" }, `最後の接続: ${when(a.last_seen_at)}`)),
    h("div", { className: "actions" }, button("変更", () => editDialog("agents", a))))) : [empty("つながっているホームラボはありません。なくても LINE の通知は動きます。")]));

  const events = s.events.filter((e) => tab.devices.some((d) => d.id === e.device_id));
  $("history").replaceChildren(...(events.length ? events.map((e) => h("li", {},
    h("div", {}, h("p", {}, e.drill && h("span", { className: "drill" }, "訓練 "), h("strong", {}, `#${e.number} ${e.device}`), `  ${when(e.pressed_at)}`),
      ...e.replies.map((r) => h("p", {}, `${when(r.at)}  ${r.text}`)),
      h("p", { className: "sub" }, e.deliveries.map((d) => `${d.contact}: ${KINDS[d.kind]} ${RESULTS[d.status]}${d.error ? ` (${d.error})` : ""}`).join("、") || "送信なし"),
      e.calls.length > 0 && h("p", { className: "sub" }, `電話: ${e.calls.map((c) => `${c.phone} ${CALLS[c.status]}`).join("、")}`),
      e.hooks.length > 0 && h("p", { className: "sub" }, `外部連携: ${e.hooks.map((x) => `${x.hook} ${HOOK_EVENTS[x.type]} ${HOOK_RESULTS[x.status]}${x.error ? ` (${x.error})` : ""}`).join("、")}`)),
    h("div", {}, STATES[e.state]))) : [empty("通知はまだありません。")]));
}

async function refresh() {
  try { const s = await api("/state"); render(s); return s; } catch {
    $("summary").textContent = "最新の状態を読み込めません。ログインの期限が切れていれば、画面を読み直してください。";
    $("summary").className = "bad";
    return null;
  }
}
// 見ていない間は読み込まない。無料枠を使わないため
setInterval(() => { if (!document.hidden) void refresh(); }, REFRESH_MS);
document.addEventListener("visibilitychange", () => { if (!document.hidden) void refresh(); });
await refresh();
