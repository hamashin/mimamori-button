// 画面と音
#pragma once
#include <M5Unified.h>
#include <string>
#include <vector>
#include "flow.h"

class View {
 public:
  void begin(int volume);
  struct State {
    mimamori::Screen screen = mimamori::Screen::Idle;
    bool configured = true, drill = false, checkFailed = false, checked = false;
    mimamori::SideHint sideHint = mimamori::SideHint::None;
    int countdown = 0;
    std::string battery;  // 電池の残りか「充電中」。分からなければ空
    std::string clock, pressedAt, reply, toast;
    std::string qr;                  // あれば、QR コードと案内を出す
    std::vector<std::string> guide;  // Wi-Fi の設定中の案内。あれば、ほかの画面より優先する
  };
  /** 内容が変わったときだけ描き直す */
  void draw(const State& s, uint32_t now);
  /** 暗くした画面を明るくする */
  void wake(uint32_t now) { changedAt_ = now; }
  void play(mimamori::Sound sound);
  /** 音の続きを鳴らす。alarm の間は警報を繰り返す */
  void tick(bool alarm);

 private:
  struct Line { std::string text; int size; };
  void page(uint16_t back, uint16_t fore, const std::vector<Line>& lines, bool drill);
  void qrPage(const std::string& qr, const std::vector<std::string>& guide);
  struct Note { uint16_t hz; uint16_t ms; };
  M5Canvas canvas_{&M5.Display};
  std::string last_;
  uint32_t changedAt_ = 0;
  std::vector<Note> notes_;
};
