#include "settings.h"

#include <ArduinoJson.h>
#include <Preferences.h>

namespace {
constexpr char SPACE[] = "mimamori";
constexpr int VOLUME_DEFAULT = 200;

std::string read(const char* key) {
  Preferences p;
  if (!p.begin(SPACE, true)) return "";
  const std::string value = p.isKey(key) ? p.getString(key).c_str() : "";
  p.end();
  return value;
}
void write(const char* key, const std::string& value) {
  Preferences p;
  if (!p.begin(SPACE, false)) return;
  if (value.empty()) p.remove(key); else p.putString(key, value.c_str());
  p.end();
}
mimamori::WifiList wifiList(JsonArrayConst wifi) {
  mimamori::WifiList list;
  for (JsonObjectConst w : wifi) list.emplace_back(w["ssid"] | "", w["password"] | "");
  return list;
}
}  // namespace

std::optional<NetConfig> Settings::network() const {
  JsonDocument d;
  if (deserializeJson(d, read("config"))) return std::nullopt;
  NetConfig c{d["url"] | "", d["bearer"] | "", wifiList(d["wifi"])};
  if (c.url.empty() || c.bearer.empty()) return std::nullopt;
  return c;
}

int Settings::volume() const {
  JsonDocument d;
  deserializeJson(d, read("config"));
  return d["volume"] | VOLUME_DEFAULT;
}

const char* Settings::apply(const std::string& json) {
  JsonDocument d;
  if (deserializeJson(d, json)) return "形式が違います";
  const std::string url = d["url"] | "", bearer = d["bearer"] | "";
  if (url.rfind("https://", 0) != 0 || url.back() == '/') return "URL は https:// で始め、最後に / を付けないでください";
  if (bearer.rfind("dev_", 0) != 0 || bearer.find('.') == std::string::npos) return "端末の鍵が違います";
  const auto wifi = wifiList(d["wifi"]);
  if (const char* error = mimamori::wifiListError(wifi, true)) return error;
  JsonDocument old;
  if (wifi.empty() && !deserializeJson(old, read("config"))) d["wifi"] = old["wifi"];  // 空なら、今の Wi-Fi を残す
  const int volume = d["volume"] | VOLUME_DEFAULT;
  if (volume < 0 || volume > 255) return "音量は 0 から 255 です";
  std::string text;
  serializeJson(d, text);
  write("config", text);
  return network() ? nullptr : "保存できませんでした";
}

const char* Settings::applyWifi(const std::string& json) {
  JsonDocument wifi, d;
  if (deserializeJson(wifi, json)) return "形式が違います";
  if (const char* error = mimamori::wifiListError(wifiList(wifi.as<JsonArrayConst>()), false)) return error;
  if (!network() || deserializeJson(d, read("config"))) return "先に、端末の鍵を含む最初の設定をしてください";
  d["wifi"] = wifi;
  std::string text;
  serializeJson(d, text);
  write("config", text);
  return read("config") == text ? nullptr : "保存できませんでした";
}

const char* Settings::addWifi(const mimamori::Wifi& wifi, bool keep) {
  const auto config = network();
  JsonDocument d;
  for (const auto& [ssid, password] : mimamori::mergeWifi(config ? config->wifi : mimamori::WifiList{}, wifi, keep)) {
    const auto o = d.add<JsonObject>();
    o["ssid"] = ssid;
    o["password"] = password;
  }
  std::string text;
  serializeJson(d, text);
  return applyWifi(text);
}

bool Settings::portal() const { return !read("portal").empty(); }
void Settings::setPortal(bool value) { if (value != portal()) write("portal", value ? "1" : ""); }

void Settings::save(const mimamori::Event& e) {
  JsonDocument d;
  d["id"] = e.id;
  d["at"] = e.pressedEpochMs;
  std::string text;
  serializeJson(d, text);
  write("pending", text);
}
void Settings::clear() { write("pending", ""); }

std::optional<mimamori::Event> Settings::pending() const {
  JsonDocument d;
  if (deserializeJson(d, read("pending"))) return std::nullopt;
  mimamori::Event e{d["id"] | "", d["at"] | int64_t{0}, false};
  if (e.id.empty()) return std::nullopt;
  return e;
}

bool Settings::pressSound() const { return !read("press_sound").empty(); }
void Settings::setPressSound(bool value) { if (value != pressSound()) write("press_sound", value ? "1" : ""); }

bool Settings::restarted() const { return !read("restarted").empty(); }
void Settings::setRestarted(bool value) { if (value != restarted()) write("restarted", value ? "1" : ""); }
