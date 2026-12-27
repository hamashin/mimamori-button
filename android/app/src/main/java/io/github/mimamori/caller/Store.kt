package io.github.mimamori.caller

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * 設定の保存。コアの鍵は、スマホの外へ取り出せない鍵 (Android Keystore) で暗号化する。電話番号は保存しない。
 * 再起動の後、画面ロックを解除する前でも読めるように、機器の保護領域に置く
 */
class Store(context: Context) {
    private val prefs = context.createDeviceProtectedStorageContext().getSharedPreferences("caller", Context.MODE_PRIVATE)

    val setup: Setup? get() {
        val url = prefs.getString(URL, null) ?: return null
        val sealed = prefs.getString(BEARER, null) ?: return null
        return try { Setup(url, open(sealed)) } catch (_: GeneralSecurityException) { null } catch (_: IllegalArgumentException) { null }
    }

    fun save(setup: Setup): Boolean = prefs.edit().putString(URL, setup.url).putString(BEARER, seal(setup.bearer)).commit()

    /** まだコアへ伝えていない着信の時刻 */
    var incomingAt: Long?
        get() = prefs.getLong(INCOMING, 0).takeIf { it > 0 }
        set(value) = prefs.edit().putLong(INCOMING, value ?: 0).apply()

    private fun seal(text: String): String {
        val cipher = Cipher.getInstance(CIPHER).apply { init(Cipher.ENCRYPT_MODE, key()) }
        return Base64.encodeToString(cipher.iv + cipher.doFinal(text.toByteArray()), Base64.NO_WRAP)
    }

    private fun open(sealed: String): String {
        val bytes = Base64.decode(sealed, Base64.NO_WRAP)
        require(bytes.size > IV)
        val cipher = Cipher.getInstance(CIPHER).apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(TAG_BITS, bytes, 0, IV)) }
        return String(cipher.doFinal(bytes, IV, bytes.size - IV))
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(PROVIDER).apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).apply {
            init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
        }.generateKey()
    }

    private companion object {
        const val PROVIDER = "AndroidKeyStore"
        const val ALIAS = "caller"
        const val CIPHER = "AES/GCM/NoPadding"
        const val IV = 12
        const val TAG_BITS = 128
        const val URL = "url"
        const val BEARER = "bearer"
        const val INCOMING = "incoming_at"
    }
}
