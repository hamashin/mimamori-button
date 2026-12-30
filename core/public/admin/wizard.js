// 端末 1 台分の設定を、1 画面に 1 つずつ順番に行う。
// 途中の状態は保存しない。登録した内容から次に要ることが分かるので、いつ閉じても続けられる

const WAIT_MS = 5_000;

const usable = (list) => new Set(list.filter((x) => x.enabled && !x.lost).map((x) => x.id));
const deviceOf = (s, id) => s.devices.find((d) => d.id === id);

export const bestCaller = (callers) =>
  callers.filter((c) => c.enabled).sort((a, b) => (Date.parse(b.last_seen_at ?? 0) || 0) - (Date.parse(a.last_seen_at ?? 0) || 0))[0] ?? null;

/** 端末の設定の仕上がり。電話を使わないなら、発信スマホの項目は出さない */
export function setupStatus(s, id) {
  const d = deviceOf(s, id);
  const [contacts, phones, caller] = [usable(s.contacts), usable(s.phones), bestCaller(s.callers)];
  const called = d.phones.some((p) => phones.has(p));
  const list = [
    { label: "M5", ok: !!d.last_check_at, text: d.last_check_at ? "つながりました" : "まだつながっていません" },
    { label: "LINE の通知先", ok: d.routes.some((r) => r.tier === "primary" && contacts.has(r.contact_id)), text: "" },
    { label: "電話の掛け先", ok: called || (!caller && !d.phones.length), text: "" },
  ];
  list[1].text = list[1].ok ? "決まっています" : "届く相手がいません";
  list[2].text = called ? "決まっています" : list[2].ok ? "電話は使いません" : "決まっていません。電話はかかりません";
  if (!called) return list;
  return [...list,
    { label: "発信スマホ", ok: !!caller?.last_seen_at, text: caller?.last_seen_at ? "つながりました" : "まだつながっていません" },
    { label: "発信スマホの番号", ok: !!caller?.last4, text: caller?.last4 ? `末尾 ${caller.last4}` : "未登録です。なくても電話はかかりますが、家族の電話帳に登録してもらえません" }];
}

/** 設定の終わっていない端末。すべて終わっていれば最初の端末 */
export function firstDevice(s) {
  const list = s.devices.filter((d) => d.enabled);
  return (list.find((d) => setupStatus(s, d.id).some((x) => !x.ok)) ?? list[0])?.id ?? null;
}

export const mergeRoutes = (current, primary) => [
  ...primary.map((contact_id) => ({ contact_id, tier: "primary" })),
  ...current.filter((r) => r.tier === "backup" && !primary.includes(r.contact_id)).map(({ contact_id, tier }) => ({ contact_id, tier })),
];

/** 登録番号を使った連絡先。前からあるグループなら、名前だけが変わる */
export const enrolled = (before, after, name) => after.find((c) => c.name === name && before.find((b) => b.id === c.id)?.name !== name)?.id ?? null;

export const orderPhones = (current, selected) => [...current.filter((id) => selected.includes(id)), ...selected.filter((id) => !current.includes(id))];

/** 画面の部品は app.js のものを使う */
export function createWizard({ h, api, openDialog, field, check, button, showKey, showCallerKey, drillDialog, testCallDialog }) {
  const TOTAL = 4;
  const note = (text) => h("p", { className: "sub" }, text);
  const title = (n, text) => `${n}/${TOTAL}  ${text}`;
  const radio = (group, label, value, checked) => {
    const input = h("input", { type: "radio", name: group, value, checked });
    return { input, el: h("label", { className: "check" }, input, label) };
  };
  const picked = (rows) => rows.filter((r) => r.input.checked).map((r) => r.id);
  const links = (...buttons) => h("p", { className: "actions" }, ...buttons);
  const go = (text, make) => button(text, () => openDialog(make()));

  // ---- 1. M5 ----
  function device(s) {
    const first = firstDevice(s);
    const rows = s.devices.filter((d) => d.enabled).map((d) => ({ id: d.id, ...radio("device", d.name, d.id, d.id === first) }));
    const added = radio("device", "新しい M5 を追加する", "", !rows.length);
    const name = field("M5 の名前", "", "実家の居間");
    const box = h("div", {}, name.el, note("通知に「実家の居間」のボタンが押されました、のように出ます。置く場所や家の名前がおすすめです。"));
    const sync = () => { box.hidden = !added.input.checked; name.input.required = added.input.checked; };
    for (const r of [...rows, added]) r.input.onchange = sync;
    sync();
    return {
      title: title(1, "どの M5 を設定しますか"), ok: "次へ",
      body: [note("途中で閉じても、続きから始められます。"), ...(rows.length ? [...rows.map((r) => r.el), added.el] : []), box],
      onOk: async () => {
        const [id] = picked(rows);
        if (id) return (now) => contacts(now, id);
        const created = await api("/devices", "POST", { name: name.input.value });
        const shown = showKey("M5 の鍵", created.bearer);
        shown.body.push(note("M5 をパソコンに USB でつなぎ、./install.sh firmware を実行して、聞かれたらこの鍵を貼り付けます。設定が終わる前に進んでもかまいませんが、鍵は控えてください。"));
        return { ...shown, ok: "鍵を控えたので次へ", onOk: async () => (now) => contacts(now, created.id) };
      },
    };
  }

  // ---- 2. LINE ----
  function contacts(s, id, chosen = null) {
    const d = deviceOf(s, id);
    const current = new Set(d.routes.filter((r) => r.tier === "primary").map((r) => r.contact_id));
    if (chosen) current.add(chosen);
    const rows = s.contacts.filter((c) => c.enabled).map((c) => ({ id: c.id, ...check(c.lost ? `${c.name} (今は届きません)` : c.name, current.has(c.id)) }));
    if (!rows.length) return addContact(s, id);
    return {
      title: title(2, "LINE のどこに知らせますか"), ok: "次へ",
      body: [note(`「${d.name}」のボタンが押されたとき、すぐに知らせる相手を選びます。`), ...rows.map((r) => r.el),
        links(go("新しい LINE グループを追加", () => addContact(s, id)), go("戻る", () => device(s)))],
      onOk: async () => {
        const primary = picked(rows);
        if (!primary.length) throw new Error("知らせる相手を 1 つ以上選んでください。");
        await api(`/devices/${id}/routes`, "PUT", mergeRoutes(d.routes, primary));
        return (now) => phones(now, id);
      },
    };
  }

  function addContact(s, id) {
    const name = field("グループの名前", "", "親族グループ");
    return {
      title: title(2, "LINE グループを追加"), ok: "次へ",
      body: [h("p", {}, "LINE で、知らせたい人を集めたグループを作っておいてください。"), name.el, note("この画面で見分けるための名前です。"),
        links(go("戻る", () => (s.contacts.some((c) => c.enabled) ? contacts(s, id) : device(s))))],
      onOk: async () => {
        const wanted = name.input.value.trim();
        const { code } = await api("/enroll-codes", "POST", { name: wanted });
        return {
          title: title(2, "LINE グループから登録番号を送る"),
          body: [h("p", {}, "1. LINE グループに、見守りボタンの公式アカウントを招待します。"), h("p", {}, "2. そのグループに、次の文を送ります。"),
            h("code", { className: "big" }, `登録 ${code}`), h("p", { role: "status" }, "届くのを待っています。登録されると、自動で次へ進みます。"),
            links(go("選び直す", () => addContact(s, id)))],
          wait: { every: WAIT_MS, next: (now) => { const found = enrolled(s.contacts, now.contacts, wanted); return found && contacts(now, id, found); } },
        };
      },
    };
  }

  // ---- 3. 電話 ----
  function phones(s, id) {
    const d = deviceOf(s, id);
    const list = s.phones.filter((p) => p.enabled);
    const rows = orderPhones(d.phones, list.map((p) => p.id)).filter((p) => list.some((x) => x.id === p))
      .map((p) => ({ id: p, ...check(list.find((x) => x.id === p).name, d.phones.includes(p)) }));
    return {
      title: title(3, "返事がないとき、誰に電話しますか"), ok: "次へ",
      body: [note("LINE に返事がないと、選んだ人へ上から順に電話をかけます。SIM を入れた Android のスマホが 1 台要ります。使わないなら、誰も選ばずに進みます。"),
        ...rows.map((r) => r.el), links(go("掛け先を追加", () => addPhone(s, id)), go("戻る", () => contacts(s, id)))],
      onOk: async () => {
        const selected = picked(rows);
        await api(`/devices/${id}/phones`, "PUT", selected);
        return (now) => (selected.length ? caller(now, id) : finish(now, id));
      },
    };
  }

  function addPhone(s, id) {
    const [name, number] = [field("名前", "", "太郎"), field("電話を受ける人の番号", "", "090-0000-0000")];
    number.input.type = "tel";
    return {
      title: title(3, "掛け先を追加"), ok: "追加",
      body: [name.el, number.el, note("緊急のときに電話がかかることを、先に本人へ伝えてください。番号は暗号化して保存し、後からは末尾 4 桁だけを表示します。"), links(go("戻る", () => phones(s, id)))],
      onOk: async () => {
        const added = await api("/phones", "POST", { name: name.input.value, number: number.input.value });
        await api(`/devices/${id}/phones`, "PUT", [...deviceOf(s, id).phones, added.id]);
        return (now) => phones(now, id);
      },
    };
  }

  // ---- 4. 発信スマホ ----
  function caller(s, id) {
    const c = bestCaller(s.callers);
    if (!c?.last_seen_at) return addCaller(s, id, c);
    const number = h("input", { type: "tel", maxLength: 50, placeholder: c.last4 ? `登録済み (末尾 ${c.last4})。変えるときだけ入力` : "090-0000-0000" });
    return {
      title: title(4, "発信スマホの電話番号"), ok: "次へ",
      body: [h("p", {}, `「${c.name}」につながっています。`), h("label", {}, "このスマホの番号 (なければ空)", number),
        note("空でも電話はかかります。入れておくと、LINE で「ヘルプ」と送った人に、電話帳へ登録してもらう番号として表示します。"),
        links(go("別のスマホを追加", () => addCaller(s, id, null)), go("戻る", () => phones(s, id)))],
      onOk: async () => {
        if (number.value.trim()) await api(`/callers/${c.id}`, "PATCH", { number: number.value });
        return (now) => finish(now, id);
      },
    };
  }

  function addCaller(s, id, unused) {
    const name = field("名前", "発信スマホ");
    return {
      title: title(4, "発信スマホをつなぐ"), ok: "QR コードを出す",
      body: [h("p", {}, "SIM を入れた Android のスマホに、先にアプリを入れておいてください (パソコンで ./install.sh android)。"),
        unused && note(`登録済みの「${unused.name}」は、まだつながっていません。QR コードは 1 回しか出ないので、新しく作り直します。前のものは使わない設定にします。`), name.el,
        links(go("戻る", () => phones(s, id)), go("後でする", () => finish(s, id)))].filter(Boolean),
      onOk: async () => {
        const created = await api("/callers", "POST", { name: name.input.value });
        if (unused) await api(`/callers/${unused.id}`, "PATCH", { enabled: false });
        const shown = showCallerKey(created.bearer);
        return {
          title: title(4, "アプリで QR コードを読み取る"),
          body: [...shown.body, h("p", { role: "status" }, "つながるのを待っています。つながると、自動で次へ進みます。")],
          wait: { every: WAIT_MS, next: (now) => now.callers.find((c) => c.id === created.id)?.last_seen_at && caller(now, id) },
        };
      },
    };
  }

  // ---- 仕上げ ----
  function finish(s, id) {
    const d = deviceOf(s, id);
    const list = setupStatus(s, id);
    const phone = s.phones.find((p) => p.enabled && d.phones.includes(p.id));
    return {
      title: list.every((x) => x.ok) ? `「${d.name}」の設定が終わりました` : `「${d.name}」には、まだすることがあります`,
      body: [h("dl", {}, ...list.flatMap((x) => [h("dt", {}, x.label), h("dd", { className: x.ok ? "" : "bad" }, x.text)])),
        h("p", {}, "最後に、実際に届くことを確かめてください。"),
        links(list[1].ok && button("訓練の通知を送る", () => drillDialog(d), "quiet red"), phone && button("試しに電話をかける", () => testCallDialog(phone), "quiet red"),
          go("最初から見直す", () => device(s)))],
    };
  }

  return device;
}
