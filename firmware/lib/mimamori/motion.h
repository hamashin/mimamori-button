// 動いたかどうかの判断。普段は暗くしている画面を、手に取ったときに明るくするために使う
#pragma once
#include <cmath>

namespace mimamori {

class Motion {
 public:
  /** 加速度 (単位は G) を 0.1 秒ごとに渡す。置いてある状態から変わっていれば true */
  bool moved(float x, float y, float z) {
    if (!ready_) { ready_ = true; x_ = x; y_ = y; z_ = z; return false; }
    const float dx = x - x_, dy = y - y_, dz = z - z_;
    x_ += dx * FOLLOW; y_ += dy * FOLLOW; z_ += dz * FOLLOW;  // 基準を少しずつ寄せ、置き直した向きに慣らす
    return std::sqrt(dx * dx + dy * dy + dz * dz) > THRESHOLD;
  }

 private:
  static constexpr float THRESHOLD = 0.08f, FOLLOW = 0.1f;
  bool ready_ = false;
  float x_ = 0, y_ = 0, z_ = 0;
};

}  // namespace mimamori
