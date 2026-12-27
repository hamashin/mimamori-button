package io.github.mimamori.caller

import android.telecom.Call
import android.telecom.InCallService
import android.content.Intent

/** Android から電話の始まりと終わりを受け取る。標準の電話アプリのときだけ呼ばれる */
class LineService : InCallService() {
    private val app get() = application as App

    override fun onCallAdded(call: Call) {
        if (incoming(call)) {
            // この番号では受けない。折り返しがあったことだけを、次の確認でコアへ伝える
            app.store.incomingAt = System.currentTimeMillis()
            call.reject(false, null)
            return
        }
        if (app.line.added(call)) setMuted(true) // 部屋の音を相手に流さない
        else startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) // 手でかけた電話を切れるようにする
    }

    override fun onCallRemoved(call: Call) = app.line.removed(call)

    @Suppress("DEPRECATION") // details.callDirection は API 29 から。加わった時点で鳴っているのは着信だけ
    private fun incoming(call: Call) = call.state == Call.STATE_RINGING
}
