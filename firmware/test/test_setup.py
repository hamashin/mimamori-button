import json
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))
import setup  # noqa: E402


class Port:
    def __init__(self, *lines):
        self.lines, self.written = list(lines), b""

    def reset_input_buffer(self):
        pass

    def write(self, data):
        self.written += data

    def readline(self):
        return self.lines.pop(0) if self.lines else b""


class SetupTest(unittest.TestCase):
    def test_入力した内容を一行で送る(self):
        with mock.patch("builtins.input", side_effect=["https://m.example.com/", "親の家", "", ""]), \
                mock.patch("getpass.getpass", side_effect=["dev_x.key", 'pa"ss']), mock.patch("builtins.print"):
            config = setup.ask()
        port = Port(b"boot log\r\n", b"OK\r\n")
        self.assertIsNone(setup.send(port, config))
        line = port.written.decode().strip()
        self.assertTrue(line.startswith("SETUP ") and "\n" not in line)
        self.assertEqual(json.loads(line[6:]), {"url": "https://m.example.com", "bearer": "dev_x.key", "wifi": [{"ssid": "親の家", "password": 'pa"ss'}], "volume": 200})

    def test_WiFiは空のままでよい(self):
        with mock.patch("builtins.input", side_effect=["m.example.com", "", ""]), \
                mock.patch("getpass.getpass", side_effect=["dev_x.key"]), mock.patch("builtins.print") as shown:
            self.assertEqual(setup.ask()["wifi"], [])
        self.assertIn("空のまま", str(shown.call_args_list))

    def test_失敗の理由を返す(self):
        self.assertEqual(setup.send(Port("NG 端末の鍵が違います\n".encode()), {}), "端末の鍵が違います")
        self.assertIn("返事がありません", setup.send(Port(), {}, wait=0.05))

    def test_返事がなければ送り直す(self):
        # つないだ直後の 1 回は届かないことがある。途中で欠けたときは「形式が違います」になる
        port = Port(*[b""] * 3, "NG 形式が違います\n".encode(), b"OK\n")
        with mock.patch("setup.RESEND_SECONDS", 0):
            self.assertIsNone(setup.send(port, {}, wait=1))
        self.assertGreater(port.written.count(b"SETUP "), 1)


if __name__ == "__main__":
    unittest.main()
