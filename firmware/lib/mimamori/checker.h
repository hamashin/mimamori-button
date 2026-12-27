// 1 時間ごとの点検と、つながらないときの警報の判断
#pragma once
#include <cstdint>

namespace mimamori {

struct Clock {
  int64_t now;    // 起動からの時間 (ミリ秒)
  int day = -1;   // 日本時間の通し日数。時計が合っていなければ -1
  int minute = -1;  // その日の 0 時からの分
};

class Checker {
 public:
  /** restarted: 直前の点検の失敗で再起動していれば true */
  explicit Checker(bool restarted) : restarted_(restarted) {}

  /** 点検を始めるべきなら true。result を渡すまで、次は true にならない */
  bool due(const Clock& c, bool busy);
  void result(bool ok, const Clock& c);
  /** 再起動して確かめ直すべきなら true。1 回の点検につき 1 回だけ */
  bool wantsRestart() const { return wantsRestart_; }
  bool failed() const { return failed_; }

  /** 警報を鳴らすべきなら true。短い不通で驚かせないように、不通がしばらく続いてから鳴らす */
  bool alarm(const Clock& c, bool busy);
  /** 警報中の押下は音を止めるだけにする。緊急通知に渡すボタンの状態を返す */
  bool filter(bool down, const Clock& c);

 private:
  bool restarted_, inFlight_ = false, wantsRestart_ = false, failed_ = false, swallow_ = false, was_ = false, sounding_ = false;
  int tries_ = 0, mutedDay_ = -1;
  int64_t nextAt_ = 5000, failedAt_ = 0, alarmFrom_ = -1;
};

}  // namespace mimamori
