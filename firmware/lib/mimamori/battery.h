// 普段の画面に出す、電池の状態の文
#pragma once
#include <string>

namespace mimamori {

/** level は残り (%)。読めなければ負の値 */
inline std::string batteryText(int level, bool charging) {
  const std::string number = level < 0 ? "" : std::to_string(level) + "%";
  return charging ? "充電中" + number : number.empty() ? "" : "電池" + number;
}

}  // namespace mimamori
