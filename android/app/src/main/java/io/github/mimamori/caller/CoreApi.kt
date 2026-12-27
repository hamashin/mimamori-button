package io.github.mimamori.caller

import java.io.IOException
import java.net.HttpURLConnection
import java.time.Instant
import org.json.JSONException
import org.json.JSONObject

data class PhoneStatus(val battery: Int, val charging: Boolean, val inService: Boolean, val app: String, val incomingAt: Long?)

sealed interface Poll {
    data class Ok(val call: CallJob?, val pollSeconds: Int, val watchSeconds: Int) : Poll
    data object BadKey : Poll
    data object Offline : Poll
}

/** コアまでの経路。普段の回線と、それが使えないときのモバイル通信 */
fun interface Route { @Throws(IOException::class) fun open(url: String): HttpURLConnection }

class CoreApi(private val base: String, private val bearer: String, private val routes: () -> List<Route>) {
    private data class Reply(val code: Int, val body: JSONObject?)

    fun poll(s: PhoneStatus): Poll {
        val body = JSONObject().put("battery", s.battery).put("charging", s.charging).put("in_service", s.inService).put("app", s.app)
        if (s.incomingAt != null) body.put("incoming_at", Instant.ofEpochMilli(s.incomingAt).toString())
        val reply = post("/v1/caller/poll", body) ?: return Poll.Offline
        if (reply.code == 401) return Poll.BadKey
        val r = reply.body ?: return Poll.Offline
        return try {
            val call = if (r.isNull("call")) null else r.getJSONObject("call").let {
                CallJob(it.getString("id"), it.getString("number"), it.getInt("ring_seconds"), it.getInt("talk_seconds"), it.getBoolean("test"))
            }
            Poll.Ok(call, r.getInt("poll_seconds"), r.getInt("watch_seconds"))
        } catch (_: JSONException) { Poll.Offline }
    }

    fun report(id: String, status: String): Answer {
        val reply = post("/v1/caller/calls/$id", JSONObject().put("status", status)) ?: return Answer.UNKNOWN
        if (reply.code != 200) return Answer.STOP // コアが知らない発信か、使わない設定になった
        return when (reply.body?.opt("continue")) { true -> Answer.CONTINUE; false -> Answer.STOP; else -> Answer.UNKNOWN }
    }

    /** 経路を順に試し、コアの返事 (JSON か、鍵や発信が無効という応答) が得られたところで終える */
    private fun post(path: String, body: JSONObject): Reply? {
        for (route in routes()) {
            try {
                val c = route.open(base + path)
                try {
                    c.requestMethod = "POST"
                    c.connectTimeout = TIMEOUT; c.readTimeout = TIMEOUT
                    c.instanceFollowRedirects = false
                    c.doOutput = true
                    c.setRequestProperty("Authorization", "Bearer $bearer")
                    c.setRequestProperty("Content-Type", "application/json")
                    c.outputStream.use { it.write(body.toString().toByteArray()) }
                    val code = c.responseCode
                    if (code == 401 || code == 404) return Reply(code, null)
                    if (code == 200) return Reply(code, JSONObject(c.inputStream.bufferedReader().use { it.readText() }))
                } finally { c.disconnect() }
            } catch (_: IOException) {
            } catch (_: JSONException) { // Wi-Fi のログイン画面など、コアでない相手
            }
        }
        return null
    }

    private companion object { const val TIMEOUT = 8_000 }
}
