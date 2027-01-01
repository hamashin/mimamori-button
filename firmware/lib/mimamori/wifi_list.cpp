#include "wifi_list.h"

namespace mimamori {
namespace {
constexpr size_t SSID_BYTES = 32, PASSWORD_MIN = 8, PASSWORD_MAX = 64;

std::string escape(const std::string& text) {
  std::string out;
  for (const char c : text) {
    if (std::string("\\;,:\"").find(c) != std::string::npos) out += '\\';
    out += c;
  }
  return out;
}
}  // namespace

WifiList mergeWifi(const WifiList& old, const Wifi& added, bool keep) {
  WifiList list{added};
  if (!keep) return list;
  for (const Wifi& w : old) if (w.first != added.first && list.size() < WIFI_MAX) list.push_back(w);
  return list;
}

std::string pageQr(const std::string& ip) { return "HTTP://" + ip + "/"; }

std::string wifiQr(const std::string& ssid, const std::string& password) {
  return "WIFI:T:WPA;S:" + escape(ssid) + ";P:" + escape(password) + ";;";
}

const char* wifiInputError(const Wifi& wifi) {
  const auto& [ssid, password] = wifi;
  if (ssid.empty() || ssid.size() > SSID_BYTES) return "Wi-Fi の名前を選ぶか、正しく入れてください";
  if (!password.empty() && (password.size() < PASSWORD_MIN || password.size() > PASSWORD_MAX)) return "パスワードは 8 文字以上 64 文字以下です";
  return nullptr;
}

const char* wifiListError(const WifiList& list, bool allowEmpty) {
  if ((list.empty() && !allowEmpty) || list.size() > WIFI_MAX) return "Wi-Fi は 1 から 3 件です";
  for (const Wifi& w : list) if (w.first.empty()) return "Wi-Fi の名前が空です";
  return nullptr;
}

}  // namespace mimamori
