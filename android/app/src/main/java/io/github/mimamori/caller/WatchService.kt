package io.github.mimamori.caller

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import java.util.concurrent.Executors
import java.util.concurrent.Future
import kotlin.concurrent.thread

/** 常駐して、コアへ発信の指示を取りに行く */
class WatchService : Service() {
    private val app get() = application as App
    private val reporter = Executors.newSingleThreadExecutor()
    private lateinit var wakeLock: PowerManager.WakeLock
    private lateinit var routes: Routes
    private var worker: Thread? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        getSystemService(NotificationManager::class.java)
            .createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.channel), NotificationManager.IMPORTANCE_LOW))
        if (Build.VERSION.SDK_INT >= 34) startForeground(NOTICE, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(NOTICE, notification())
        routes = Routes(this)
        wakeLock = getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "mimamori:watch")
        // 緊急の電話を逃さないため、止まるまで持ち続ける
        @Suppress("WakelockTimeout") wakeLock.acquire()
        worker = thread(name = "watch") { loop() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_STICKY

    override fun onDestroy() {
        worker?.interrupt()
        reporter.shutdown()
        routes.close()
        wakeLock.release()
        super.onDestroy()
    }

    private fun loop() {
        val state = PhoneState(app)
        try {
            while (true) {
                val wait = try { step(state) } catch (e: InterruptedException) { throw e } catch (e: Exception) {
                    Log.e(TAG, "確認に失敗しました", e) // 1 回の失敗で常駐を止めない
                    show(Condition.OFFLINE)
                    RETRY_SECONDS
                }
                Thread.sleep(wait * 1000L)
            }
        } catch (_: InterruptedException) {
        }
    }

    /** 1 回確認し、次までの秒数を返す */
    private fun step(state: PhoneState): Int {
        val status = state.read()
        app.monitor.status = status
        val setup = app.store.setup ?: return show(Condition.NO_SETUP)
        // かけられない間は取りに行かない。15 分続けば、コアが管理者へ途絶えたと知らせる
        if (!app.line.ready) return show(Condition.NOT_READY)
        if (app.line.busyByHand) return show(Condition.MANUAL)
        val api = CoreApi(setup.url, setup.bearer, routes::list)
        return when (val r = api.poll(status)) {
            Poll.Offline -> show(Condition.OFFLINE)
            Poll.BadKey -> show(Condition.BAD_KEY).let { BAD_KEY_SECONDS }
            is Poll.Ok -> {
                app.monitor.lastOk = System.currentTimeMillis()
                if (status.incomingAt != null && app.store.incomingAt == status.incomingAt) app.store.incomingAt = null
                if (r.call == null) { show(Condition.WAITING); return r.pollSeconds.coerceIn(1, 600) }
                show(Condition.CALLING)
                val reports = Reports { id, s -> reporter.submit<Answer> { api.report(id, s) } as Future<Answer> }
                CallRunner(app.line, reports, PhoneClock).run(r.call, r.watchSeconds.coerceIn(1, 30))
                show(Condition.WAITING)
                1
            }
        }
    }

    private fun show(condition: Condition): Int {
        if (app.monitor.condition != condition) {
            app.monitor.condition = condition
            getSystemService(NotificationManager::class.java).notify(NOTICE, notification())
        }
        return RETRY_SECONDS
    }

    private fun notification(): Notification = Notification.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.ic_notice).setOngoing(true).setContentTitle(getString(R.string.app_name)).setContentText(getString(app.monitor.condition.text))
        .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)).build()

    private object PhoneClock : Clock {
        override fun millis() = SystemClock.elapsedRealtime()
        override fun sleep(millis: Long) = Thread.sleep(millis)
    }

    companion object {
        private const val TAG = "mimamori"
        private const val CHANNEL = "watch"
        private const val NOTICE = 1
        private const val RETRY_SECONDS = 10
        private const val BAD_KEY_SECONDS = 60
        fun start(context: Context) { context.startForegroundService(Intent(context, WatchService::class.java)) }
    }
}
