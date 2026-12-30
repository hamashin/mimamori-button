// 設定ページ。外の部品は読み込まない (この Wi-Fi はインターネットにつながっていない)
#pragma once

constexpr char PORTAL_PAGE[] = R"html(<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>見守りボタンの Wi-Fi 設定</title>
<style>
body{font:18px/1.6 sans-serif;max-width:30em;margin:0 auto;padding:16px;color:#111827;background:#fff}
h1{font-size:22px}label{display:block;margin:18px 0 4px;font-weight:bold}
select,input[type=text],input[type=password]{width:100%;box-sizing:border-box;font-size:18px;padding:10px;border:1px solid #6b7280;border-radius:6px;background:#fff;color:#111827}
.check{font-weight:normal;font-size:16px}button{width:100%;font-size:20px;padding:12px;margin-top:20px;border:0;border-radius:6px;background:#166534;color:#fff}
.note{font-size:15px;color:#374151}#error{color:#b91c1c;font-weight:bold}[hidden]{display:none}
</style></head><body>
<h1>見守りボタンの Wi-Fi 設定</h1>
<form id="form">
<label for="ssid">家の Wi-Fi</label>
<select id="ssid"></select>
<div id="other" hidden><label for="name">Wi-Fi の名前</label><input type="text" id="name" autocapitalize="off" autocorrect="off" autocomplete="off"></div>
<p class="note">見守りボタンが使えるのは 2.4GHz の Wi-Fi だけです。5GHz だけの Wi-Fi は一覧に出ません。</p>
<label for="password">パスワード</label>
<input type="password" id="password" autocapitalize="off" autocorrect="off" autocomplete="off">
<label class="check"><input type="checkbox" id="show"> パスワードを表示する</label>
<label class="check"><input type="checkbox" id="keep"> 前に登録した Wi-Fi も残す</label>
<p id="error" role="alert"></p>
<button>つなぐ</button>
</form>
<div id="done" hidden><p><strong>見守りボタンの画面を見てください。</strong></p>
<p>「つながりました」と出たら、設定は終わりです。このページは閉じてかまいません。</p>
<p>「つながりません」と出たら、パスワードを確かめて、入れ直してください。スマホの Wi-Fi が切れたときは、画面の QR コードをもう一度読み取ります。</p>
<button type="button" id="again">入れ直す</button></div>
<script>
const $ = (id) => document.getElementById(id);
const other = () => { $('other').hidden = $('ssid').value !== ''; };
fetch('/list').then((r) => r.json()).then((list) => {
  for (const w of list) $('ssid').add(new Option(w.ssid + (w.locked ? '' : '（パスワードなし）'), w.ssid));
}).catch(() => {}).finally(() => { $('ssid').add(new Option('一覧にない（名前を入れる）', '')); $('ssid').selectedIndex = 0; other(); });
$('ssid').onchange = other;
$('show').onchange = () => { $('password').type = $('show').checked ? 'text' : 'password'; };
$('again').onclick = () => { $('done').hidden = true; $('form').hidden = false; };
$('form').onsubmit = async (e) => {
  e.preventDefault();
  $('error').textContent = '';
  const body = new URLSearchParams({ ssid: $('ssid').value || $('name').value, password: $('password').value, keep: $('keep').checked ? '1' : '' });
  try {
    const r = await fetch('/wifi', { method: 'POST', body });
    if (!r.ok) { $('error').textContent = await r.text(); return; }
    $('form').hidden = true; $('done').hidden = false;
  } catch { $('error').textContent = '見守りボタンにつながりません。画面の QR コードをもう一度読み取ってください'; }
};
</script></body></html>)html";
