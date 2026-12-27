package io.github.mimamori.caller

import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.net.HttpURLConnection
import java.net.URI
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CoreApiTest {
    private val seen = mutableListOf<Triple<String, String?, JSONObject>>()
    private var reply = 200 to "{}"
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/") { x ->
            seen += Triple(x.requestURI.path, x.requestHeaders.getFirst("Authorization"), JSONObject(x.requestBody.reader().readText()))
            val body = reply.second.toByteArray()
            x.sendResponseHeaders(reply.first, body.size.toLong()); x.responseBody.use { it.write(body) }
        }
        start()
    }
    private val direct = Route { URI(it).toURL().openConnection() as HttpURLConnection }
    private val broken = Route { throw java.io.IOException("つながらない") }
    private fun api(vararg routes: Route) = CoreApi("http://127.0.0.1:${server.address.port}", "cal_test", { routes.toList() })
    private val status = PhoneStatus(battery = 80, charging = true, inService = true, app = "1.0", incomingAt = null)

    @After fun stop() = server.stop(0)

    @Test fun `状態を送り、次の発信を受け取る`() {
        reply = 200 to """{"call":{"id":"call_1","number":"09000000001","ring_seconds":30,"talk_seconds":60,"test":true},"poll_seconds":10,"watch_seconds":3}"""
        val r = api(direct).poll(status.copy(incomingAt = 5L)) as Poll.Ok
        assertEquals(CallJob("call_1", "09000000001", 30, 60, true), r.call)
        assertEquals(10 to 3, r.pollSeconds to r.watchSeconds)
        val (path, auth, body) = seen.single()
        assertEquals("/v1/caller/poll", path); assertEquals("Bearer cal_test", auth)
        assertEquals(80, body.getInt("battery")); assertTrue(body.getBoolean("charging")); assertTrue(body.getBoolean("in_service"))
        assertEquals("1.0", body.getString("app")); assertEquals("1970-01-01T00:00:00.005Z", body.getString("incoming_at")) // コアは文字の時刻を受け取る
    }

    @Test fun `発信がなければ null、着信がなければ送らない`() {
        reply = 200 to """{"call":null,"poll_seconds":10,"watch_seconds":3}"""
        assertNull((api(direct).poll(status) as Poll.Ok).call)
        assertTrue(!seen.single().third.has("incoming_at"))
    }

    @Test fun `続けるか、やめるかを受け取る`() {
        reply = 200 to """{"continue":true}"""; assertEquals(Answer.CONTINUE, api(direct).report("call_1", "dialing"))
        reply = 200 to """{"continue":false}"""; assertEquals(Answer.STOP, api(direct).report("call_1", "answered"))
        assertEquals("/v1/caller/calls/call_1" to "answered", seen.last().first to seen.last().third.getString("status"))
        reply = 404 to "{}"; assertEquals(Answer.STOP, api(direct).report("call_1", "dialing"))
        reply = 500 to "{}"; assertEquals(Answer.UNKNOWN, api(direct).report("call_1", "dialing"))
        reply = 429 to "{}"; assertEquals(Answer.UNKNOWN, api(direct).report("call_1", "dialing"))
        reply = 200 to "<html>"; assertEquals(Answer.UNKNOWN, api(direct).report("call_1", "dialing"))
    }

    @Test fun `鍵が違えば、つながらないのとは別に知らせる`() {
        reply = 401 to "{}"; assertEquals(Poll.BadKey, api(direct).poll(status))
        reply = 503 to "{}"; assertEquals(Poll.Offline, api(direct).poll(status))
        assertEquals(Poll.Offline, api(broken).poll(status))
    }

    @Test fun `最初の経路でつながらなければ、次の経路を使う`() {
        reply = 200 to """{"call":null,"poll_seconds":10,"watch_seconds":3}"""
        assertTrue(api(broken, direct).poll(status) is Poll.Ok)
        assertEquals(1, seen.size)
    }

    @Test fun `最初の経路がコアでない相手につながっても、次の経路を使う`() {
        reply = 200 to """{"continue":true}"""
        val portal = Route { URI(it.replace("/v1/", "/login/")).toURL().openConnection() as HttpURLConnection }
        server.createContext("/login") { x -> x.sendResponseHeaders(200, 2); x.responseBody.use { it.write("ok".toByteArray()) } }
        assertEquals(Answer.CONTINUE, api(portal, direct).report("call_1", "dialing"))
    }
}
