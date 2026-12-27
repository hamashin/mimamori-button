package io.github.mimamori.caller

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SetupTest {
    private val key = "cal_" + "a".repeat(12) + "." + "b".repeat(43)

    @Test fun `ホスト名と鍵を受け取る`() {
        assertEquals(Setup("https://mimamori.example.com", key), Setup.parse("""{"host":" mimamori.example.com ","bearer":"$key"}"""))
        assertEquals("https://mimamori.example.com", Setup.of("https://mimamori.example.com/", key)?.url)
    }

    @Test fun `暗号化しない通信は、同じ機器の中のコアで試すときだけ受け取る`() {
        assertEquals("http://127.0.0.1:8787", Setup.of("http://127.0.0.1:8787", key)?.url)
        for (bad in listOf("http://192.0.2.1:8787", "http://127.0.0.1.example.com:80", "http://127.0.0.1:80/x")) assertNull(bad, Setup.of(bad, key))
    }

    @Test fun `鍵の種類や形が違えば受け取らない`() {
        for (bad in listOf(key.replace("cal_", "dev_"), key.dropLast(1), "", "$key x")) assertNull(Setup.of("mimamori.example.com", bad))
        for (bad in listOf("", "http://mimamori.example.com", "a b", "mimamori.example.com/x", "user@mimamori.example.com")) assertNull(bad, Setup.of(bad, key))
        assertNull(Setup.parse("こわれた文字"))
    }
}
