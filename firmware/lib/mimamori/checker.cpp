#include "checker.h"

namespace mimamori {
namespace {
constexpr int64_t SECOND = 1000, MINUTE = 60 * SECOND;
constexpr int CHECK_MINUTE = 10 * 60;
constexpr int TRIES = 4;  // 最初の 1 回と、再試行 3 回
constexpr int64_t TRY_INTERVAL = 10 * SECOND, RECONNECT_INTERVAL = 5 * MINUTE;
constexpr int ALARM_FROM = 9 * 60, ALARM_UNTIL = 20 * 60;
constexpr int64_t ALARM_LENGTH = 10 * SECOND, ALARM_INTERVAL = 30 * MINUTE;
}  // namespace

bool Checker::due(const Clock& c, bool busy) {
  if (inFlight_ || busy || wantsRestart_ || c.now < nextAt_) return false;
  const bool today = c.day >= 0 && c.day != lastDay_ && c.minute >= CHECK_MINUTE + offset_;
  if (done_ && !today) return false;  // done_ が偽なのは、起動直後と、失敗して確かめ直している間
  return inFlight_ = true;
}

void Checker::result(bool ok, const Clock& c) {
  inFlight_ = false;
  if (ok) {
    done_ = true;
    failed_ = restarted_ = false;
    tries_ = 0;
    if (c.minute >= CHECK_MINUTE + offset_) lastDay_ = c.day;
    return;
  }
  done_ = false;
  nextAt_ = c.now + (failed_ ? RECONNECT_INTERVAL : TRY_INTERVAL);
  if (failed_ || ++tries_ < TRIES) return;
  if (restarted_) {
    failed_ = true;
    nextAt_ = c.now + RECONNECT_INTERVAL;
  } else {
    wantsRestart_ = true;
  }
}

bool Checker::alarm(const Clock& c, bool busy) {
  if (!failed_ || busy || c.day < 0 || c.day == mutedDay_ || c.minute < ALARM_FROM || c.minute >= ALARM_UNTIL) return sounding_ = false;
  if (alarmFrom_ < 0 || c.now - alarmFrom_ >= ALARM_INTERVAL) alarmFrom_ = c.now;
  return sounding_ = c.now - alarmFrom_ < ALARM_LENGTH;
}

bool Checker::filter(bool down, const Clock& c) {
  if (down && !was_ && sounding_) {
    mutedDay_ = c.day;
    sounding_ = false;
    swallow_ = true;
  }
  was_ = down;
  if (!down) swallow_ = false;
  return down && !swallow_;
}

}  // namespace mimamori
