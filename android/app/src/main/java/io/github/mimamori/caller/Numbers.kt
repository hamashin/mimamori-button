package io.github.mimamori.caller

import java.text.Normalizer

private val SEPARATORS = Regex("[\\s()‐-―−-]")
private val REFUSED = Regex("^0(?:120|170|180|570|990|800)") // 無料通話、情報料のかかる番号、案内用の番号
private val ALLOWED = Regex("0[5-9]0\\d{8}|0[1-9][1-9]\\d{7}")

/** 自動でかけてよい番号だけを、数字にして返す。コアの normalizeNumber と同じ判定をする */
fun normalizeNumber(value: String): String? {
    val n = Normalizer.normalize(value, Normalizer.Form.NFKC).replace(SEPARATORS, "")
    return n.takeIf { !REFUSED.containsMatchIn(it) && ALLOWED.matches(it) }
}
