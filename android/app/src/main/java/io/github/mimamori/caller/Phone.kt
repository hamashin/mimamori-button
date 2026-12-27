package io.github.mimamori.caller

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.BatteryManager
import android.telephony.ServiceState
import android.telephony.SubscriptionManager
import android.telephony.TelephonyManager
import java.net.HttpURLConnection
import java.net.URI

/** 電池と電波の状態 */
class PhoneState(private val app: App) {
    private val battery = app.getSystemService(BatteryManager::class.java)
    private val version = app.packageManager.getPackageInfo(app.packageName, 0).versionName ?: "?"

    fun read() = PhoneStatus(
        battery = battery.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY).coerceIn(0, 100),
        charging = battery.isCharging, inService = inService(), app = version, incomingAt = app.store.incomingAt)

    @SuppressLint("MissingPermission") // 直前に確かめている
    private fun inService(): Boolean {
        if (!app.line.allowed(Manifest.permission.READ_PHONE_STATE)) return false
        val sub = SubscriptionManager.getDefaultVoiceSubscriptionId()
        val telephony = app.getSystemService(TelephonyManager::class.java)
            .let { if (sub == SubscriptionManager.INVALID_SUBSCRIPTION_ID) it else it.createForSubscriptionId(sub) }
        return try { telephony.serviceState?.state == ServiceState.STATE_IN_SERVICE } catch (_: SecurityException) { false }
    }
}

/** 普段は Android が選んだ回線を使い、そこからコアへ届かないときだけモバイル通信を直接使う */
class Routes(context: Context) : AutoCloseable {
    private val manager = context.getSystemService(ConnectivityManager::class.java)
    @Volatile private var cellular: Network? = null
    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) { cellular = network }
        override fun onLost(network: Network) { if (cellular == network) cellular = null }
    }

    init {
        // Wi-Fi の間もモバイル通信を保ち、Wi-Fi が切れた直後でもすぐに使えるようにする
        manager.requestNetwork(NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET).build(), callback)
    }

    fun list(): List<Route> {
        val mobile = cellular
        return listOfNotNull(
            Route { URI(it).toURL().openConnection() as HttpURLConnection },
            if (mobile != null && mobile != manager.activeNetwork) Route { mobile.openConnection(URI(it).toURL()) as HttpURLConnection } else null)
    }

    override fun close() = manager.unregisterNetworkCallback(callback)
}
