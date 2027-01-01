// 見守りボタンの M5StickS3 用プログラム。判断は lib/mimamori、ここは部品をつなぐだけ
#include <M5Unified.h>
#include <esp_random.h>
#include <esp_timer.h>
#include <sys/time.h>
#include <memory>
#include "battery.h"
#include "checker.h"
#include "motion.h"
#include "net.h"
#include "portal.h"
#include "settings.h"
#include "side_hold.h"
#include "view.h"

using namespace mimamori;

namespace {
constexpr int64_t CLOCK_VALID_FROM = 1'767'225'600;  // 2026-01-01。これより前なら、時計がまだ合っていない
constexpr int JST_SECONDS = 9 * 3600;
constexpr int64_t TOAST_MS = 5000, WIFI_SAVED_MS = 10000, POWER_RETRY_MS = 60000, BATTERY_MS = 60000, CHARGE_MS = 2000, MOTION_MS = 100;
constexpr size_t SERIAL_LINE_MAX = 2048;

std::string newId() {
  uint8_t b[16];
  esp_fill_random(b, sizeof b);
  b[6] = (b[6] & 0x0F) | 0x40;
  b[8] = (b[8] & 0x3F) | 0x80;
  char t[37];
  snprintf(t, sizeof t, "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x", b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9],
           b[10], b[11], b[12], b[13], b[14], b[15]);
  return t;
}
int64_t epochMs() {
  timeval t;
  gettimeofday(&t, nullptr);
  return t.tv_sec < CLOCK_VALID_FROM ? 0 : int64_t{t.tv_sec} * 1000 + t.tv_usec / 1000;
}
std::string jst(int64_t ms, const char* format) {
  if (!ms) return "";
  const time_t t = ms / 1000 + JST_SECONDS;
  tm parts;
  gmtime_r(&t, &parts);
  char text[40];
  strftime(text, sizeof text, format, &parts);
  return text;
}

constexpr uint8_t PM1 = 0x6E;  // 電源管理チップ M5PM1
constexpr uint32_t I2C_HZ = 100000;

/**
 * 電源ボタンの働きを止める。大きいボタンと間違えて押し、気づかないうちに電源が切れるのを防ぐ。
 * 止めるのは、2 回押しの電源オフと、長押しの書き込み状態。1 回押しの再起動は、送りかけの通知を続きから送れるので残す。USB からの書き込みもできる。
 */
bool lockPowerButton() {
  constexpr uint8_t BTN_CFG_1 = 0x49, BTN_CFG_2 = 0x4A;
  constexpr uint8_t DOWNLOAD_LOCK = 0x80, DOUBLE_OFF_OFF = 0x01, SINGLE_RESET_OFF = 0x01;
  constexpr int TRIES = 5;  // 休んでいるチップは、最初の 1 回で起きるだけで応答しない
  const auto set = [&](uint8_t reg, uint8_t bits) {
    for (int i = 0; i < TRIES; i++, delay(10)) {
      uint8_t v = 0;
      if (M5.In_I2C.readRegister(PM1, reg, &v, 1, I2C_HZ) && (v & bits) == bits) return true;
      M5.In_I2C.bitOn(PM1, reg, bits, I2C_HZ);
    }
    return false;
  };
  const bool one = set(BTN_CFG_1, DOWNLOAD_LOCK), two = set(BTN_CFG_2, DOUBLE_OFF_OFF);
  M5.In_I2C.bitOff(PM1, BTN_CFG_1, SINGLE_RESET_OFF, I2C_HZ);
  return one && two;
}

/** 運ぶときやしまうときに電源を切る。電源ボタンを 1 回押すと入る。切れなければ、動かないまま残らないように再起動する */
void powerOff() {
  constexpr uint8_t SYS_CMD = 0x0C, SHUTDOWN = 0xA1;
  constexpr int TRIES = 5;
  M5.Display.setBrightness(0);
  for (int i = 0; i < TRIES; i++, delay(500)) M5.In_I2C.writeRegister8(PM1, SYS_CMD, SHUTDOWN, I2C_HZ);
  ESP.restart();
}

class App {
 public:
  void setup() {
    auto config = M5.config();
    config.serial_baudrate = 115200;
    M5.begin(config);
    Serial.setRxBufferSize(SERIAL_LINE_MAX);  // 既定の 256 バイトでは、設定の 1 行が途中で欠ける
    powerLocked_ = lockPowerButton();
    view_.begin(settings_.volume());
    const auto network = settings_.network();
    configured_ = network.has_value();
    if (!configured_) return;
    flow_.setSilent(!settings_.pressSound());
    if (settings_.portal() || (network->wifi.empty() && !settings_.pending())) {  // Wi-Fi が 1 件もなければ、設定の画面から始める
      settings_.setPortal(false);  // 途中で電源を入れ直せば、いつもの状態に戻る
      portal_ = std::make_unique<Portal>(now());
      return;
    }
    net::begin(*network);
    flow_.boot(settings_.pending(), now());
  }

  void loop() {
    M5.update();
    readSerial();
    const int64_t t = now(), epoch = epochMs();
    if (!powerLocked_ && t >= powerRetryAt_) {
      powerRetryAt_ = t + POWER_RETRY_MS;
      powerLocked_ = lockPowerButton();
    }
    if (portal_) setUpWifi(t, epoch);
    else if (configured_) work(t, epoch);
    draw(t, epoch);
    delay(10);
  }

 private:
  static int64_t now() { return esp_timer_get_time() / 1000; }

  /** スマホからの Wi-Fi 設定。設定中でも、大きいボタンを押せばすぐに緊急の操作へ移る */
  void setUpWifi(int64_t t, int64_t epoch) {
    const bool unsent = settings_.pending().has_value();
    const auto side = side_.tick(M5.BtnB.isPressed(), t, !unsent && !flow_.busy());
    if (side == SideHold::Act::PowerOff) powerOff();
    if (side == SideHold::Act::Leave || portal_->idle(t) || (unsent && M5.BtnA.wasPressed())) ESP.restart();  // 送り終えていない通知は、起動後に続きから送る
    if (!unsent || flow_.busy()) flow_.tick({t, M5.BtnA.isPressed(), false, epoch});
    if (flow_.busy()) {
      portal_.reset();
      net::begin(*settings_.network());
      return;
    }
    portal_->tick(t);
    if (portal_->step() != Portal::Step::Connected) return;
    if (!wifiSaved_) {
      wifiSaved_ = true;
      wifiError_ = settings_.addWifi(portal_->choice().wifi, portal_->choice().keep);
    }
    if (t - portal_->since() > WIFI_SAVED_MS) ESP.restart();
  }

  void guideWifi(View::State& s) const {
    if (!portal_) return;
    if (side_.offReady()) { s.guide = {"離すと", "電源が切れます", "入れるときは", "電源ボタンを1回押す"}; return; }
    s.qr = portal_->qr();
    switch (portal_->step()) {
      case Portal::Step::Preparing: s.guide = {"Wi-Fi の設定", "準備しています"}; break;
      case Portal::Step::Join: s.guide = {"スマホの", "カメラで", "読み取る", "(1/2)"}; break;
      case Portal::Step::Open: s.guide = {"スマホで", "設定する", "開かない時", "読み取る"}; break;
      case Portal::Step::Trying: s.guide = {"つないでいます", "お待ちください"}; break;
      case Portal::Step::Failed: s.guide = {"つながりません", "名前とパスワードを", "確かめてください"}; break;
      case Portal::Step::Connected: s.guide = {wifiError_ ? "保存できません" : "つながりました", wifiError_ ? wifiError_ : "設定を保存しました", "このまま再起動します"}; break;
    }
  }

  void work(int64_t t, int64_t epoch) {
    Clock clock{t};
    if (epoch) {
      const int64_t local = epoch / 1000 + JST_SECONDS;
      clock.day = local / 86400;
      clock.minute = local % 86400 / 60;
    }
    const bool alarm = checker_.alarm(clock, flow_.busy());
    flow_.tick({t, checker_.filter(M5.BtnA.isPressed(), clock), M5.BtnB.isPressed(), epoch});

    for (net::Result r; net::take(r);) {
      sending_ = false;
      if (!r.isCheck) { flow_.result(r.request, r.reply, t); continue; }
      checker_.result(r.checkOk, clock);
      if (!r.checkOk) continue;
      checked_ = true;
      settings_.setRestarted(false);
      settings_.setPressSound(r.pressSound);
      flow_.setSilent(!r.pressSound);
    }
    if (!sending_) {
      if (const auto request = flow_.next(t)) sending_ = net::send(*request);
      else if (checker_.due(clock, flow_.busy())) sending_ = net::check({M5.Power.getBatteryLevel()});
    }
    if (checker_.wantsRestart() && !flow_.busy()) {
      settings_.setRestarted(true);
      ESP.restart();
    }
    if (flow_.takeWifiSetup()) {
      settings_.setPortal(true);
      ESP.restart();
    }
    if (net::stuck()) ESP.restart();  // 送り終えていない通知は保存してあり、起動後に続きから送る

    view_.play(flow_.takeSound());
    view_.tick(alarm);
    if (const Notice n = flow_.takeNotice(); n != Notice::None) {
      toast_ = n == Notice::NudgeDone ? "もう一度知らせました" : "知らせたばかりです";
      toastUntil_ = t + TOAST_MS;
    }
    if (t > toastUntil_) toast_.clear();
  }

  void draw(int64_t t, int64_t epoch) {
    View::State s;
    s.configured = configured_;
    s.screen = flow_.screen();
    s.drill = flow_.drill();
    s.sideHint = flow_.sideHint();
    s.checkFailed = checker_.failed();
    s.checked = checked_;
    s.countdown = s.screen == Screen::Countdown ? flow_.countdown(t) : 0;
    s.clock = epoch ? jst(epoch, "%H:%M") : "--:--";
    s.pressedAt = jst(flow_.pressedEpochMs(), "%m月%d日 %H:%M");
    s.reply = flow_.replyText();
    s.toast = toast_;
    if (t >= batteryAt_) {  // 電圧から求める値は細かく揺れるので、1 分に 1 回だけ読む
      batteryAt_ = t + BATTERY_MS;
      battery_ = M5.Power.getBatteryLevel();
    }
    if (t >= chargeAt_) {  // ケーブルの抜き差しは、すぐに表示へ出す
      chargeAt_ = t + CHARGE_MS;
      charging_ = M5.Power.isCharging();
    }
    s.battery = batteryText(battery_, charging_);
    guideWifi(s);
    if (t >= motionAt_ && M5.Imu.isEnabled()) {
      motionAt_ = t + MOTION_MS;
      float x, y, z;
      if (M5.Imu.getAccel(&x, &y, &z) && motion_.moved(x, y, z)) view_.wake(t);
    }
    view_.draw(s, t);
  }

  /** USB からの設定。「SETUP {JSON}」か、Wi-Fi だけを変える「WIFI [JSON]」の 1 行を受け取る。設定を読み出す命令は用意しない */
  void readSerial() {
    while (Serial.available()) {
      const char c = Serial.read();
      if (c != '\n') {
        if (line_.size() < SERIAL_LINE_MAX) line_ += c;
        continue;
      }
      const std::string line = std::exchange(line_, "");
      if (line == "INFO") {  // 不具合を調べるための状態。鍵や Wi-Fi の名前は出さない
        Serial.printf("INFO version=%s power_locked=%d configured=%d wifi=%d checked=%d battery=%d\n", MIMAMORI_VERSION, powerLocked_, configured_, net::connected(), checked_,
                      static_cast<int>(M5.Power.getBatteryLevel()));
        continue;
      }
      const bool all = line.rfind("SETUP ", 0) == 0;
      if (!all && line.rfind("WIFI ", 0) != 0) continue;
      if (flow_.busy()) { Serial.println("NG 通知の処理中です"); continue; }
      const char* error = all ? settings_.apply(line.substr(6)) : settings_.applyWifi(line.substr(5));
      if (error) { Serial.printf("NG %s\n", error); continue; }
      Serial.println("OK");
      Serial.flush();
      delay(500);
      ESP.restart();
    }
  }

  Settings settings_;
  View view_;
  Flow flow_{settings_, newId};
  Checker checker_{settings_.restarted()};
  bool configured_ = false, sending_ = false, checked_ = false, powerLocked_ = false;
  std::unique_ptr<Portal> portal_;  // Wi-Fi の設定中だけある
  bool wifiSaved_ = false;
  SideHold side_;
  const char* wifiError_ = nullptr;
  int64_t powerRetryAt_ = POWER_RETRY_MS;
  std::string toast_, line_;
  int64_t toastUntil_ = 0, batteryAt_ = 0, chargeAt_ = 0, motionAt_ = 0;
  bool charging_ = false;
  int battery_ = -1;
  Motion motion_;
};

App& app() { static App a; return a; }  // 最初に使うとき (setup の中) に作る
}  // namespace

void setup() { app().setup(); }
void loop() { app().loop(); }
