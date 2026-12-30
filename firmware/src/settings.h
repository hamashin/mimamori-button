// 本体に保存する設定と、送り終えていない通知
#pragma once
#include <optional>
#include "flow.h"
#include "net.h"
#include "wifi_list.h"

class Settings : public mimamori::Store {
 public:
  /** 設定がなければ nullopt */
  std::optional<NetConfig> network() const;
  int volume() const;
  /** USB から受け取った JSON を保存する。誤りがあれば理由を返し、何も変えない */
  const char* apply(const std::string& json);
  /** 鍵などは残し、Wi-Fi だけを入れ替える。渡す先の家で、鍵を持たずに変えられる */
  const char* applyWifi(const std::string& json);
  /** つながることを確かめた Wi-Fi を登録する。keep なら前の登録も残す */
  const char* addWifi(const mimamori::Wifi& wifi, bool keep);

  /** 次の起動で、スマホからの Wi-Fi 設定に入るか */
  bool portal() const;
  void setPortal(bool value);

  void save(const mimamori::Event& event) override;
  void clear() override;
  std::optional<mimamori::Event> pending() const;

  /** 押したときに音を鳴らすか。管理画面で決め、点検のときに受け取る。受け取るまでは鳴らさない */
  bool pressSound() const;
  void setPressSound(bool value);

  bool restarted() const;
  void setRestarted(bool value);
};
