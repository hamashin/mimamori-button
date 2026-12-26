import json
import os
import stat
import tempfile
import threading
import time
import unittest
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from mimamori_agent import healthcheck
from mimamori_agent.config import JST, load
from mimamori_agent.main import Agent

BACKUP = {"version": 1, "schema": 2, "exported_at": "x", "tables": {"contacts": []}}
OPEN = {"event_id": "e", "number": 1, "state": "notified", "drill": False, "speech": "緊急です。", "reply_speech": None}


class Fake:
    """コア、読み上げサーバー、管理者用 Webhook の代役"""

    def __init__(self):
        self.calls, self.status, self.delay, self.events = [], {}, {}, []
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def handle_any(self):
                body = self.rfile.read(int(self.headers.get("content-length") or 0))
                fake.calls.append((self.path, self.headers.get("authorization"), json.loads(body) if body else None))
                time.sleep(fake.delay.get(self.path, 0))
                reply = {"/v1/agent/open-events": {"events": fake.events}, "/v1/agent/backup": BACKUP, "/api/say": {"id": 1}}.get(self.path, {})
                self.send_response(fake.status.get(self.path, 200))
                if fake.status.get(self.path) == 302:
                    self.send_header("location", f"{fake.url}/elsewhere")
                self.end_headers()
                self.wfile.write(json.dumps(reply).encode())

            do_GET = do_POST = handle_any

            def log_message(self, *_):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, args=(0.01,), daemon=True).start()

    def bodies(self, path):
        return [b for p, _, b in self.calls if p == path]


class AgentTest(unittest.TestCase):
    def setUp(self):
        self.fake = Fake()
        self.addCleanup(self.fake.server.server_close)
        self.addCleanup(self.fake.server.shutdown)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.env = {
            "AGENT_CORE_URL": self.fake.url, "AGENT_BEARER": "agt_x.key", "ADMIN_WEBHOOK_URL": f"{self.fake.url}/hook",
            "AGENT_SAY_URL": self.fake.url, "AGENT_SAY_TOKEN": "say-token", "AGENT_DATA_DIR": tmp.name,
        }
        self.agent = Agent(load(self.env))

    def notices(self):
        self.agent.send_notices()
        return [b["text"] for b in self.fake.bodies("/hook")]

    def test_緊急の読み上げは_夜間も鳴り_古いものを溜めない(self):
        self.agent.poll()
        self.fake.events = [OPEN]
        self.agent.poll()
        self.agent.ring(0)
        path, auth, body = self.fake.calls[-1]
        self.assertEqual((path, auth), ("/api/say", "Bearer say-token"))
        self.assertEqual(body["text"], "緊急です。")
        self.assertTrue(body["urgent"])
        self.assertEqual(body["max_age_sec"], 20)

    def test_コアにつながらなくなっても鳴らし続け_三回目で一度だけ知らせ_復旧も知らせる(self):
        self.fake.events = [OPEN]
        self.agent.poll()
        self.fake.status["/v1/agent/open-events"] = 503
        for _ in range(2):
            self.agent.poll()
        self.assertEqual(self.notices(), [])
        for _ in range(5):
            self.agent.poll()
        self.assertEqual(len(self.notices()), 1)
        self.assertIn("コア", self.notices()[0])
        self.agent.ring(100)
        self.assertEqual(len(self.fake.bodies("/api/say")), 1)
        self.fake.status.clear()
        self.agent.poll()
        self.assertIn("復旧", self.notices()[-1])

    def test_読み上げに三回失敗したら管理者へ一度だけ知らせる(self):
        self.fake.events = [OPEN]
        self.agent.poll()
        self.fake.status["/api/say"] = 401
        for i in range(6):
            self.agent.ring(i * 20)
        texts = self.notices()
        self.assertEqual(len(texts), 1)
        self.assertIn("読み上げ", texts[0])
        self.assertNotIn("say-token", texts[0])

    def test_転送先に鍵を送らない(self):
        self.fake.status["/v1/agent/open-events"] = 302
        self.agent.poll()
        self.assertEqual([p for p, _, _ in self.fake.calls], ["/v1/agent/open-events"])

    def test_想定外の応答は_失敗として数え_今の読み上げを続ける(self):
        self.fake.events = [OPEN]
        self.agent.poll()
        self.fake.events = [{"event_id": "e"}]
        for _ in range(3):
            self.agent.poll()
        self.assertEqual(len(self.notices()), 1)
        self.agent.ring(0)
        self.assertEqual(len(self.fake.bodies("/api/say")), 1)

    def test_緊急時でなくても_読み上げの不調に気づく(self):
        self.fake.status["/api/prepare"] = 401
        for _ in range(3):
            self.agent.check_say()
        self.assertEqual(len(self.notices()), 1)

    def test_管理者への通知は_届くまで残す(self):
        self.agent.notify("x")
        self.fake.status["/hook"] = 500
        self.agent.send_notices()
        self.fake.status.clear()
        self.agent.send_notices()
        self.agent.send_notices()
        self.assertEqual(len(self.fake.bodies("/hook")), 2)

    def test_バックアップは一日一回_権限600で保存し_古いものだけ消す(self):
        folder = self.dir / "backups"
        folder.mkdir()
        for name in ("mimamori-20200101.json", "memo.txt", "mimamori-20361220.json"):
            (folder / name).write_text("{}")
        now = datetime(2036, 12, 26, 4, 0, tzinfo=JST)
        self.agent.backup(now.replace(hour=3))
        self.assertEqual(self.fake.bodies("/v1/agent/backup"), [])
        self.agent.backup(now)
        self.agent.backup(now)
        self.assertEqual(len(self.fake.bodies("/v1/agent/backup")), 1)
        saved = folder / "mimamori-20361226.json"
        self.assertEqual(json.loads(saved.read_text()), BACKUP)
        self.assertEqual(stat.S_IMODE(os.stat(saved).st_mode), 0o600)
        self.assertEqual(sorted(p.name for p in folder.iterdir()), ["memo.txt", "mimamori-20361220.json", "mimamori-20361226.json"])

    def test_バックアップに失敗したら知らせ_一時間後にやり直す(self):
        self.fake.status["/v1/agent/backup"] = 500
        now = datetime(2036, 12, 26, 4, 0, tzinfo=JST)
        self.agent.backup(now)
        self.agent.backup(now.replace(minute=30))
        self.assertEqual(len(self.fake.bodies("/v1/agent/backup")), 1)
        self.fake.status.clear()
        self.agent.backup(now.replace(hour=5))
        self.assertTrue((self.dir / "backups/mimamori-20361226.json").exists())
        self.assertEqual(len(self.notices()), 1)

    def test_読み上げを設定しなければ_監視とバックアップだけを行う(self):
        agent = Agent(load({**self.env, "AGENT_SAY_URL": ""}))
        self.fake.events = [OPEN]
        agent.poll()
        agent.ring(0)
        agent.check_say()
        self.assertEqual({p for p, _, _ in self.fake.calls}, {"/v1/agent/open-events"})

    def test_コアとバックアップが遅くても_読み上げは遅れない(self):
        self.fake.events = [OPEN]
        agent = Agent(load({**self.env, "AGENT_POLL_SECONDS": "1", "AGENT_SAY_INTERVAL_SECONDS": "1", "AGENT_BACKUP_HOUR": "0"}))
        agent.poll()
        self.fake.delay = {"/v1/agent/open-events": 3, "/v1/agent/backup": 3, "/api/prepare": 3}
        stop = threading.Event()
        t = threading.Thread(target=agent.run, args=(stop,))
        t.start()
        time.sleep(2.6)
        said = len(self.fake.bodies("/api/say"))
        ok, _ = healthcheck.evaluate(self.dir / "alive", time.time())
        stop.set()
        t.join(10)
        self.assertGreaterEqual(said, 2)
        self.assertTrue(ok)
        self.assertFalse(t.is_alive())

    def test_止まっていれば異常とみなす(self):
        self.assertFalse(healthcheck.evaluate(self.dir / "alive", time.time())[0])
        (self.dir / "alive").write_text("")
        self.assertFalse(healthcheck.evaluate(self.dir / "alive", time.time() + 121)[0])

    def test_つながるかを1回だけ確かめ_鍵は示さない(self):
        self.assertEqual(self.agent.check_core(), "")
        self.fake.status["/v1/agent/open-events"] = 401
        reason = self.agent.check_core()
        self.assertIn("401", reason)
        self.assertNotIn("agt_x.key", reason)


class ConfigTest(unittest.TestCase):
    def test_足りない項目を示し_値は示さない(self):
        with self.assertRaises(SystemExit) as e:
            load({"AGENT_BEARER": "agt_secret.key"})
        self.assertIn("ADMIN_WEBHOOK_URL", str(e.exception))
        self.assertNotIn("secret", str(e.exception))

    def test_ホスト名からコアのURLを作る(self):
        c = load({"CORE_HOSTNAME": "m.example.com", "AGENT_BEARER": "a", "ADMIN_WEBHOOK_URL": "https://x"})
        self.assertEqual(c.core_url, "https://m.example.com")
