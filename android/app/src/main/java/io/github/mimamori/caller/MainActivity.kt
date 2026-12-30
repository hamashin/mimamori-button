package io.github.mimamori.caller

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.role.RoleManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.telecom.TelecomManager
import android.text.InputType
import android.text.format.DateFormat
import android.view.View
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import com.google.zxing.integration.android.IntentIntegrator

/** 今の様子と、足りない準備だけを出す画面 */
class MainActivity : Activity() {
    private val app get() = application as App
    private lateinit var state: TextView
    private lateinit var host: EditText
    private lateinit var details: TextView
    private lateinit var hangUp: View
    private lateinit var dialer: View
    private lateinit var permission: View
    private lateinit var battery: View
    private val refresh = object : Runnable { override fun run() { show(); state.postDelayed(this, 1000) } }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val page = Page(this)
        state = page.text(28f)
        details = page.text()
        hangUp = page.button(R.string.hang_up) { app.line.hangUpAll() }
        dialer = page.button(R.string.prepare_dialer, ::askDialer)
        permission = page.button(R.string.prepare_permission) { requestPermissions(PERMISSIONS, 0) }
        battery = page.button(R.string.prepare_battery, ::askBattery)
        page.text().setText(R.string.setup_title)
        page.button(R.string.setup_scan) {
            IntentIntegrator(this).setDesiredBarcodeFormats(IntentIntegrator.QR_CODE).setPrompt(getString(R.string.setup_scan_prompt))
                .setBeepEnabled(false).setOrientationLocked(false).initiateScan()
        }
        host = page.input(R.string.setup_host, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        app.store.setup?.let { host.setText(it.url.removePrefix("https://")) }
        val key = page.input(R.string.setup_key, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        page.button(R.string.setup_save) {
            if (save(Setup.of(host.text.toString(), key.text.toString()))) key.text.clear()
        }
        WatchService.start(this)
    }

    private fun save(setup: Setup?): Boolean {
        val saved = setup?.let(app.store::save) == true
        Toast.makeText(this, if (saved) R.string.setup_saved else R.string.setup_invalid, Toast.LENGTH_LONG).show()
        return saved
    }

    @Deprecated("Deprecated in Java") // 部品を増やさずに結果を受け取る
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        val scanned = IntentIntegrator.parseActivityResult(requestCode, resultCode, data) ?: return super.onActivityResult(requestCode, resultCode, data)
        val text = scanned.contents ?: return // 読み取らずに戻った
        val setup = Setup.parse(text)
        if (save(setup)) host.setText(setup?.url?.removePrefix("https://"))
    }

    override fun onResume() { super.onResume(); refresh.run() }
    override fun onPause() { state.removeCallbacks(refresh); super.onPause() }

    private fun show() {
        val m = app.monitor
        state.setText(m.condition.text)
        val last = m.lastOk?.let { DateFormat.format("M/d HH:mm:ss", it).toString() } ?: getString(R.string.never)
        details.text = listOfNotNull(
            getString(R.string.last_ok, last),
            m.status?.let { getString(R.string.battery, it.battery, getString(if (it.charging) R.string.charging else R.string.not_charging)) },
            m.status?.let { getString(R.string.signal, getString(if (it.inService) R.string.in_service else R.string.no_service)) },
        ).joinToString("\n")
        hangUp.showIf(m.condition == Condition.CALLING || app.line.busyByHand)
        dialer.showIf(!app.line.isDefault)
        permission.showIf(PERMISSIONS.any { !app.line.allowed(it) })
        battery.showIf(!getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName))
    }

    private fun askDialer() = startActivityForResult(
        if (Build.VERSION.SDK_INT >= 29) getSystemService(RoleManager::class.java).createRequestRoleIntent(RoleManager.ROLE_DIALER)
        else Intent(TelecomManager.ACTION_CHANGE_DEFAULT_DIALER).putExtra(TelecomManager.EXTRA_CHANGE_DEFAULT_DIALER_PACKAGE_NAME, packageName), 0)

    @SuppressLint("BatteryLife") // 緊急の電話のために常に動かす。ストアには出さない
    private fun askBattery() = startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.fromParts("package", packageName, null)))

    private companion object {
        val PERMISSIONS = listOfNotNull(Manifest.permission.CALL_PHONE, Manifest.permission.READ_PHONE_STATE,
            if (Build.VERSION.SDK_INT >= 33) Manifest.permission.POST_NOTIFICATIONS else null).toTypedArray()
    }
}
