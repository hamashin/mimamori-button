#include <cstdio>
#include <vector>
#include "battery.h"
#include "checker.h"
#include "flow.h"
#include "motion.h"
#include "side_hold.h"
#include "wifi_list.h"
using namespace mimamori;

static int failures = 0;
#define CHECK(x) do { if (!(x)) { std::printf("  失敗 %s:%d %s\n", __FILE__, __LINE__, #x); ++failures; } } while (0)

struct Memory : Store {
  std::optional<Event> saved;
  void save(const Event& e) override { saved = e; }
  void clear() override { saved.reset(); }
};

/** 時計とコアの代役。100 ミリ秒ごとに動かす */
struct Sim {
  Memory store;
  int ids = 0;
  Flow flow{store, [this] { return "id-" + std::to_string(++ids); }};
  int64_t now = 0, epoch = 0;
  bool big = false, side = false;
  int createStatus = 202, nudgeStatus = 202, pollStatus = 200;
  std::string state = "notified", text;
  std::vector<Request> creates;
  int polls = 0, nudges = 0;
  std::vector<Sound> sounds;
  std::vector<Notice> notices;

  void run(int64_t ms) {
    for (const int64_t end = now + ms; now < end;) {
      now += 100;
      flow.tick({now, big, side, epoch ? epoch + now : 0});
      if (auto r = flow.next(now)) {
        Reply reply;
        if (r->kind == Request::Kind::Create) { creates.push_back(*r); reply.status = createStatus; reply.state = "sending"; }
        else if (r->kind == Request::Kind::Poll) { ++polls; reply = {pollStatus, state, text}; }
        else { ++nudges; reply.status = nudgeStatus; }
        flow.result(*r, reply, now);
      }
      if (auto s = flow.takeSound(); s != Sound::None) sounds.push_back(s);
      if (auto n = flow.takeNotice(); n != Notice::None) notices.push_back(n);
    }
  }
  void tap(int64_t ms = 200) { big = true; run(ms); big = false; run(200); }
  void enterDrill() { side = true; run(3500); side = false; run(200); }
};

static void test(const char* name, void (*body)()) { const int before = failures; body(); std::printf("%s %s\n", failures == before ? "ok  " : "FAIL", name); }

int main() {
  test("1 回押すと、10 秒後に 1 件だけ送る", [] {
    Sim s; s.epoch = 1'800'000'000'000; s.tap();
    CHECK(s.flow.screen() == Screen::Countdown); CHECK(s.store.saved);
    s.run(9000); CHECK(s.creates.empty());
    s.run(2500); CHECK(s.creates.size() == 1); CHECK(s.flow.screen() == Screen::Sent);
    CHECK(s.creates[0].event.pressedEpochMs == s.epoch + 100); CHECK(s.creates[0].elapsedMs >= 10'000);
    s.run(600'000); CHECK(s.creates.size() == 1);
  });
  test("音を鳴らさない設定なら、押しても、届いても、返答が来ても、つながらなくても無音で、画面と送信は変わらない", [] {
    Sim s; s.flow.setSilent(true); s.tap(); s.run(13000);
    CHECK(s.creates.size() == 1); CHECK(s.flow.screen() == Screen::Sent);
    s.state = "replied"; s.text = "太郎さんが向かいます"; s.run(15'000);
    CHECK(s.flow.screen() == Screen::Replied); CHECK(s.sounds.empty());
    Sim down; down.flow.setSilent(true); down.createStatus = 0; down.tap(); down.run(90'000);
    CHECK(down.flow.screen() == Screen::Unreachable); CHECK(down.sounds.empty());
    Sim on; on.flow.setSilent(true); on.flow.setSilent(false); on.tap(); CHECK(!on.sounds.empty());
  });
  test("連打しても取り消されず、1 件だけ送る", [] { Sim s; for (int i = 0; i < 30; ++i) s.tap(100); s.run(11000); CHECK(s.creates.size() == 1); });
  test("最初から押し続けても取り消されない", [] { Sim s; s.big = true; s.run(13000); CHECK(s.creates.size() == 1); });
  test("一度離してから 2 秒長押しすると取り消し、何も送らない", [] {
    Sim s; s.tap(); s.big = true; s.run(2100); CHECK(s.flow.screen() == Screen::Canceled); CHECK(!s.store.saved);
    s.big = false; s.run(60'000); CHECK(s.creates.empty()); CHECK(s.flow.screen() == Screen::Idle); CHECK(s.sounds.back() == Sound::Canceled);
  });
  test("10 秒の時点で長押しの途中なら待ち、2 秒に達したら取り消す", [] {
    Sim s; s.tap(); s.run(9000); s.big = true; s.run(1500); CHECK(s.creates.empty()); s.run(700); CHECK(s.flow.screen() == Screen::Canceled);
  });
  test("10 秒の時点で長押しの途中でも、2 秒の前に離せば送る", [] { Sim s; s.tap(); s.run(9000); s.big = true; s.run(1500); s.big = false; s.run(500); CHECK(s.creates.size() == 1); });
  test("カウントダウン中に電源が切れても、起動後に送る", [] {
    Sim a; a.tap(); Sim b; b.flow.boot(a.store.saved, 0); b.run(1000);
    CHECK(b.creates.size() == 1); CHECK(b.creates[0].event.id == "id-1"); CHECK(b.creates[0].elapsedMs == -1);
  });
  test("届くまで同じ ID で再送し、60 秒で電話を案内する", [] {
    Sim s; s.createStatus = 0; s.tap(); s.run(60000); CHECK(s.flow.screen() == Screen::Sending);
    s.run(15'000); CHECK(s.flow.screen() == Screen::Unreachable); CHECK(s.sounds.back() == Sound::Unreachable);
    const auto n = s.creates.size(); s.run(300'000); CHECK(s.creates.size() - n >= 9 && s.creates.size() - n <= 11);
    s.createStatus = 202; s.run(40'000); CHECK(s.flow.screen() == Screen::Sent);
    for (auto& c : s.creates) CHECK(c.event.id == "id-1");
  });
  test("コアが受け付けても、LINE が受け付けるまで「送りました」と出さない", [] {
    Sim s; s.state = "sending"; s.tap(); s.run(25000); CHECK(s.flow.screen() == Screen::Sending); s.run(60'000); CHECK(s.flow.screen() == Screen::Unreachable);
    s.state = "notified"; s.run(4000); CHECK(s.flow.screen() == Screen::Sent);
  });
  test("返答を表示し、保存を消す。後から来た返答にも替える", [] {
    Sim s; s.tap(); s.run(15000); s.state = "replied"; s.text = "太郎さんが確認しました"; s.run(4000);
    CHECK(s.flow.screen() == Screen::Replied); CHECK(s.flow.replyText() == s.text); CHECK(!s.store.saved); CHECK(s.sounds.back() == Sound::Replied);
    s.text = "花子さんが向かいます"; s.run(4000); CHECK(s.flow.replyText() == s.text);
    s.run(31 * 60'000); CHECK(s.flow.screen() == Screen::Idle);
  });
  test("返答待ちの間に押すと、カウントダウンなしで再通知する", [] {
    Sim s; s.tap(); s.run(15000); s.tap(); s.run(500); CHECK(s.nudges == 1); CHECK(s.creates.size() == 1); CHECK(s.notices.back() == Notice::NudgeDone);
    s.nudgeStatus = 429; s.tap(); s.run(500); CHECK(s.notices.back() == Notice::NudgeTooSoon);
    s.nudgeStatus = 0; s.tap(); s.run(500); s.nudgeStatus = 202; s.run(5000); CHECK(s.notices.back() == Notice::NudgeDone);
  });
  test("返答の後に押すと、新しい通知になる", [] { Sim s; s.tap(); s.run(13000); s.state = "replied"; s.text = "x"; s.run(4000); s.tap(); s.run(11000); CHECK(s.creates.size() == 2); CHECK(s.creates[1].event.id == "id-2"); });
  test("確認の間隔は、10 分まで 3 秒、30 分まで 15 秒、以後 60 秒", [] {
    Sim s; s.tap(); s.run(590'000); CHECK(s.polls >= 180 && s.polls <= 200); int n = s.polls; s.run(20 * 60'000); CHECK(s.polls - n >= 75 && s.polls - n <= 85);
    n = s.polls; s.run(60 * 60'000); CHECK(s.polls - n >= 58 && s.polls - n <= 62);
  });
  test("コアが通知を忘れていたら、送り直す", [] { Sim s; s.tap(); s.run(13000); s.pollStatus = 404; s.run(4000); CHECK(s.creates.size() >= 2); CHECK(s.creates[1].event.id == "id-1"); });
  test("ID が他の端末と重なったら、新しい ID で送る", [] { Sim s; s.createStatus = 409; s.tap(); s.run(10300); s.createStatus = 202; s.run(5000); CHECK(s.creates.back().event.id != "id-1"); CHECK(s.flow.screen() == Screen::Sent); });
  test("対応済みになったら終わる", [] { Sim s; s.tap(); s.run(13000); s.state = "closed"; s.run(4000); CHECK(s.flow.screen() == Screen::Closed); CHECK(!s.store.saved); s.run(60'000); CHECK(s.flow.screen() == Screen::Idle); });
  test("横ボタン 3 秒で訓練に入り、訓練として送り、保存しない", [] {
    Sim s; s.enterDrill(); CHECK(s.flow.screen() == Screen::DrillReady); s.tap(); CHECK(s.flow.drill()); CHECK(!s.store.saved); s.run(11000);
    CHECK(s.creates.size() == 1 && s.creates[0].event.drill); CHECK(s.flow.screen() == Screen::Sent); s.run(181'000); CHECK(s.flow.screen() == Screen::Idle); CHECK(!s.flow.drill());
  });
  test("横ボタンを短く押しても、10 秒以上押しても訓練に入らない", [] { Sim s; s.side = true; s.run(1000); s.side = false; s.run(200); CHECK(s.flow.screen() == Screen::Idle); s.side = true; s.run(10'500); s.side = false; s.run(200); CHECK(s.flow.screen() == Screen::Idle); });
  test("横ボタンを 10 秒以上押して離すと、Wi-Fi の設定に入る。押している間は離すと入ると示す", [] {
    Sim s; s.side = true; s.run(3500); CHECK(s.flow.sideHint() == SideHint::Drill); s.run(7000); CHECK(s.flow.sideHint() == SideHint::Wifi); CHECK(!s.flow.takeWifiSetup());
    s.side = false; s.run(200); CHECK(s.flow.sideHint() == SideHint::None); CHECK(s.flow.takeWifiSetup()); CHECK(!s.flow.takeWifiSetup());
    Sim d; d.enterDrill(); CHECK(!d.flow.takeWifiSetup());
  });
  test("Wi-Fi の設定には、つながらない通知が残っていても入れるが、カウントダウンや返事待ちの間は入れない", [] {
    auto hold = [](Sim& s) { s.side = true; s.run(10'500); s.side = false; s.run(200); return s.flow.takeWifiSetup(); };
    Sim down; down.createStatus = 0; down.tap(); down.run(90'000); CHECK(down.flow.screen() == Screen::Unreachable); CHECK(hold(down)); CHECK(down.store.saved);
    Sim sent; sent.tap(); sent.run(13'000); CHECK(sent.flow.screen() == Screen::Sent); CHECK(!hold(sent));
    Sim count; count.side = true; count.run(10'000); count.big = true; count.run(200); count.side = false; count.run(200); CHECK(!count.flow.takeWifiSetup());
  });
  test("新しい Wi-Fi は先頭に入り、残すと選んだときだけ前の登録が続く。同じ名前は入れ替え、3 件まで", [] {
    const WifiList old{{"a", "1"}, {"b", "2"}, {"c", "3"}};
    CHECK((mergeWifi(old, {"n", "9"}, false) == WifiList{{"n", "9"}}));
    CHECK((mergeWifi(old, {"n", "9"}, true) == WifiList{{"n", "9"}, {"a", "1"}, {"b", "2"}}));
    CHECK((mergeWifi(old, {"b", "9"}, true) == WifiList{{"b", "9"}, {"a", "1"}, {"c", "3"}}));
  });
  test("Wi-Fi の QR コードは、記号を区別できる形にする", [] {
    CHECK(wifiQr(std::string(SETUP_NAME_HEAD) + std::string(SETUP_NAME_LENGTH, 'a'), std::string(SETUP_PASSWORD_LENGTH, 'a')).size() <= 32);  // 32 文字までなら、マスの大きい版 2 に収まる
    CHECK(SETUP_PASSWORD_LENGTH >= 8);  // WPA2 の下限
    CHECK(pageQr("192.168.4.1") == "HTTP://192.168.4.1/");  // 大文字と数字だけの 25 文字までなら、さらに大きい版 1 に収まる
    CHECK(wifiQr("mimamori-1", "abc") == "WIFI:T:WPA;S:mimamori-1;P:abc;;");
    CHECK(wifiQr("a;b", "c:\\,\"") == "WIFI:T:WPA;S:a\\;b;P:c\\:\\\\\\,\\\";;");
  });
  test("Wi-Fi の入力の誤りを見つける。パスワードなしの Wi-Fi は認める", [] {
    CHECK(!wifiInputError({"home", "12345678"})); CHECK(!wifiInputError({"open", ""})); CHECK(!wifiInputError({std::string(32, 'a'), std::string(63, 'b')}));
    CHECK(wifiInputError({"", "12345678"})); CHECK(wifiInputError({std::string(33, 'a'), "12345678"}));
    CHECK(!wifiListError({}, true)); CHECK(wifiListError({}, false)); CHECK(!wifiListError({{"a", ""}}, false)); CHECK(wifiListError({{"", "12345678"}}, true));
    CHECK(!wifiListError({{"a", ""}, {"b", ""}, {"c", ""}}, true)); CHECK(wifiListError({{"a", ""}, {"b", ""}, {"c", ""}, {"d", ""}}, true));
    CHECK(wifiInputError({"home", "1234567"})); CHECK(wifiInputError({"home", std::string(65, 'b')}));
  });
  test("訓練は 3 分操作がなければ戻る", [] { Sim s; s.enterDrill(); s.run(181'000); CHECK(s.flow.screen() == Screen::Idle); });
  test("訓練の送信後に押すと、本番のカウントダウンになる", [] { Sim s; s.enterDrill(); s.tap(); s.run(13000); s.tap(); CHECK(!s.flow.drill()); CHECK(s.store.saved); s.run(11000); CHECK(s.creates.size() == 2 && !s.creates[1].event.drill); });
  test("訓練が届かない間も、押せばすぐ本番になる", [] { Sim s; s.createStatus = 0; s.enterDrill(); s.tap(); s.run(13000); CHECK(s.flow.screen() == Screen::Sending); s.tap(); CHECK(s.flow.screen() == Screen::Countdown); CHECK(!s.flow.drill()); });
  test("訓練を取り消したら、次に押すと本番になる", [] { Sim s; s.enterDrill(); s.tap(); s.big = true; s.run(2100); s.big = false; s.run(200); s.tap(); CHECK(!s.flow.drill()); CHECK(s.flow.screen() == Screen::Countdown); });
  test("本番の返答待ちの間は、訓練に入れない", [] { Sim s; s.tap(); s.run(13000); s.enterDrill(); CHECK(s.flow.screen() == Screen::Sent); });
  test("終わった通知への遅れた応答で、新しい通知の画面が変わらない", [] {
    Memory m; int n = 0; Flow f(m, [&] { return std::to_string(++n); }); int64_t t = 0;
    auto go = [&](bool big, int64_t ms) { for (int64_t e = t + ms; t < e;) f.tick({t += 100, big, false, 0}); };
    go(false, 100); go(false, 100); f.boot(Event{"old", 0, true}, t); auto old = f.next(t); CHECK(old.has_value());
    go(true, 200); f.result(*old, {200, "replied", "古い返答"}, t); CHECK(f.screen() == Screen::Countdown);
  });

  test("起動後と、その後 1 時間ごとに点検する。時計が合っていなくても行う", [] {
    Checker c(false); CHECK(!c.due({1000}, false)); CHECK(!c.due({6000}, true)); CHECK(c.due({6000}, false)); CHECK(!c.due({7000}, false)); c.result(true, {8000});
    CHECK(!c.due({8000 + 3'599'000}, false)); CHECK(c.due({8000 + 3'600'000}, false)); c.result(false, {3'700'000}); CHECK(!c.due({3'709'000}, false)); CHECK(c.due({3'710'000}, false));
  });
  test("4 回失敗したら 1 回だけ再起動し、それでもだめなら警報にする", [] {
    Checker a(false); int64_t t = 6000; int tries = 0;
    while (!a.wantsRestart() && tries < 20) { if (a.due({t, 1, 700}, false)) { ++tries; a.result(false, {t, 1, 700}); } t += 1000; }
    CHECK(tries == 4); CHECK(!a.failed());
    Checker b(true); tries = 0; t = 6000;
    while (!b.failed() && tries < 20) { if (b.due({t, 1, 700}, false)) { ++tries; b.result(false, {t, 1, 700}); } t += 1000; }
    CHECK(tries == 4); CHECK(!b.wantsRestart());
    CHECK(!b.due({t + 200'000, 1, 700}, false)); CHECK(b.due({t + 300'000, 1, 700}, false)); b.result(true, {t + 300'000, 1, 700}); CHECK(!b.failed());
  });
  test("警報は不通が 30 分続いてから、9 時から 20 時に 30 分ごと、10 秒。通知の処理中は鳴らさない", [] {
    Checker c(true); int64_t t = 6000;
    while (!c.failed()) { if (c.due({t, 1, 700}, false)) c.result(false, {t, 1, 700}); t += 1000; }
    CHECK(!c.alarm({t, 1, 600}, false)); CHECK(!c.alarm({t + 1'790'000, 1, 600}, false)); t += 1'800'000;
    CHECK(!c.alarm({t, 1, 539}, false)); CHECK(!c.alarm({t, 1, 1200}, false)); CHECK(!c.alarm({t, -1, -1}, false)); CHECK(!c.alarm({t, 1, 600}, true));
    CHECK(c.alarm({t, 1, 600}, false)); CHECK(c.alarm({t + 9900, 1, 600}, false)); CHECK(!c.alarm({t + 10'000, 1, 600}, false));
    CHECK(!c.alarm({t + 1'799'000, 1, 629}, false)); CHECK(c.alarm({t + 1'800'000, 1, 630}, false));
  });
  test("警報中の押下は音だけを止め、次の押下は緊急通知に渡す", [] {
    Checker c(true); int64_t t = 6000;
    while (!c.failed()) { if (c.due({t, 1, 700}, false)) c.result(false, {t, 1, 700}); t += 1000; }
    t += 1'800'000;
    CHECK(c.alarm({t, 1, 700}, false)); CHECK(!c.filter(true, {t, 1, 700})); CHECK(!c.alarm({t, 1, 700}, false)); CHECK(!c.filter(true, {t + 3000, 1, 700})); CHECK(!c.filter(false, {t + 3100, 1, 700}));
    CHECK(c.filter(true, {t + 4000, 1, 700})); CHECK(!c.alarm({t + 3'600'000, 1, 760}, false)); CHECK(c.alarm({t + 90'000'000, 2, 600}, false));
  });
  test("Wi-Fi の設定画面では、横のボタンの短押しでやめ、5 秒の長押しで電源を切る。送り終えていない通知があれば切らない", [] {
    using Act = SideHold::Act;
    const auto hold = [](int64_t ms, bool mayOff) { SideHold s; CHECK(s.tick(true, 1000, mayOff) == Act::None); return s.tick(false, 1000 + ms, mayOff); };
    CHECK(hold(200, true) == Act::Leave); CHECK(hold(4900, true) == Act::Leave); CHECK(hold(5000, true) == Act::PowerOff); CHECK(hold(9000, false) == Act::Leave);
    SideHold s; CHECK(s.tick(false, 1000, true) == Act::None); s.tick(true, 2000, true); CHECK(!s.offReady()); CHECK(s.tick(true, 7000, true) == Act::None); CHECK(s.offReady());
    CHECK(s.tick(true, 7100, false) == Act::None); CHECK(!s.offReady());
    CHECK(s.tick(true, 7200, true) == Act::None); CHECK(s.tick(false, 7300, true) == Act::PowerOff); CHECK(!s.offReady()); CHECK(s.tick(false, 7400, true) == Act::None);
  });
  test("電池の表示は、充電しているときだけ「充電中」に変わり、残りが読めなければ数字を出さない", [] {
    CHECK(batteryText(62, false) == "電池62%"); CHECK(batteryText(62, true) == "充電中62%"); CHECK(batteryText(0, false) == "電池0%");
    CHECK(batteryText(-1, false).empty()); CHECK(batteryText(-1, true) == "充電中");
  });
  test("置いたままの揺らぎでは反応せず、持ち上げや傾きで反応し、置き直せば収まる", [] {
    Motion m;
    CHECK(!m.moved(0, 0, 1));  // 最初の 1 回は基準にするだけ
    for (int i = 0; i < 100; i++) CHECK(!m.moved(i % 2 ? 0.02f : -0.02f, 0, i % 3 ? 1.0f : 1.02f));
    CHECK(m.moved(0, 0.2f, 1));
    for (int i = 0; i < 100; i++) m.moved(0, 1, 0);  // 立てた向きで置いた
    CHECK(!m.moved(0, 1, 0)); CHECK(m.moved(0, 1, 0.2f));
    Motion tilt; bool seen = false;  // 1 秒で 30 度ほどの、ゆっくりした傾き
    for (int i = 0; i <= 10; i++) seen = tilt.moved(0, 0.05f * i, 1 - 0.0134f * i) || seen;
    CHECK(seen);
  });
  std::printf("%s\n", failures ? "失敗あり" : "すべて成功");
  return failures ? 1 : 0;
}
