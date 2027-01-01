// Wi-Fi の登録と QR コードの内容。通信には触れないので、パソコンで試験できる
#pragma once
#include <string>
#include <utility>
#include <vector>

namespace mimamori {

using Wifi = std::pair<std::string, std::string>;  // 名前とパスワード
using WifiList = std::vector<Wifi>;
constexpr size_t WIFI_MAX = 3;
// 設定中だけ使う Wi-Fi の名前とパスワード。QR コードのマスが大きくなるように、短くする
constexpr char SETUP_NAME_HEAD[] = "mima";
constexpr int SETUP_NAME_LENGTH = 2, SETUP_PASSWORD_LENGTH = 8;

/** 新しい Wi-Fi を先頭に入れる。keep なら前の登録も残す (合わせて WIFI_MAX 件まで。古いものから外れる) */
WifiList mergeWifi(const WifiList& old, const Wifi& added, bool keep);
/** スマホのカメラで読むと、この Wi-Fi につながる文字列 */
std::string wifiQr(const std::string& ssid, const std::string& password);
/** スマホのカメラで読むと、M5 の設定ページが開く文字列。大文字にすると QR コードが小さくまとまる */
std::string pageQr(const std::string& ip);
/** 入力の誤り。なければ nullptr */
const char* wifiInputError(const Wifi& wifi);
/** USB から受け取った登録の誤り。なければ nullptr。allowEmpty なら 0 件でもよい */
const char* wifiListError(const WifiList& list, bool allowEmpty);

}  // namespace mimamori
