package io.github.mimamori.caller

import android.app.Application

/** 部品の置き場。サービスと画面が同じものを使えるように、アプリに 1 つだけ持たせる */
class App : Application() {
    val line by lazy { Line(this) }
    val store by lazy { Store(this) }
    val monitor = Monitor()
}
