// Wi-Fi の設定画面での、横のボタンの判断。短く押せばやめ、長押しして離せば電源を切る
#pragma once
#include <cstdint>

namespace mimamori {

class SideHold {
 public:
  enum class Act { None, Leave, PowerOff };

  /** mayPowerOff は、送り終えていない通知がないこと。離したときに 1 回だけ、行うことを返す */
  Act tick(bool pressed, int64_t now, bool mayPowerOff) {
    if (pressed && from_ < 0) from_ = now;
    const bool held = from_ >= 0 && now - from_ >= OFF_HOLD_MS && mayPowerOff;
    offReady_ = pressed && held;
    if (pressed || from_ < 0) return Act::None;
    from_ = -1;
    return held ? Act::PowerOff : Act::Leave;
  }
  /** 今離すと電源が切れる */
  bool offReady() const { return offReady_; }

 private:
  static constexpr int64_t OFF_HOLD_MS = 5000;
  int64_t from_ = -1;
  bool offReady_ = false;
};

}  // namespace mimamori
