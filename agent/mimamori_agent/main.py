"""ホームラボの連携プログラム。コアの監視、読み上げ、バックアップを行う。止まっても LINE の通知には影響しない。

3 つの処理を別々に動かす。コアや Webhook の応答が遅くても、読み上げを遅らせないため。
"""
from __future__ import annotations

import json
import logging
import os
import re
import signal
import sys
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from datetime import datetime, timedelta

from .config import JST, Config, load
from .ringer import Ringer

log = logging.getLogger("mimamori")
HTTP_TIMEOUT = 5
SLOW_TIMEOUT = 60  # バックアップと音声の合成
FAILURES_TO_NOTIFY = 3
CHECK_SAY_SECONDS = 600
BACKUP_RETRY = timedelta(hours=1)
CHECK_TEXT = "緊急です。すぐに確認してください。"
BACKUP_NAME = re.compile(r"mimamori-(\d{8})\.json")


class Failed(Exception):
    """通信の失敗。文には URL や鍵を含めない"""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """転送先に鍵を送ってしまわないように、転送には従わない"""

    def redirect_request(self, *_):
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def request(url: str, token: str | None = None, body: dict | None = None, timeout: float = HTTP_TIMEOUT) -> dict:
    headers = {"content-type": "application/json", "user-agent": "mimamori-agent"}
    if token:
        headers["authorization"] = f"Bearer {token}"
    try:
        req = urllib.request.Request(url, headers=headers, data=None if body is None else json.dumps(body).encode())
        with OPENER.open(req, timeout=timeout) as res:
            raw = res.read()
    except urllib.error.HTTPError as e:
        e.close()
        raise Failed(f"HTTP {e.code}") from None
    except (OSError, ValueError) as e:
        raise Failed(type(e).__name__) from None
    try:
        data = json.loads(raw)
    except ValueError:
        return {}  # Slack の Webhook は "ok" だけを返す
    return data if isinstance(data, dict) else {}


class Watch:
    """続けて失敗したら 1 回だけ知らせ、直ったらそれも知らせる"""

    def __init__(self, notify: Callable[[str], None], down: str, up: str):
        self._notify, self._down, self._up, self._failures = notify, down, up, 0

    def ok(self) -> None:
        if self._failures >= FAILURES_TO_NOTIFY:
            self._notify(self._up)
        self._failures = 0

    def failed(self, reason: str) -> None:
        self._failures += 1
        log.warning("%s (%s、%d 回目)", self._down, reason, self._failures)
        if self._failures == FAILURES_TO_NOTIFY:
            self._notify(f"{self._down} ({reason})")


class Agent:
    def __init__(self, config: Config):
        self._c = config
        self._ringer = Ringer(config.say_interval)
        self._lock = threading.Lock()
        self._notices: list[str] = []
        self._core = Watch(self.notify, "見守りボタンのコアにつながりません。続く間は緊急通知が届かないおそれがあります", "見守りボタンのコアへの接続が復旧しました")
        # 緊急時の失敗と、ふだんの点検の失敗を分けて数える
        self._say = Watch(self.notify, "緊急通知の読み上げに失敗しています。LINE の通知は動いています", "緊急通知の読み上げが復旧しました")
        self._say_check = Watch(self.notify, "読み上げサーバーに異常があります。このままでは緊急時に鳴りません", "読み上げサーバーが復旧しました")
        self._backup_retry_at: datetime | None = None
        self._backup_failed_day = ""

    # ---- コアの確認 ----

    def poll(self) -> None:
        try:
            events = request(f"{self._c.core_url}/v1/agent/open-events", self._c.bearer).get("events")
            if not isinstance(events, list):
                raise Failed("応答の形式が違います")
            try:
                with self._lock:
                    self._ringer.update(events)
            except (KeyError, TypeError):
                raise Failed("応答の形式が違います") from None
        except Failed as e:
            self._core.failed(str(e))  # 返答を確認できるまで、今の読み上げを続ける
            return
        self._core.ok()

    def check_core(self) -> str:
        """導入時に、鍵とつながりを 1 回だけ確かめる。つながれば空、だめなら理由を返す。"""
        try:
            request(f"{self._c.core_url}/v1/agent/open-events", self._c.bearer)
        except Failed as e:
            return str(e)
        return ""

    # ---- 読み上げ ----

    def ring(self, now: float) -> None:
        if not self._c.say_url:
            return
        with self._lock:
            due = self._ringer.due(now)
        for line in due:
            try:
                res = request(f"{self._c.say_url}/api/say", self._c.say_token, {
                    "text": line.text, "source": "mimamori", "urgent": True, "max_age_sec": self._c.say_interval})
                if res.get("id") is None:
                    raise Failed("受け付けられませんでした")
                ok = True
                self._say.ok()
            except Failed as e:
                ok = False
                self._say.failed(str(e))
            with self._lock:
                self._ringer.done(line, now, ok)

    def check_say(self) -> None:
        """音を出さずに、読み上げサーバー、鍵、音声の合成を確かめる"""
        if not self._c.say_url:
            return
        try:
            request(f"{self._c.say_url}/api/prepare", self._c.say_token, {"text": CHECK_TEXT}, SLOW_TIMEOUT)
            self._say_check.ok()
        except Failed as e:
            self._say_check.failed(str(e))

    # ---- 管理者への通知 ----

    def notify(self, text: str) -> None:
        self._notices.append(text)

    def send_notices(self) -> None:
        while self._notices:
            try:
                request(self._c.webhook_url, body={"text": self._notices[0]})
            except Failed as e:
                log.warning("管理者へ知らせられません (%s)。後で送り直します", e)
                return
            self._notices.pop(0)

    # ---- バックアップ ----

    def backup(self, now: datetime) -> None:
        folder = self._c.data_dir / "backups"
        target = folder / f"mimamori-{now:%Y%m%d}.json"
        if now.hour < self._c.backup_hour or target.exists() or (self._backup_retry_at and now < self._backup_retry_at):
            return
        try:
            data = request(f"{self._c.core_url}/v1/agent/backup", self._c.bearer, timeout=SLOW_TIMEOUT)
            if data.get("version") != 1 or not isinstance(data.get("tables"), dict):
                raise Failed("応答の形式が違います")
            folder.mkdir(mode=0o700, parents=True, exist_ok=True)
            tmp = target.with_suffix(".tmp")
            tmp.unlink(missing_ok=True)
            with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
                f.flush()
                os.fsync(f.fileno())
            tmp.replace(target)
        except (Failed, OSError) as e:
            reason = str(e) if isinstance(e, Failed) else type(e).__name__
            log.warning("バックアップに失敗しました (%s)", reason)
            self._backup_retry_at = now + BACKUP_RETRY
            if self._backup_failed_day != target.name:
                self._backup_failed_day = target.name
                self.notify(f"見守りボタンのバックアップに失敗しました ({reason})。1 時間ごとにやり直します")
            return
        oldest = f"{now - timedelta(days=self._c.backup_keep_days):%Y%m%d}"
        for p in folder.iterdir():  # 自分が作った名前のファイルだけを消す
            m = BACKUP_NAME.fullmatch(p.name)
            if m and m[1] < oldest:
                p.unlink()

    # ---- 常駐 ----

    def run(self, stop: threading.Event) -> None:
        def loop(seconds: float, work: Callable[[], None]) -> threading.Thread:
            def body() -> None:
                while not stop.is_set():
                    try:
                        work()
                    except Exception as e:  # 想定外の失敗でも常駐を続ける
                        log.error("処理に失敗しました (%s)", type(e).__name__)
                    stop.wait(seconds)
            t = threading.Thread(target=body, daemon=True)
            t.start()
            return t

        def ring() -> None:
            self.ring(time.monotonic())
            (self._c.data_dir / "alive").touch()

        def chores() -> None:
            self.send_notices()
            self.backup(datetime.now(JST))

        threads = [loop(self._c.poll_seconds, self.poll), loop(1, ring), loop(10, chores), loop(CHECK_SAY_SECONDS, self.check_say)]
        stop.wait()
        for t in threads:
            t.join(HTTP_TIMEOUT)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    stop = threading.Event()
    for s in (signal.SIGTERM, signal.SIGINT):
        signal.signal(s, lambda *_: stop.set())
    config = load(os.environ)
    if "--check" in sys.argv[1:]:
        sys.exit(Agent(config).check_core() or 0)
    log.info("開始しました (読み上げ: %s)", "あり" if config.say_url else "なし")
    Agent(config).run(stop)


if __name__ == "__main__":
    main()
