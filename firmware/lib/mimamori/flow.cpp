#include "flow.h"

#include <algorithm>

namespace mimamori {
namespace {
constexpr int64_t SECOND = 1000, MINUTE = 60 * SECOND;
constexpr int64_t COUNTDOWN = 10 * SECOND;
constexpr int64_t CANCEL_HOLD = 2 * SECOND;
constexpr int64_t DRILL_HOLD = 3 * SECOND, WIFI_HOLD = 10 * SECOND;
constexpr int64_t DRILL_IDLE = 3 * MINUTE;
constexpr int64_t UNREACHABLE = 60 * SECOND;
constexpr int64_t RETRY_MIN = 2 * SECOND, RETRY_MAX = 30 * SECOND;
constexpr int64_t CANCELED_SHOWN = 4 * SECOND, CLOSED_SHOWN = 30 * SECOND, REPLIED_SHOWN = 30 * MINUTE;

int64_t pollInterval(int64_t age) { return age <= 10 * MINUTE ? 3 * SECOND : age <= 30 * MINUTE ? 15 * SECOND : 60 * SECOND; }
}  // namespace

void Flow::boot(const std::optional<Event>& saved, int64_t now) {
  if (!saved) return;
  event_ = saved;
  pressedAt_ = -1;
  touchedAt_ = now;
  beginSending(now);
}

int Flow::countdown(int64_t now) const {
  return static_cast<int>(std::max<int64_t>(1, (COUNTDOWN - (now - shownAt_) + SECOND - 1) / SECOND));
}

void Flow::tick(const Input& in) {
  const bool pressed = in.big && !bigWas_;
  bigWas_ = in.big;
  if (!in.big) { released_ = true; holdFrom_ = -1; }

  if (pressed) press(in);
  sideButton(in);

  if (screen_ == Screen::Countdown) {
    if (in.big && released_ && holdFrom_ < 0) holdFrom_ = in.now;  // 最初に押したままの分は数えない
    if (holdFrom_ >= 0 && in.now - holdFrom_ >= CANCEL_HOLD) {
      store_.clear();
      event_.reset();
      sound_ = Sound::Canceled;
      show(Screen::Canceled, in.now);
    } else if (in.now - shownAt_ >= COUNTDOWN && holdFrom_ < 0) {
      beginSending(in.now);
    }
  }
  const int64_t shown = in.now - shownAt_;
  if (screen_ == Screen::Sending && in.now - sendingFrom_ >= UNREACHABLE) {
    sound_ = Sound::Unreachable;
    show(Screen::Unreachable, in.now);
  }
  if ((screen_ == Screen::Canceled && shown >= CANCELED_SHOWN) || (screen_ == Screen::Closed && shown >= CLOSED_SHOWN) ||
      (screen_ == Screen::Replied && shown >= REPLIED_SHOWN) ||
      (drill() && screen_ != Screen::Countdown && in.now - touchedAt_ >= DRILL_IDLE)) finish(in.now);
}

void Flow::press(const Input& in) {
  sideFrom_ = -1;  // 緊急の操作を優先する
  touchedAt_ = in.now;
  if (screen_ == Screen::Countdown) return;
  if (screen_ == Screen::DrillReady) return start(true, in);
  if (waiting() && !event_->drill) {
    if (screen_ == Screen::Sent) { nudge_ = true; requestAt_ = in.now; }
    return;
  }
  start(false, in);  // 訓練の送信後に押したときも、本番として始める
}

void Flow::start(bool drill, const Input& in) {
  event_ = Event{newId_(), in.epochMs, drill};
  if (!drill) store_.save(*event_);
  pressedAt_ = in.now;
  released_ = false;
  holdFrom_ = -1;
  nudge_ = false;
  replyText_.clear();
  sound_ = Sound::Press;
  show(Screen::Countdown, in.now);
}

void Flow::beginSending(int64_t now) {
  sendingFrom_ = requestAt_ = now;
  failures_ = 0;
  accepted_ = nudge_ = false;
  show(Screen::Sending, now);
}

void Flow::finish(int64_t now) {
  event_.reset();
  nudge_ = false;
  show(Screen::Idle, now);
}

void Flow::sideButton(const Input& in) {
  const bool pressed = in.side && !sideWas_, released = !in.side && sideWas_;
  sideWas_ = in.side;
  if (pressed) sideFrom_ = in.now;
  const int64_t held = sideFrom_ < 0 ? 0 : in.now - sideFrom_;
  const bool allowed = !waiting() && screen_ != Screen::Countdown && screen_ != Screen::DrillReady;
  // つながらないときこそ Wi-Fi を直したいので、送り直しの間も認める。通知は保存してあり、設定の後に続きから送る
  const bool wifiAllowed = screen_ == Screen::Idle || screen_ == Screen::Unreachable;
  const SideHint action = held >= WIFI_HOLD ? (wifiAllowed ? SideHint::Wifi : SideHint::None) : held >= DRILL_HOLD && allowed ? SideHint::Drill : SideHint::None;
  sideHint_ = in.side ? action : SideHint::None;
  if (!released || sideFrom_ < 0) return;
  sideFrom_ = -1;
  if (screen_ == Screen::DrillReady) {
    finish(in.now);
  } else if (action == SideHint::Wifi) {
    wifiSetup_ = true;
  } else if (action == SideHint::Drill) {
    event_.reset();
    touchedAt_ = in.now;
    show(Screen::DrillReady, in.now);
  }
}

std::optional<Request> Flow::next(int64_t now) {
  if (inFlight_ || !event_ || !(waiting() || screen_ == Screen::Replied) || now < requestAt_) return std::nullopt;
  inFlight_ = true;
  const auto kind = !accepted_ ? Request::Kind::Create : nudge_ ? Request::Kind::Nudge : Request::Kind::Poll;
  return Request{kind, *event_, pressedAt_ < 0 ? -1 : now - pressedAt_};
}

void Flow::result(const Request& req, const Reply& reply, int64_t now) {
  inFlight_ = false;
  if (!event_ || event_->id != req.event.id) return;  // もう終わった通知への応答

  const auto retry = [&] { requestAt_ = now + std::min(RETRY_MAX, RETRY_MIN << std::min(failures_++, 4)); };
  if (req.kind == Request::Kind::Create) {
    if (reply.status == 202) {
      accepted_ = true;
      failures_ = 0;
      requestAt_ = now + SECOND;
    } else if (reply.status == 409) {  // ID が他の端末の通知と重なった
      event_->id = newId_();
      if (!event_->drill) store_.save(*event_);
      retry();
    } else {
      retry();
    }
    return;
  }
  if (req.kind == Request::Kind::Nudge) {
    if (reply.status == 202 || reply.status == 429) notice_ = reply.status == 202 ? Notice::NudgeDone : Notice::NudgeTooSoon;
    const bool answered = reply.status == 202 || reply.status == 429 || reply.status == 404 || reply.status == 409;
    if (answered) { nudge_ = false; failures_ = 0; requestAt_ = now; } else retry();
    return;
  }
  requestAt_ = now + pollInterval(now - sendingFrom_);
  if (nudge_) requestAt_ = now;
  if (reply.status == 404 && screen_ != Screen::Replied) return beginSending(now);
  if (reply.status != 200) return;
  if (reply.state == "replied") {
    if (screen_ != Screen::Replied) {
      if (!event_->drill) store_.clear();
      nudge_ = false;
      show(Screen::Replied, now);
    }
    if (reply.text != replyText_) { replyText_ = reply.text; sound_ = Sound::Replied; }
  } else if (reply.state == "closed") {
    if (!event_->drill) store_.clear();
    show(Screen::Closed, now);
  } else if (reply.state == "notified" && (screen_ == Screen::Sending || screen_ == Screen::Unreachable)) {
    sound_ = Sound::Sent;
    show(Screen::Sent, now);
  }
}

}  // namespace mimamori
