"""何をいつ読み上げるかを決める。通信はしない。"""
from __future__ import annotations

from dataclasses import dataclass

RETRY_SECONDS = 5
WAITING = ("sending", "notified")


@dataclass
class Line:
    text: str
    repeat: bool
    next_at: float = 0
    finished: bool = False


class Ringer:
    def __init__(self, interval: float):
        self._interval = interval
        self._lines: dict[str, Line] = {}
        self._seen: dict[str, str | None] = {}  # 通知の ID と、最後に読んだ返答
        self._started = False

    def update(self, events: list[dict]) -> None:
        """コアの一覧に合わせる。一覧から消えた通知は止める。"""
        seen, lines = {}, {}
        for e in events:
            id, reply = e["event_id"], e["reply_speech"]
            known = id in self._seen
            if e["state"] in WAITING:
                lines[id] = self._lines.get(id) or Line(e["speech"], repeat=not e["drill"])
            elif known and reply and reply != self._seen[id]:
                lines[id] = Line(reply, repeat=False)
            elif known and reply and id in self._lines:
                lines[id] = self._lines[id]  # まだ読み終えていない返答
            elif not known and self._started and reply:
                lines[id] = Line(e["speech"] + reply, repeat=False)  # 確認の合間に、押されて返答まで済んだ
            seen[id] = reply
        self._seen, self._lines, self._started = seen, lines, True

    def due(self, now: float) -> list[Line]:
        return [line for line in self._lines.values() if not line.finished and now >= line.next_at]

    def done(self, line: Line, now: float, ok: bool) -> None:
        line.next_at = now + (self._interval if ok else RETRY_SECONDS)
        line.finished = ok and not line.repeat
