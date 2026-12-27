package io.github.mimamori.caller

import android.app.Activity
import android.os.Bundle
import android.text.InputType
import android.widget.Toast

/** 番号を入れて、手で電話をかける画面 */
class DialActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val page = Page(this)
        val number = page.input(R.string.dial_hint, InputType.TYPE_CLASS_PHONE)
        intent.data?.takeIf { it.scheme == "tel" }?.let { number.setText(it.schemeSpecificPart) }
        page.button(R.string.dial_call) {
            val n = number.text.toString().trim()
            if (n.isEmpty()) return@button
            if ((application as App).line.dial(n)) finish() else Toast.makeText(this, R.string.dial_failed, Toast.LENGTH_LONG).show()
        }
    }
}
