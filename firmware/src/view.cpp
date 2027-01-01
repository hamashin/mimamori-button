#include "view.h"

#include <algorithm>

using mimamori::Screen;
using mimamori::SideHint;
using mimamori::Sound;

namespace {
constexpr int WIDTH = 240, HEIGHT = 135, MARGIN = 6, GAP = 6;
constexpr uint8_t BRIGHT = 200, QR_BRIGHT = 70, DIM = 15;  // QR コードは、明るいと白く飛んでカメラで読めない
constexpr uint32_t DIM_AFTER_MS = 30000;
constexpr uint16_t rgb(uint32_t c) { return ((c >> 8) & 0xF800) | ((c >> 5) & 0x07E0) | ((c >> 3) & 0x001F); }
constexpr uint16_t C_BLACK = rgb(0x111827), C_WHITE = rgb(0xFFFFFF), C_RED = rgb(0xB91C1C), C_GREEN = rgb(0x166534), C_BLUE = rgb(0x1D4ED8),
                   C_GRAY = rgb(0x374151), C_YELLOW = rgb(0xFACC15), C_PURPLE = rgb(0x6D28D9);

// 日本語の文字は 1 つの大きさで約 0.5MB を使うため、3 つに絞る。数字だけの行には専用の文字を使う
constexpr int DIGITS = 48, LARGE = 36, MIDDLE = 28, SMALL = 20;
const lgfx::IFont* font(int size) {
  switch (size) {
    case DIGITS: return &fonts::Font7;
    case LARGE: return &fonts::lgfxJapanGothicP_36;
    case MIDDLE: return &fonts::lgfxJapanGothicP_28;
    default: return &fonts::lgfxJapanGothicP_20;
  }
}
/** 「太郎さんが向かいます」を、名前と内容の 2 行に分ける */
std::pair<std::string, std::string> splitReply(const std::string& text) {
  const auto at = text.rfind("が");
  if (at == std::string::npos || at + 3 >= text.size()) return {text, ""};
  return {text.substr(0, at + 3), text.substr(at + 3)};
}
}  // namespace

void View::begin(int volume) {
  M5.Display.setRotation(1);
  M5.Display.setBrightness(BRIGHT);
  M5.Speaker.setVolume(volume);
  canvas_.setPsram(true);
  canvas_.createSprite(WIDTH, HEIGHT);
  canvas_.setTextDatum(top_center);
}

void View::page(uint16_t back, uint16_t fore, const std::vector<Line>& lines, bool drill) {
  canvas_.fillSprite(back);
  canvas_.setTextColor(fore);
  int top = 0;
  if (drill) {
    canvas_.fillRect(0, 0, WIDTH, 24, C_PURPLE);
    canvas_.setTextColor(C_WHITE);
    canvas_.setFont(font(SMALL));
    canvas_.drawString("訓練", WIDTH / 2, 2);
    canvas_.setTextColor(fore);
    top = 24;
  }
  // 幅に収まるまで小さくする。いちばん小さい文字でも入らなければ、さらに縮める
  struct Fitted { Line line; float scale; };
  std::vector<Fitted> fitted;
  int total = -GAP;
  for (Line l : lines) {
    if (l.text.empty()) continue;
    const auto width = [&] { canvas_.setFont(font(l.size)); return canvas_.textWidth(l.text.c_str()); };
    while (l.size > SMALL && l.size != DIGITS && width() > WIDTH - 2 * MARGIN) l.size = l.size == LARGE ? MIDDLE : SMALL;
    fitted.push_back({l, std::min(1.0f, float(WIDTH - 2 * MARGIN) / std::max<int>(1, width()))});
    total += l.size + GAP;
  }
  int y = top + (HEIGHT - top - total) / 2;
  for (const auto& [l, scale] : fitted) {
    canvas_.setFont(font(l.size));
    canvas_.setTextSize(scale);
    canvas_.drawString(l.text.c_str(), WIDTH / 2, y);
    canvas_.setTextSize(1);
    y += l.size + GAP;
  }
  canvas_.pushSprite(0, 0);
}

void View::qrPage(const std::string& qr, const std::vector<std::string>& guide) {
  constexpr int QR_VERSION = 1, LINE = SMALL + GAP;  // 内容が入るいちばん小さい版を、部品が選ぶ。版が小さいほど、マスは大きい
  canvas_.fillSprite(C_WHITE);
  canvas_.qrcode(qr.c_str(), 0, 0, HEIGHT, QR_VERSION, false);
  canvas_.setFont(font(SMALL));
  canvas_.setTextColor(C_BLACK);
  int y = (HEIGHT - LINE * static_cast<int>(guide.size()) + GAP) / 2;
  for (const auto& text : guide) {
    canvas_.setTextSize(std::min(1.0f, float(WIDTH - HEIGHT - 2) / std::max<int>(1, canvas_.textWidth(text.c_str()))));
    canvas_.drawString(text.c_str(), (WIDTH + HEIGHT) / 2, y);
    canvas_.setTextSize(1);
    y += LINE;
  }
  canvas_.pushSprite(0, 0);
}

void View::draw(const State& s, uint32_t now) {
  std::string guide = s.qr;
  for (const auto& text : s.guide) guide += "/" + text;
  const std::string key = std::to_string(static_cast<int>(s.screen)) + (s.configured ? "c" : "-") + (s.drill ? "d" : "-") + std::to_string(static_cast<int>(s.sideHint)) +
                          (s.checkFailed ? "f" : "-") + (s.checked ? "o" : "-") + std::to_string(s.countdown) + "|" + s.reply + "|" + s.toast + "|" + s.pressedAt + "|" + guide;
  const std::string full = key + "|" + s.clock + "|" + std::to_string(s.battery);
  const bool quiet = s.screen == Screen::Idle && s.sideHint == SideHint::None && s.configured && s.guide.empty();
  if (full != last_) {
    if (last_.compare(0, key.size() + 1, key + "|") != 0) changedAt_ = now;  // 時計や電池の表示が変わっただけなら明るくしない
    last_ = full;
    if (!s.qr.empty()) qrPage(s.qr, s.guide);
    else if (!s.guide.empty()) page(C_BLUE, C_WHITE, [&] { std::vector<Line> l; for (const auto& text : s.guide) l.push_back({text, l.empty() ? MIDDLE : SMALL}); return l; }(), false);
    else if (!s.configured) page(C_GRAY, C_WHITE, {{"設定が必要です", MIDDLE}, {"USB でパソコンに", SMALL}, {"つないでください", SMALL}}, false);
    else if (s.sideHint == SideHint::Wifi) page(C_BLUE, C_WHITE, {{"離すと Wi-Fi の設定", SMALL}, {"に入ります", SMALL}}, false);
    else if (s.sideHint == SideHint::Drill) page(C_PURPLE, C_WHITE, {{"離すと訓練に入ります", SMALL}}, false);
    else switch (s.screen) {
      case Screen::Idle:
        if (s.checkFailed) page(C_YELLOW, C_BLACK, {{"通信できません", LARGE}, {"家族に電話してください", SMALL}, {"ボタンで音を止める", SMALL}}, false);
        else page(C_BLACK, C_WHITE, {{s.clock, DIGITS}, {"緊急ボタン", LARGE}, {(s.checked ? "つながっています" : "確認しています") + (s.battery < 0 ? "" : " 電池" + std::to_string(s.battery) + "%"), SMALL}}, false);
        break;
      case Screen::Countdown: page(C_RED, C_WHITE, {{std::to_string(s.countdown), DIGITS}, {"秒後に送ります", MIDDLE}, {"取り消しは2秒長押し", SMALL}}, s.drill); break;
      case Screen::Canceled: page(C_GRAY, C_WHITE, {{"取り消しました", LARGE}, {"誰にも送っていません", SMALL}}, false); break;
      case Screen::Sending: page(C_BLUE, C_WHITE, {{"送っています", LARGE}, {"そのままお待ちください", SMALL}}, s.drill); break;
      case Screen::Unreachable: page(C_YELLOW, C_BLACK, {{"つながりません", LARGE}, {"電話を使ってください", SMALL}, {"送り直しています", SMALL}}, s.drill); break;
      case Screen::Sent:
        if (s.drill) page(C_GREEN, C_WHITE, {{"訓練を送りました", MIDDLE}, {"本当の緊急は", SMALL}, {"もう一度押す", MIDDLE}}, true);
        else page(C_GREEN, C_WHITE, {{"送りました", LARGE}, {s.pressedAt, SMALL}, {s.toast.empty() ? "返事を待っています" : s.toast, SMALL}}, false);
        break;
      case Screen::Replied: {
        const auto [who, what] = splitReply(s.reply);
        page(C_GREEN, C_WHITE, {{who, LARGE}, {what, LARGE}, {s.drill ? "本当の緊急は もう一度押す" : "", SMALL}}, s.drill);
        break;
      }
      case Screen::Closed: page(C_GRAY, C_WHITE, {{"通知は終了しました", SMALL}, {"まもなく元の画面に", SMALL}, {"戻ります", SMALL}}, s.drill); break;
      case Screen::DrillReady: page(C_PURPLE, C_WHITE, {{"大きいボタンを", MIDDLE}, {"押してください", MIDDLE}}, true); break;
    }
  }
  M5.Display.setBrightness(quiet && !s.checkFailed && now - changedAt_ > DIM_AFTER_MS ? DIM : s.qr.empty() ? BRIGHT : QR_BRIGHT);
}

void View::play(Sound sound) {
  switch (sound) {
    case Sound::None: return;
    case Sound::Press: notes_ = {{1000, 150}}; break;
    case Sound::Canceled: notes_ = {{800, 150}, {500, 300}}; break;
    case Sound::Sent: notes_ = {{800, 150}, {1200, 300}}; break;
    case Sound::Replied: notes_ = {{800, 150}, {1000, 150}, {1300, 400}}; break;
    case Sound::Unreachable: notes_ = {{600, 400}, {0, 100}, {600, 400}, {0, 100}, {600, 400}}; break;
  }
  M5.Speaker.stop();
}

void View::tick(bool alarm) {
  if (M5.Speaker.isPlaying()) return;
  if (notes_.empty()) {
    if (!alarm) return;
    notes_ = {{1000, 300}, {700, 300}};
  }
  const Note n = notes_.front();
  notes_.erase(notes_.begin());
  if (n.hz) M5.Speaker.tone(n.hz, n.ms); else delay(n.ms);
}
