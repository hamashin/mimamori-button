// スマホで Wi-Fi を設定するための、一時的な Wi-Fi と設定ページ。
// 端末の鍵と、保存済みの Wi-Fi の名前・パスワードはページに出さない
#pragma once
#include <DNSServer.h>
#include <WebServer.h>
#include <string>
#include <vector>
#include "wifi_list.h"

class Portal {
 public:
  enum class Step { Preparing, Join, Open, Trying, Failed, Connected };
  struct Choice { mimamori::Wifi wifi; bool keep = false; };

  explicit Portal(int64_t now);
  ~Portal();
  Portal(const Portal&) = delete;
  Portal& operator=(const Portal&) = delete;

  void tick(int64_t now);
  Step step() const { return step_; }
  /** 今の画面に出す QR コードの内容。出さないときは空 */
  std::string qr() const;
  /** つながることを確かめた Wi-Fi。step が Connected のときだけ使う */
  const Choice& choice() const { return choice_; }
  int64_t since() const { return since_; }
  /** しばらく操作がない */
  bool idle(int64_t now) const;

 private:
  void move(Step step, int64_t now) { step_ = step; since_ = now; }
  void open();
  void list();
  void submit();

  WebServer server_{80};
  DNSServer dns_;
  Step step_ = Step::Preparing;
  int64_t since_, touchedAt_, now_;
  std::string ssid_, password_;
  std::vector<std::pair<std::string, bool>> found_;  // 名前と、パスワードが要るか
  Choice choice_;
  bool submitted_ = false;
};
