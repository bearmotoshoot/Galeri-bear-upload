package com.example.engine

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Encrypts and stores the admin bearer token using Android Keystore (AES-256-GCM)
 * in a dedicated SharedPreferences file excluded from backup and device transfer.
 *
 * Automatically migrates and immediately removes any legacy plaintext `admin_token`
 * found in `galeri_bear_prefs`. Never logs token values or ciphertexts.
 */
class SecureTokenStore(
    context: Context,
    private val cipher: TokenCipher = AndroidKeystoreAesGcmCipher(KEY_ALIAS)
) {
    private val securePrefs = context.applicationContext.getSharedPreferences(
        SECURE_PREFS_NAME,
        Context.MODE_PRIVATE
    )
    private val legacyPrefs = context.applicationContext.getSharedPreferences(
        LEGACY_PREFS_NAME,
        Context.MODE_PRIVATE
    )

    interface TokenCipher {
        fun encrypt(plaintext: String): String
        fun decrypt(payload: String): String
    }

    @Synchronized
    fun getAdminToken(): String {
        val encrypted = securePrefs.getString(KEY_ADMIN_TOKEN_ENC, null)
        if (!encrypted.isNullOrBlank()) {
            return try {
                cipher.decrypt(encrypted)
            } catch (e: Exception) {
                Log.w(TAG, "Stored admin token could not be decrypted (${e.javaClass.simpleName}); clearing.")
                securePrefs.edit().remove(KEY_ADMIN_TOKEN_ENC).commit()
                ""
            }
        }

        // One-time migration from legacy plaintext preference.
        val legacyToken = legacyPrefs.getString(KEY_LEGACY_ADMIN_TOKEN, null)
        if (!legacyToken.isNullOrBlank()) {
            val saved = saveAdminToken(legacyToken)
            legacyPrefs.edit().remove(KEY_LEGACY_ADMIN_TOKEN).commit()
            if (saved) {
                Log.i(TAG, "Migrated admin token to encrypted storage and removed plaintext copy.")
                return legacyToken
            }
            return legacyToken
        }
        return ""
    }

    @Synchronized
    fun saveAdminToken(token: String): Boolean {
        if (token.isBlank()) {
            clearAdminToken()
            return true
        }
        return try {
            val encrypted = cipher.encrypt(token)
            val ok = securePrefs.edit().putString(KEY_ADMIN_TOKEN_ENC, encrypted).commit()
            // Always ensure no stale plaintext copy remains.
            if (legacyPrefs.contains(KEY_LEGACY_ADMIN_TOKEN)) {
                legacyPrefs.edit().remove(KEY_LEGACY_ADMIN_TOKEN).commit()
            }
            ok
        } catch (e: Exception) {
            Log.e(TAG, "Failed to encrypt admin token (${e.javaClass.simpleName}).")
            false
        }
    }

    @Synchronized
    fun clearAdminToken() {
        securePrefs.edit().remove(KEY_ADMIN_TOKEN_ENC).commit()
        if (legacyPrefs.contains(KEY_LEGACY_ADMIN_TOKEN)) {
            legacyPrefs.edit().remove(KEY_LEGACY_ADMIN_TOKEN).commit()
        }
    }

    class AndroidKeystoreAesGcmCipher(
        private val keyAlias: String
    ) : TokenCipher {

        private fun getOrCreateKey(): SecretKey {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val existing = keyStore.getKey(keyAlias, null) as? SecretKey
            if (existing != null) return existing

            val keyGen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
            val spec = KeyGenParameterSpec.Builder(
                keyAlias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build()
            keyGen.init(spec)
            return keyGen.generateKey()
        }

        override fun encrypt(plaintext: String): String {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
            val iv = cipher.iv
            val ciphertext = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
            val ivB64 = Base64.encodeToString(iv, Base64.NO_WRAP)
            val dataB64 = Base64.encodeToString(ciphertext, Base64.NO_WRAP)
            return "$FORMAT_VERSION:$ivB64:$dataB64"
        }

        override fun decrypt(payload: String): String {
            val parts = payload.split(':')
            require(parts.size == 3 && parts[0] == FORMAT_VERSION) { "Invalid encrypted payload format" }
            val iv = Base64.decode(parts[1], Base64.NO_WRAP)
            val ciphertext = Base64.decode(parts[2], Base64.NO_WRAP)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
            return String(cipher.doFinal(ciphertext), StandardCharsets.UTF_8)
        }
    }

    companion object {
        private const val TAG = "GaleriBearSecurity"
        const val SECURE_PREFS_NAME = "galeri_bear_secure_prefs"
        const val LEGACY_PREFS_NAME = "galeri_bear_prefs"
        const val KEY_ADMIN_TOKEN_ENC = "admin_token_enc"
        const val KEY_LEGACY_ADMIN_TOKEN = "admin_token"
        private const val KEY_ALIAS = "galeri_bear_admin_token_key"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
        private const val FORMAT_VERSION = "v1"
    }
}
