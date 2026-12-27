package io.github.mimamori.caller

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class NumbersTest {
    private val cases = JSONObject(checkNotNull(javaClass.getResource("/numbers.json")).readText())

    @Test fun `コアと同じ番号を許す`() = cases.getJSONArray("allowed").let { list ->
        for (i in 0 until list.length()) assertEquals(list.getJSONArray(i).getString(1), normalizeNumber(list.getJSONArray(i).getString(0)))
    }

    @Test fun `コアと同じ番号を拒む`() = cases.getJSONArray("refused").let { list ->
        for (i in 0 until list.length()) assertNull(list.getString(i), normalizeNumber(list.getString(i)))
    }
}
