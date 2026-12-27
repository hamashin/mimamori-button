package io.github.mimamori.caller

import org.json.JSONException
import org.json.JSONObject

/** コアの場所と、発信スマホの鍵 */
data class Setup(val url: String, val bearer: String) {
    override fun toString() = "Setup($url)" // 鍵を記録に残さない

    companion object {
        private val HOST = Regex("[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?")
        private val LOCAL = Regex("http://127\\.0\\.0\\.1:\\d{1,5}") // 試験用。配布版は AndroidManifest の設定で通信できない
        private val BEARER = Regex("cal_[\\w-]{12}\\.[\\w-]{43}")

        fun of(host: String, bearer: String): Setup? {
            val h = host.trim().removePrefix("https://").removeSuffix("/")
            val b = bearer.trim()
            if (LOCAL.matches(h) && BEARER.matches(b)) return Setup(h, b)
            return if (HOST.matches(h) && BEARER.matches(b)) Setup("https://$h", b) else null
        }

        fun parse(text: String): Setup? =
            try { JSONObject(text).let { of(it.getString("host"), it.getString("bearer")) } } catch (_: JSONException) { null }
    }
}
