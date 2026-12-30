// ボタンを押してから返答を受け取るまでの判断。画面・通信・保存には触れないので、パソコンで試験できる
#pragma once
#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <utility>

namespace mimamori {

enum class Screen { Idle, Countdown, Canceled, Sending, Unreachable, Sent, Replied, Closed, DrillReady };
enum class Sound { None, Press, Canceled, Sent, Replied, Unreachable };
enum class SideHint { None, Drill, Wifi };  // 横のボタンを今離すと始まること
enum class Notice { None, NudgeDone, NudgeTooSoon };

struct Event {
  std::string id;
  int64_t pressedEpochMs = 0;  // 時計が合っていなければ 0
  bool drill = false;
};

/** 電源が切れても残る保存先。訓練は保存しない */
struct Store {
  virtual ~Store() = default;
  virtual void save(const Event& e) = 0;
  virtual void clear() = 0;
};

struct Request {
  enum class Kind { Create, Poll, Nudge } kind;
  Event event;
  int64_t elapsedMs;  // 押してからの時間。再起動で分からなくなったら -1
};
struct Reply {
  int status = 0;  // HTTP の番号。つながらなければ 0
  std::string state;
  std::string text;  // 最後の返答。なければ空
};
struct Input {
  int64_t now;  // 起動からの時間 (ミリ秒)
  bool big = false, side = false;
  int64_t epochMs = 0;  // 時計が合っていなければ 0
};

class Flow {
 public:
  Flow(Store& store, std::function<std::string()> newId) : store_(store), newId_(std::move(newId)) {}

  /** 起動時に、送り終えていない通知があれば続きから始める */
  void boot(const std::optional<Event>& saved, int64_t now);
  void tick(const Input& in);

  /** 今行うべき通信。結果を result に渡すまで、次は返さない */
  std::optional<Request> next(int64_t now);
  void result(const Request& req, const Reply& reply, int64_t now);

  Screen screen() const { return screen_; }
  bool drill() const { return screen_ == Screen::DrillReady || (event_ && event_->drill); }
  SideHint sideHint() const { return sideHint_; }
  /** 横のボタンの長押しで、Wi-Fi の設定が求められたら 1 回だけ true */
  bool takeWifiSetup() { return std::exchange(wifiSetup_, false); }
  /** 点検や再起動をしてはいけない間は true */
  bool busy() const { return screen_ != Screen::Idle; }
  int countdown(int64_t now) const;
  const std::string& replyText() const { return replyText_; }
  int64_t pressedEpochMs() const { return event_ ? event_->pressedEpochMs : 0; }
  /** 押した人のそばに危険な相手がいても気づかれないように、通知に関わる音をすべて止める */
  void setSilent(bool silent) { silent_ = silent; }
  Sound takeSound() { const Sound s = std::exchange(sound_, Sound::None); return silent_ ? Sound::None : s; }
  Notice takeNotice() { return std::exchange(notice_, Notice::None); }

 private:
  void show(Screen s, int64_t now) { screen_ = s; shownAt_ = now; }
  void press(const Input& in);
  void start(bool drill, const Input& in);
  void beginSending(int64_t now);
  void finish(int64_t now);
  void sideButton(const Input& in);
  bool waiting() const { return screen_ == Screen::Sending || screen_ == Screen::Unreachable || screen_ == Screen::Sent; }

  Store& store_;
  std::function<std::string()> newId_;
  Screen screen_ = Screen::Idle;
  int64_t shownAt_ = 0, touchedAt_ = 0;
  std::optional<Event> event_;
  int64_t pressedAt_ = -1;  // この起動の中で押した時刻。分からなければ -1
  bool bigWas_ = false, sideWas_ = false, released_ = false, wifiSetup_ = false;
  SideHint sideHint_ = SideHint::None;
  int64_t holdFrom_ = -1, sideFrom_ = -1;
  int64_t sendingFrom_ = 0, requestAt_ = 0;
  int failures_ = 0;
  bool accepted_ = false, inFlight_ = false, nudge_ = false;
  std::string replyText_;
  Sound sound_ = Sound::None;
  bool silent_ = false;
  Notice notice_ = Notice::None;
};

}  // namespace mimamori
