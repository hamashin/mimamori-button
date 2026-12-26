import unittest

from mimamori_agent.ringer import Ringer


def ev(id="e1", state="notified", drill=False, reply=None, speech="緊急です。"):
    return {"event_id": id, "number": 1, "state": state, "drill": drill, "speech": speech, "reply_speech": reply}


class RingerTest(unittest.TestCase):
    def setUp(self):
        self.r = Ringer(interval=20)
        self.r.update([])  # 起動直後の 1 回目は済んだものとする

    def say(self, now, ok=True):
        texts = []
        for line in self.r.due(now):
            texts.append(line.text)
            self.r.done(line, now, ok)
        return texts

    def test_返答があるまで間隔をあけて鳴らし続ける(self):
        self.r.update([ev(state="sending")])
        self.assertEqual(self.say(0), ["緊急です。"])
        self.assertEqual(self.say(19), [])
        for i in range(1, 500):
            self.assertEqual(self.say(i * 20), ["緊急です。"])

    def test_返答があれば止めて_内容を一回だけ読む(self):
        self.r.update([ev()])
        self.say(0)
        self.r.update([ev(state="replied", reply="太郎さんが向かいます。")])
        self.assertEqual(self.say(1), ["太郎さんが向かいます。"])
        self.assertEqual(self.say(100), [])

    def test_二人目の返答も読む(self):
        self.r.update([ev()])
        self.r.update([ev(state="replied", reply="A")])
        self.say(1)
        self.r.update([ev(state="replied", reply="B")])
        self.assertEqual(self.say(2), ["B"])

    def test_対応済みになったら黙る(self):
        self.r.update([ev()])
        self.say(0)
        self.r.update([ev(state="closed")])
        self.assertEqual(self.say(100), [])

    def test_一覧から消えたら止める(self):
        self.r.update([ev()])
        self.r.update([])
        self.assertEqual(self.say(100), [])

    def test_訓練は一回だけ読む(self):
        self.r.update([ev(drill=True, speech="訓練です。")])
        self.assertEqual(self.say(0), ["訓練です。"])
        self.assertEqual(self.say(100), [])

    def test_読み上げに失敗したら_間隔を待たずに読み直す(self):
        self.r.update([ev(drill=True)])
        self.assertEqual(self.say(0, ok=False), ["緊急です。"])
        self.assertEqual(self.say(1), [])
        self.assertEqual(self.say(5), ["緊急です。"])

    def test_複数の通知をそれぞれ読む(self):
        self.r.update([ev("a", speech="A"), ev("b", speech="B")])
        self.assertEqual(self.say(0), ["A", "B"])

    def test_確認の合間に押されて返答まで済んだ通知も_一度は知らせる(self):
        self.r.update([ev(state="replied", reply="太郎さんが向かいます。")])
        self.assertEqual(self.say(0), ["緊急です。太郎さんが向かいます。"])
        self.assertEqual(self.say(100), [])

    def test_起動した時点で終わっていた通知は読まない(self):
        r = self.r = Ringer(interval=20)
        r.update([ev("old", state="replied", reply="X"), ev("open")])
        self.assertEqual(self.say(0), ["緊急です。"])
