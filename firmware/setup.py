#!/usr/bin/env python3
"""USB でつないだ M5 に、Wi-Fi、コアの場所、端末の鍵を書き込む。

  python firmware/setup.py [--port /dev/cu.usbmodem101]

鍵とパスワードは画面に出さず、パソコンにも残さない。
M5 の中では暗号化されない。M5 を手にした人は USB から読み取れるので、なくしたら端末を「使わない」にし、Wi-Fi のパスワードを変える。
"""
from __future__ import annotations

import argparse
import getpass
import json
import sys
import time

WIFI_MAX = 3
WAIT_SECONDS = 15
RESEND_SECONDS = 2
BROKEN = "NG 形式が違います"  # 途中で欠けて届いた


def ask() -> dict:
    host = input("コアのホスト名 (例 mimamori.example.com): ").strip().removeprefix("https://").rstrip("/")
    bearer = getpass.getpass("端末の鍵 (管理画面で発行。入力しても表示されません): ").strip()
    wifi = []
    print(f"Wi-Fi を {WIFI_MAX} 件まで登録できます (2.4GHz だけ)。")
    print("空のままでも進めます。登録済みの Wi-Fi はそのまま残り、1 件もなければ、M5 の画面に出る QR コードからスマホで設定できます。")
    while len(wifi) < WIFI_MAX:
        ssid = input(f"Wi-Fi {len(wifi) + 1} の名前 (終わるときは空のまま Enter): ")
        if not ssid:
            break
        wifi.append({"ssid": ssid, "password": getpass.getpass("  パスワード: ")})
    volume = input("音量 0〜255 (空なら 200): ").strip() or "200"
    if not volume.isdigit():
        sys.exit("音量は数字で入力してください")
    return {"url": f"https://{host}", "bearer": bearer, "wifi": wifi, "volume": int(volume)}


def send(port, config: dict, wait: float = WAIT_SECONDS) -> str | None:
    """書き込めたら None、失敗なら理由を返す。"""
    port.reset_input_buffer()
    data = f"\nSETUP {json.dumps(config, ensure_ascii=False)}\n".encode()
    end, resend_at = time.monotonic() + wait, 0.0
    while time.monotonic() < end:
        if time.monotonic() >= resend_at:  # つないだ直後の 1 回は、M5 に届かないことがある
            port.write(data)
            resend_at = time.monotonic() + RESEND_SECONDS
        line = port.readline().decode(errors="replace").strip()
        if line == "OK":
            return None
        if line.startswith("NG ") and line != BROKEN:
            return line[3:]
    return "M5 から返事がありません。USB ケーブルと、プログラムを書き込んだかを確かめてください"


def find_port() -> str:
    from serial.tools import list_ports
    found = [p.device for p in list_ports.comports() if p.vid == 0x303A]  # Espressif
    if len(found) != 1:
        sys.exit(f"M5 が {len(found)} 台見つかりました。1 台だけつなぐか、--port で指定してください")
    return found[0]


def main() -> None:
    import serial
    parser = argparse.ArgumentParser(description="M5 の初期設定")
    parser.add_argument("--port")
    name = parser.parse_args().port or find_port()
    config = ask()
    with serial.Serial(name, 115200, timeout=0.5) as port:
        error = send(port, config)
    if error:
        sys.exit(f"書き込めませんでした: {error}")
    print("書き込みました。M5 が再起動し、画面に「つながっています」と出れば完了です。QR コードが出たら、スマホのカメラで読み取って Wi-Fi を設定してください。")


if __name__ == "__main__":
    main()
