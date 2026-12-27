package io.github.mimamori.caller

import android.app.Activity
import android.graphics.Insets
import android.os.Build
import android.view.View
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** 画面は数行の文字とボタンだけなので、部品をコードで並べる */
internal class Page(private val activity: Activity) {
    private fun dp(n: Int) = (n * activity.resources.displayMetrics.density).toInt()
    private val column = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20), dp(20), dp(20), dp(20)) }

    init {
        val scroll = ScrollView(activity).apply { addView(column) }
        if (Build.VERSION.SDK_INT >= 30) scroll.setOnApplyWindowInsetsListener { v, w ->
            val i: Insets = w.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
            v.setPadding(i.left, i.top, i.right, i.bottom); w
        }
        activity.setContentView(scroll)
    }

    private fun <T : View> add(view: T): T = view.also {
        column.addView(it, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(12) })
    }
    private val ink = activity.obtainStyledAttributes(intArrayOf(android.R.attr.textColorPrimary)).run { getColorStateList(0).also { recycle() } }
    fun text(size: Float = 18f) = add(TextView(activity).apply { textSize = size; setTextColor(ink) })
    fun input(hintText: Int, type: Int) = add(EditText(activity).apply { hint = activity.getString(hintText); inputType = type; textSize = 18f })
    fun button(label: Int, click: () -> Unit) = add(Button(activity).apply { setText(label); textSize = 18f; minHeight = dp(56); setOnClickListener { click() } })
}

internal fun View.showIf(visible: Boolean) { visibility = if (visible) View.VISIBLE else View.GONE }
