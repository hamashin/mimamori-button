package io.github.mimamori.caller

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.telecom.Call
import android.telecom.DisconnectCause
import android.telecom.PhoneAccount
import android.telecom.TelecomManager

/** 電話回線。自動でかけた 1 件だけを操作し、手でかけた電話には触らない */
class Line(private val context: Context) : Dialer {
    private val telecom = context.getSystemService(TelecomManager::class.java)
    private var expected: String? = null // かけた番号。LineService に届くまでの間、これで見分ける
    private var cancelled: String? = null // 始まる前にやめた番号
    private var auto: Call? = null
    private var ended: DialState? = null
    private val manual = mutableSetOf<Call>()

    val isDefault get() = telecom.defaultDialerPackage == context.packageName
    val ready get() = isDefault && allowed(Manifest.permission.CALL_PHONE) && allowed(Manifest.permission.READ_PHONE_STATE)
    val busyByHand: Boolean @Synchronized get() = manual.isNotEmpty()
    fun allowed(permission: String) = context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    override fun place(number: String): Boolean {
        synchronized(this) {
            if (!ready || manual.isNotEmpty()) return false
            expected = number; cancelled = null; auto = null; ended = null
        }
        return dial(number).also { if (!it) synchronized(this) { expected = null } }
    }

    /** 番号入力の画面からも使う。緊急番号もかけられるように、ここでは番号を選ばない */
    @SuppressLint("MissingPermission") // 権限がなければ SecurityException になる
    fun dial(number: String): Boolean = try {
        val extras = Bundle()
        // SIM が 2 枚で既定が決まっていないと、選ぶ画面で止まってしまう
        val account = telecom.getDefaultOutgoingPhoneAccount(PhoneAccount.SCHEME_TEL) ?: telecom.callCapablePhoneAccounts.firstOrNull()
        if (account != null) extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, account)
        telecom.placeCall(Uri.fromParts(PhoneAccount.SCHEME_TEL, number, null), extras)
        true
    } catch (_: SecurityException) { false }

    @Synchronized override fun state(): DialState = ended ?: when (auto?.currentState) {
        Call.STATE_DIALING -> DialState.RINGING
        Call.STATE_ACTIVE, Call.STATE_HOLDING -> DialState.ACTIVE
        Call.STATE_DISCONNECTED -> endOf(auto!!)
        else -> DialState.CONNECTING
    }

    /** 自動の電話を切る。まだ届いていなければ、届いたときに切る */
    override fun hangUp() {
        val call = synchronized(this) {
            if (auto == null && ended == null) { cancelled = expected; expected = null; ended = DialState.FAILED }
            auto
        }
        call?.disconnect()
    }

    fun hangUpAll() { hangUp(); synchronized(this) { manual.toList() }.forEach { it.disconnect() } }

    /** 新しく始まった電話を受け取り、自動でかけたものなら true */
    @Synchronized fun added(call: Call): Boolean {
        val number = call.details.handle?.schemeSpecificPart
        if (expected != null && number == expected) { expected = null; auto = call; return true }
        if (cancelled != null && number == cancelled) { cancelled = null; call.disconnect(); return true }
        manual += call
        return false
    }

    @Synchronized fun removed(call: Call) {
        if (call == auto) { ended = endOf(call); auto = null }
        manual -= call
    }

    private fun endOf(call: Call): DialState = when (call.details.disconnectCause?.code) {
        DisconnectCause.ERROR, DisconnectCause.RESTRICTED, DisconnectCause.CONNECTION_MANAGER_NOT_SUPPORTED, DisconnectCause.UNKNOWN -> DialState.FAILED
        else -> DialState.ENDED
    }

    @Suppress("DEPRECATION") // details.state は API 31 から
    private val Call.currentState get() = state
}
