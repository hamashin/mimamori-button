"""コンテナの生存確認。読み上げの処理が動いているかを、更新時刻で確かめる。"""
from __future__ import annotations

import os
import sys
import time
from pathlib import Path

STALE_SECONDS = 120


def evaluate(alive: Path, now: float) -> tuple[bool, str]:
    try:
        age = now - alive.stat().st_mtime
    except OSError:
        return False, "まだ動いていません"
    return (True, "正常") if age <= STALE_SECONDS else (False, f"{age:.0f} 秒間止まっています")


if __name__ == "__main__":
    ok, reason = evaluate(Path(os.environ.get("AGENT_DATA_DIR") or "/data") / "alive", time.time())
    print(reason)
    sys.exit(0 if ok else 1)
