package io.github.mimamori.caller

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import java.io.FileNotFoundException
import kotlin.concurrent.thread

/**
 * パソコンの install.sh から、標準入力で設定を受け取る (adb shell content write)。
 * 権限 DUMP を持つシェルだけが使える。鍵を読み出す手段は用意しない。
 */
class SetupProvider : ContentProvider() {
    private val app get() = context!!.applicationContext as App

    override fun onCreate() = true

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (!mode.startsWith("w")) throw FileNotFoundException()
        val (read, write) = ParcelFileDescriptor.createPipe()
        thread {
            val text = ParcelFileDescriptor.AutoCloseInputStream(read).use { String(it.readNBytesCompat(LIMIT)) }
            Setup.parse(text)?.let(app.store::save)
        }
        return write
    }

    /** 動いているかを確かめるための、秘密を含まない様子 */
    override fun query(uri: Uri, p: Array<out String>?, s: String?, a: Array<out String>?, o: String?): Cursor =
        MatrixCursor(arrayOf("setup", "ready", "condition")).apply {
            addRow(arrayOf<Any>(if (app.store.setup != null) 1 else 0, if (app.line.ready) 1 else 0, app.monitor.condition.name))
        }

    override fun getType(uri: Uri): String? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, args: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?) = 0

    private fun java.io.InputStream.readNBytesCompat(limit: Int): ByteArray { // readNBytes は API 33 から
        val out = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(1024)
        while (out.size() < limit) { val n = read(buffer); if (n < 0) break; out.write(buffer, 0, n) }
        return out.toByteArray()
    }

    private companion object { const val LIMIT = 4096 }
}
