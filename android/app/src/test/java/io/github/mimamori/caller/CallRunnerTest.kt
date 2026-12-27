package io.github.mimamori.caller

import java.util.concurrent.CompletableFuture
import java.util.concurrent.Future
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CallRunnerTest {
    private val job = CallJob("call_1", "09000000001", ringSeconds = 30, talkSeconds = 60, test = false)

    /** 決めた時刻に状態が変わる電話。時刻は発信からの秒 */
    private class FakeDialer(val clock: FakeClock, val script: List<Pair<Int, DialState>>, val places: Boolean = true) : Dialer {
        var placedAt: Long? = null
        var hungUpAt: Long? = null
        override fun place(number: String): Boolean { if (places) placedAt = clock.now; return places }
        override fun state(): DialState =
            if (hungUpAt != null) DialState.ENDED else script.last { clock.now - placedAt!! >= it.first * 1000L }.second
        override fun hangUp() { if (hungUpAt == null) hungUpAt = clock.now }
        val hungUpAfter get() = hungUpAt?.let { (it - placedAt!!) / 1000 }
    }

    private class FakeClock : Clock {
        var now = 0L
        override fun millis() = now
        override fun sleep(millis: Long) { now += millis }
    }

    private inner class FakeReports(val clock: FakeClock, val answer: (String, Long) -> Answer) : Reports {
        val sent = mutableListOf<Pair<Long, String>>()
        override fun send(id: String, status: String): Future<Answer> {
            assertEquals(job.id, id)
            sent += clock.now / 1000 to status
            return CompletableFuture.completedFuture(answer(status, clock.now))
        }
        val last get() = sent.last().second
    }

    private fun run(
        script: List<Pair<Int, DialState>>, places: Boolean = true, call: CallJob = job, answer: (String, Long) -> Answer = { _, _ -> Answer.CONTINUE },
    ): Pair<FakeDialer, FakeReports> {
        val clock = FakeClock()
        val dialer = FakeDialer(clock, script, places)
        val reports = FakeReports(clock, answer)
        CallRunner(dialer, reports, clock).run(call, watchSeconds = 3)
        return dialer to reports
    }

    private val ringing = listOf(0 to DialState.CONNECTING, 4 to DialState.RINGING)

    @Test fun `出なければ、呼び出しが始まってから 30 秒で切り、不在と伝える`() {
        val (dialer, reports) = run(ringing)
        assertEquals(34L, dialer.hungUpAfter)
        assertEquals("no_answer", reports.last)
    }

    @Test fun `出たら応答と伝え、60 秒で切って終了と伝える`() {
        val (dialer, reports) = run(ringing + (10 to DialState.ACTIVE))
        assertEquals(70L, dialer.hungUpAfter)
        assertTrue(reports.sent.any { it.second == "answered" && it.first <= 11 })
        assertEquals("ended", reports.last)
    }

    @Test fun `呼び出し中に返答があれば、確認の間隔のうちに切る`() {
        val (dialer, _) = run(ringing) { _, now -> if (now >= 12_000) Answer.STOP else Answer.CONTINUE }
        assertTrue("${dialer.hungUpAfter}", dialer.hungUpAfter!! in 12..15)
    }

    @Test fun `かける直前に返答があれば、かけない`() = assertEquals(null, run(ringing) { _, _ -> Answer.STOP }.first.placedAt)

    @Test fun `かける直前にコアへ確かめられなければ、かけない`() = assertEquals(null, run(ringing) { _, _ -> Answer.UNKNOWN }.first.placedAt)

    @Test fun `かけた後に通信が切れても、決まった時間で終える`() {
        val (dialer, _) = run(ringing) { _, now -> if (now == 0L) Answer.CONTINUE else Answer.UNKNOWN }
        assertEquals(34L, dialer.hungUpAfter)
    }

    @Test fun `返事が返らない間も、決まった時間で切る`() {
        val clock = FakeClock()
        val dialer = FakeDialer(clock, ringing)
        var first = true
        CallRunner(dialer, { _, status ->
            if (first || status == "no_answer") { first = false; CompletableFuture.completedFuture(Answer.CONTINUE) } else CompletableFuture<Answer>()
        }, clock).run(job, watchSeconds = 3)
        assertEquals(34L, dialer.hungUpAfter)
    }

    @Test fun `結果が届かなければ、送り直す`() {
        val (_, reports) = run(ringing) { status, _ -> if (status == "no_answer") Answer.UNKNOWN else Answer.CONTINUE }
        assertEquals(3, reports.sent.count { it.second == "no_answer" })
    }

    @Test fun `話し中や相手が切ったときは不在、発信できないときは失敗と伝える`() {
        assertEquals("no_answer", run(ringing + (8 to DialState.ENDED)).second.last)
        assertEquals("failed", run(ringing + (8 to DialState.FAILED)).second.last)
        assertEquals("failed", run(ringing, places = false).second.last)
    }

    @Test fun `出た後に相手が切ったら、終了と伝える`() =
        assertEquals("ended", run(ringing + (10 to DialState.ACTIVE) + (15 to DialState.ENDED)).second.last)

    @Test fun `呼び出しが始まらなければ、20 秒であきらめる`() {
        val (dialer, reports) = run(listOf(0 to DialState.CONNECTING))
        assertEquals(20L, dialer.hungUpAfter)
        assertEquals("failed", reports.last)
    }

    @Test fun `かけてはいけない番号は、コアに言われてもかけない`() {
        val (dialer, reports) = run(ringing, call = job.copy(number = "110"))
        assertEquals(null, dialer.placedAt)
        assertEquals(listOf("failed"), reports.sent.map { it.second })
        assertFalse(reports.sent.any { it.second == "dialing" })
    }
}
