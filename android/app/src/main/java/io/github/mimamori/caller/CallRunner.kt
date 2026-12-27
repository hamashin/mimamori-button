package io.github.mimamori.caller

import java.util.concurrent.Future

data class CallJob(val id: String, val number: String, val ringSeconds: Int, val talkSeconds: Int, val test: Boolean)

/** コアの返事。UNKNOWN は、つながらず返事を確かめられないとき */
enum class Answer { CONTINUE, STOP, UNKNOWN }

/** ENDED は話し中や相手が切ったとき、FAILED は発信そのものができなかったとき */
enum class DialState { CONNECTING, RINGING, ACTIVE, ENDED, FAILED }

interface Dialer {
    fun place(number: String): Boolean
    fun state(): DialState
    fun hangUp()
}

fun interface Reports { fun send(id: String, status: String): Future<Answer> }

interface Clock {
    fun millis(): Long
    fun sleep(millis: Long)
}

/** コアから渡された 1 件をかける。順番や回数はコアが決め、ここでは決まった時間で終えることだけを守る */
class CallRunner(private val dialer: Dialer, private val reports: Reports, private val clock: Clock) {
    fun run(job: CallJob, watchSeconds: Int) {
        val number = normalizeNumber(job.number) ?: return finish(job, "failed")
        // かける前に必ず確かめる。確かめられなければかけない
        if (reports.send(job.id, "dialing").get() != Answer.CONTINUE) return
        if (!dialer.place(number)) return finish(job, "failed")
        val result = watch(job, watchSeconds * 1000L)
        hangUp()
        if (result != null) finish(job, result)
    }

    /** 終わるまで見守り、伝える結果を返す。コアが止めたときは null */
    private fun watch(job: CallJob, watchMillis: Long): String? {
        val start = clock.millis()
        var ringingAt: Long? = null
        var activeAt: Long? = null
        var askedAt = start
        var asked: Future<Answer>? = null // 返事を待つ間も、時間どおりに切れるようにする
        while (true) {
            val state = dialer.state()
            val now = clock.millis()
            when (state) {
                DialState.CONNECTING -> if (now - start >= CONNECT_LIMIT) return "failed"
                DialState.RINGING -> if (ringingAt == null) ringingAt = now
                DialState.ACTIVE -> if (activeAt == null) { activeAt = now; askedAt = now - watchMillis }
                DialState.ENDED -> return if (activeAt == null) "no_answer" else "ended"
                DialState.FAILED -> return if (activeAt == null) "failed" else "ended"
            }
            if (activeAt != null) { if (now - activeAt >= job.talkSeconds * 1000L) return "ended" }
            else if (ringingAt != null && now - ringingAt >= job.ringSeconds * 1000L) return "no_answer"

            if (asked?.isDone == true) {
                if (asked.get() == Answer.STOP) return null
                asked = null
            }
            if (asked == null && now - askedAt >= watchMillis) {
                askedAt = now
                asked = reports.send(job.id, if (activeAt == null) "dialing" else "answered")
            }
            clock.sleep(STEP)
        }
    }

    private fun hangUp() {
        val limit = clock.millis() + HANG_UP_LIMIT
        while (true) {
            dialer.hangUp()
            if (dialer.state().let { it == DialState.ENDED || it == DialState.FAILED } || clock.millis() >= limit) return
            clock.sleep(STEP)
        }
    }

    private fun finish(job: CallJob, status: String) {
        for (i in 1..RESULT_TRIES) {
            if (reports.send(job.id, status).get() != Answer.UNKNOWN || i == RESULT_TRIES) return
            clock.sleep(RESULT_PAUSE)
        }
    }

    private companion object {
        const val STEP = 250L
        const val CONNECT_LIMIT = 20_000L
        const val HANG_UP_LIMIT = 5_000L
        const val RESULT_TRIES = 3
        const val RESULT_PAUSE = 3_000L
    }
}
