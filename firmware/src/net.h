// Wi-Fi とコアへの通信。画面とボタンを止めないように、別のタスクで行う
#pragma once
#include <string>
#include <utility>
#include <vector>
#include "flow.h"

struct NetConfig {
  std::string url, bearer;
  std::vector<std::pair<std::string, std::string>> wifi;
};
struct CheckInfo { int battery = -1; };

namespace net {
void begin(const NetConfig& config);
/** 前の通信が終わっていなければ false */
bool send(const mimamori::Request& request);
bool check(const CheckInfo& info);
/** Wi-Fi につながっているか */
bool connected();
struct Result { bool isCheck; bool checkOk; mimamori::Request request; mimamori::Reply reply; bool pressSound = false; };
/** 終わった通信があれば取り出す */
bool take(Result& out);
/** 通信のタスクが固まっていれば true */
bool stuck();
}  // namespace net
