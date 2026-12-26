"""環境変数 (.env) の読み取り。"""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import timedelta, timezone
from pathlib import Path

JST = timezone(timedelta(hours=9))


@dataclass(frozen=True)
class Config:
    core_url: str
    bearer: str
    webhook_url: str
    say_url: str  # 空なら読み上げを使わない
    say_token: str
    data_dir: Path
    poll_seconds: int
    say_interval: int
    backup_hour: int
    backup_keep_days: int


def load(env: Mapping[str, str]) -> Config:
    """問題があれば項目名だけを示して終わる。値は秘密を含むため出さない。"""
    get = lambda key, default="": env.get(key, "").strip() or default  # noqa: E731
    bad = [k for k in ("AGENT_BEARER", "ADMIN_WEBHOOK_URL") if not get(k)]
    host = get("CORE_HOSTNAME")
    core_url = get("AGENT_CORE_URL", f"https://{host}" if host else "")  # AGENT_CORE_URL は試験用
    if not core_url:
        bad.append("CORE_HOSTNAME")
    if get("AGENT_SAY_URL") and not get("AGENT_SAY_TOKEN"):
        bad.append("AGENT_SAY_TOKEN")

    def number(key: str, default: int, low: int, high: int) -> int:
        text = get(key, str(default))
        if text.isascii() and text.isdigit() and low <= int(text) <= high:
            return int(text)
        bad.append(key)
        return default

    config = Config(
        core_url=core_url.rstrip("/"), bearer=get("AGENT_BEARER"), webhook_url=get("ADMIN_WEBHOOK_URL"),
        say_url=get("AGENT_SAY_URL").rstrip("/"), say_token=get("AGENT_SAY_TOKEN"), data_dir=Path(get("AGENT_DATA_DIR", "/data")),
        poll_seconds=number("AGENT_POLL_SECONDS", 10, 1, 600), say_interval=number("AGENT_SAY_INTERVAL_SECONDS", 20, 1, 600),
        backup_hour=number("AGENT_BACKUP_HOUR", 4, 0, 23), backup_keep_days=number("AGENT_BACKUP_KEEP_DAYS", 30, 1, 3650),
    )
    if bad:
        raise SystemExit(f"設定が不足しているか不正です: {', '.join(bad)}")
    return config
