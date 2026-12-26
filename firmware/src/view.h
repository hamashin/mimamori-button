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
    bool configured = true, drill = false, sideHint = false, checkFailed = false, checked = false;
    int countdown = 0;
    std::string clock, pressedAt, reply, toast;
  };
  /** 内容が変わったときだけ描き直す */
  void draw(const State& s, uint32_t now);
  void play(mimamori::Sound sound);
  /** 音の続きを鳴らす。alarm の間は警報を繰り返す */
  void tick(bool alarm);

 private:
  struct Line { std::string text; int size; };
  void page(uint16_t back, uint16_t fore, const std::vector<Line>& lines, bool drill);
  struct Note { uint16_t hz; uint16_t ms; };
  M5Canvas canvas_{&M5.Display};
  std::string last_;
  uint32_t changedAt_ = 0;
  std::vector<Note> notes_;
};
