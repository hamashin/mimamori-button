package io.github.mimamori.caller

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** スマホの起動後 (画面ロックの解除前) と、アプリの更新後に、操作なしで始める */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action in STARTS) WatchService.start(context)
    }

    private companion object {
        val STARTS = setOf(Intent.ACTION_LOCKED_BOOT_COMPLETED, Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED)
    }
}
