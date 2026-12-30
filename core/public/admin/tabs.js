// 管理画面のタブ。主な連絡先 (ふつうは家ごとの LINE グループ) で端末をまとめる。画面に触れないので、単体で試験できる

const AGENT_SILENT_MINUTES = 15;
export const minutesSince = (iso, now) => (Date.parse(now) - Date.parse(iso)) / 60_000;

/** 家ごとのタブ、どの家にも出ないものを集める「未設定」、全体の「共通」。登録したものは、必ずどこかに出る */
export function tabs(s) {
  const primary = (d, id) => d.routes.some((r) => r.tier === "primary" && r.contact_id === id);
  const homes = s.contacts.filter((c) => s.devices.some((d) => primary(d, c.id))).map((c) => {
    const devices = s.devices.filter((d) => primary(d, c.id));
    const used = new Set(devices.flatMap((d) => [...d.routes.map((r) => r.contact_id), ...d.phones]));
    return { id: c.id, name: c.name, devices, contacts: s.contacts.filter((x) => used.has(x.id)), phones: s.phones.filter((x) => used.has(x.id)) };
  });
  const rest = (kind) => s[kind].filter((x) => !homes.some((t) => t[kind].includes(x)));
  const unset = { id: "unset", name: "未設定", devices: rest("devices"), contacts: rest("contacts"), phones: rest("phones") };
  const needed = !homes.length || unset.devices.length || unset.contacts.length || unset.phones.length;
  return [...homes, ...(needed ? [unset] : []), { id: "common", name: "共通", devices: [], contacts: [], phones: [] }];
}

/** 確かめること。about は関係する端末・連絡先・掛け先で、なければ全体のこと */
export function problems(s) {
  const list = [];
  const add = (text, about = null) => list.push({ text, about });
  for (const d of s.devices.filter((x) => x.enabled)) {
    if (!d.routes.some((r) => r.tier === "primary")) add(`「${d.name}」の通知先が決まっていません`, d);
    if (d.last_check_at && minutesSince(d.last_check_at, s.now) > s.check_silent_minutes) add(`「${d.name}」の点検が届いていません`, d);
  }
  for (const a of s.agents.filter((x) => x.enabled && x.last_seen_at)) if (minutesSince(a.last_seen_at, s.now) > AGENT_SILENT_MINUTES) add(`「${a.name}」との接続が途絶えています`);
  for (const c of s.callers.filter((x) => x.enabled && x.last_seen_at)) if (minutesSince(c.last_seen_at, s.now) > AGENT_SILENT_MINUTES) add(`「${c.name}」との接続が途絶えています。電話がかかりません`);
  for (const p of s.phones.filter((x) => x.enabled && x.last4 === null)) add(`「${p.name}」の電話番号を読み取れません`, p);
  if (s.devices.some((d) => d.enabled && d.phones.length) && !s.callers.some((c) => c.enabled)) add("電話の順番を決めていますが、使える発信スマホがありません");
  if (s.callers.some((c) => c.enabled)) {
    const usable = new Set(s.phones.filter((p) => p.enabled).map((p) => p.id));
    if (!usable.size) add("発信スマホを登録していますが、電話の掛け先がありません。電話はかかりません。家のタブの「電話の掛け先」で追加してください");
    else for (const d of s.devices.filter((x) => x.enabled && !x.phones.some((id) => usable.has(id)))) add(`「${d.name}」に電話の掛け先が決まっていません。電話はかかりません。端末の「電話」で選んでください`, d);
  }
  for (const c of s.contacts.filter((x) => x.enabled && x.lost)) add(`「${c.name}」に LINE が届きません。ブロックを解除してもらうか、グループに招待し直してください`, c);
  for (const x of s.hooks.filter((x) => x.enabled && x.host === null)) add(`外部連携「${x.name}」の送り先を読み取れません。登録し直してください`);
  if (!s.webhook_ok) add("管理者への通知が届いていません");
  if (s.line.used !== null && s.line.used >= s.line.warn) add("LINE の送信数が残り少なくなっています");
  return list;
}

export const problemsIn = (tab, list) => list.filter(({ about }) =>
  about === null ? tab.id === "common" : [...tab.devices, ...tab.contacts, ...tab.phones].includes(about));
