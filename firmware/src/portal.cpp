#include "portal.h"

#include <ArduinoJson.h>
#include <WiFi.h>
#include <esp_random.h>
#include <algorithm>
#include "portal_page.h"

namespace {
constexpr int64_t SCAN_MS = 15000, TRY_MS = 20000, FAILED_SHOWN_MS = 6000, IDLE_MS = 10 * 60 * 1000;
constexpr int CHANNEL = 1, CLIENTS_MAX = 2;
constexpr uint16_t DNS_PORT = 53;

/** 見間違えやすい文字を除いた、その場限りの文字列 */
std::string randomText(int length) {
  constexpr char LETTERS[] = "abcdefghjkmnpqrstuvwxyz23456789";
  std::string text;
  for (int i = 0; i < length; i++) text += LETTERS[esp_random() % (sizeof LETTERS - 1)];
  return text;
}
}  // namespace

Portal::Portal(int64_t now)
    : since_(now), touchedAt_(now), now_(now) {
  WiFi.persistent(false);
  WiFi.setAutoReconnect(false);  // つなぎ直しを繰り返すと、スマホ側の Wi-Fi が途切れる
  WiFi.mode(WIFI_STA);
  WiFi.scanNetworks(true);
}

Portal::~Portal() {
  server_.stop();
  dns_.stop();
  WiFi.scanDelete();
  WiFi.softAPdisconnect(true);
  WiFi.disconnect(false);
  WiFi.setAutoReconnect(true);
}

bool Portal::idle(int64_t now) const { return step_ != Step::Trying && step_ != Step::Connected && now - touchedAt_ > IDLE_MS; }

std::string Portal::qr() const {
  if (step_ == Step::Join) return mimamori::wifiQr(ssid_, password_);
  if (step_ == Step::Open) return mimamori::pageQr(WiFi.softAPIP().toString().c_str());
  return "";
}

void Portal::open() {
  ssid_ = mimamori::SETUP_NAME_HEAD + randomText(mimamori::SETUP_NAME_LENGTH);  // 乱数は、無線を動かした後でないと予測されうる
  password_ = randomText(mimamori::SETUP_PASSWORD_LENGTH);
  WiFi.mode(WIFI_AP_STA);
  WiFi.softAP(ssid_.c_str(), password_.c_str(), CHANNEL, false, CLIENTS_MAX);
  dns_.start(DNS_PORT, "*", WiFi.softAPIP());  // どの名前も自分に向けると、スマホが設定ページを自動で開く
  server_.on("/", HTTP_GET, [this] { touchedAt_ = now_; server_.sendHeader("Cache-Control", "no-store"); server_.send(200, "text/html; charset=utf-8", PORTAL_PAGE); });
  server_.on("/list", HTTP_GET, [this] { list(); });
  server_.on("/wifi", HTTP_POST, [this] { submit(); });
  server_.onNotFound([this] {
    server_.sendHeader("Location", "http://" + WiFi.softAPIP().toString() + "/");
    server_.send(302, "text/plain", "");
  });
  server_.begin();
}

void Portal::list() {
  touchedAt_ = now_;
  JsonDocument d;
  d.to<JsonArray>();
  for (const auto& [ssid, locked] : found_) {
    const auto o = d.add<JsonObject>();
    o["ssid"] = ssid;
    o["locked"] = locked;
  }
  String text;
  serializeJson(d, text);
  server_.sendHeader("Cache-Control", "no-store");
  server_.send(200, "application/json", text);
}

void Portal::submit() {
  touchedAt_ = now_;
  const Choice c{{server_.arg("ssid").c_str(), server_.arg("password").c_str()}, server_.arg("keep") == "1"};
  if (const char* error = mimamori::wifiInputError(c.wifi)) return server_.send(400, "text/plain; charset=utf-8", error);
  choice_ = c;
  submitted_ = true;
  server_.send(200, "text/plain", "OK");
}

void Portal::tick(int64_t now) {
  now_ = now;
  if (step_ == Step::Preparing) {
    const int count = WiFi.scanComplete();
    if (count < 0 && now - since_ < SCAN_MS) return;  // 部品は 6 秒で「失敗」を返すが、検索は続いていて 6.5 秒ほどで終わる
    for (int i = 0; i < count; i++) {  // 電波の強い順に並んでいる
      const std::string name = WiFi.SSID(i).c_str();
      const bool known = std::any_of(found_.begin(), found_.end(), [&](const auto& f) { return f.first == name; });
      if (!name.empty() && !known) found_.emplace_back(name, WiFi.encryptionType(i) != WIFI_AUTH_OPEN);
    }
    open();
    return move(Step::Join, now);
  }
  dns_.processNextRequest();
  server_.handleClient();
  if (std::exchange(submitted_, false) && step_ != Step::Connected) {
    WiFi.disconnect(false);
    WiFi.begin(choice_.wifi.first.c_str(), choice_.wifi.second.empty() ? nullptr : choice_.wifi.second.c_str());
    return move(Step::Trying, now);
  }
  const bool joined = WiFi.softAPgetStationNum() > 0;
  switch (step_) {
    case Step::Join: if (joined) { touchedAt_ = now; move(Step::Open, now); } break;
    case Step::Open: if (!joined) move(Step::Join, now); break;
    case Step::Trying:
      if (WiFi.status() == WL_CONNECTED) {
        move(Step::Connected, now);
      } else if (now - since_ > TRY_MS) {
        WiFi.disconnect(false);
        touchedAt_ = now;
        move(Step::Failed, now);
      }
      break;
    case Step::Failed: if (now - since_ > FAILED_SHOWN_MS) move(Step::Join, now); break;
    default: break;
  }
}
