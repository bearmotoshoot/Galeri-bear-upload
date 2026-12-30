package com.example.engine

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class UploadHistoryEntry(
    val timestampMs: Long,
    val dateIso: String,
    val lokasi: String,
    val modeLabel: String,
    val uploaded: Int,
    val skipped: Int,
    val failed: Int,
    val durationMs: Long,
    val avgKbPerSec: Int,
    val status: String // "ok", "partial", "sync_failed", "stopped"
) {
    val formattedDate: String
        get() {
            val parts = dateIso.split("-")
            return if (parts.size == 3) "${parts[2]}/${parts[1]}/${parts[0]}" else dateIso
        }

    fun toJson(): JSONObject = JSONObject()
        .put("timestampMs", timestampMs)
        .put("dateIso", dateIso)
        .put("lokasi", lokasi)
        .put("modeLabel", modeLabel)
        .put("uploaded", uploaded)
        .put("skipped", skipped)
        .put("failed", failed)
        .put("durationMs", durationMs)
        .put("avgKbPerSec", avgKbPerSec)
        .put("status", status)

    companion object {
        fun fromJson(obj: JSONObject): UploadHistoryEntry = UploadHistoryEntry(
            timestampMs = obj.optLong("timestampMs", 0L),
            dateIso = obj.optString("dateIso", ""),
            lokasi = obj.optString("lokasi", ""),
            modeLabel = obj.optString("modeLabel", "SYNC"),
            uploaded = obj.optInt("uploaded", 0),
            skipped = obj.optInt("skipped", 0),
            failed = obj.optInt("failed", 0),
            durationMs = obj.optLong("durationMs", 0L),
            avgKbPerSec = obj.optInt("avgKbPerSec", 0),
            status = obj.optString("status", "ok")
        )
    }
}

/**
 * Stores the 5 most recent upload batches in app-private SharedPreferences
 * (`galeri_bear_prefs`, already excluded from Android Auto Backup).
 */
object UploadHistoryStore {
    const val KEY_UPLOAD_HISTORY = "upload_history"
    const val KEY_LAST_OK_BATCH_SIG = "last_ok_batch_sig"
    const val MAX_ENTRIES = 5

    private fun prefs(context: Context): SharedPreferences =
        context.getSharedPreferences(SecureTokenStore.LEGACY_PREFS_NAME, Context.MODE_PRIVATE)

    fun load(context: Context): List<UploadHistoryEntry> = loadFromPrefs(prefs(context))

    fun loadFromPrefs(prefs: SharedPreferences): List<UploadHistoryEntry> {
        val raw = prefs.getString(KEY_UPLOAD_HISTORY, null).orEmpty()
        if (raw.isBlank()) return emptyList()
        return try {
            val arr = JSONArray(raw)
            val list = ArrayList<UploadHistoryEntry>(arr.length().coerceAtMost(MAX_ENTRIES))
            for (i in 0 until arr.length()) {
                if (list.size >= MAX_ENTRIES) break
                val obj = arr.optJSONObject(i) ?: continue
                list.add(UploadHistoryEntry.fromJson(obj))
            }
            list
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun record(context: Context, entry: UploadHistoryEntry): List<UploadHistoryEntry> =
        recordToPrefs(prefs(context), entry)

    fun recordToPrefs(prefs: SharedPreferences, entry: UploadHistoryEntry): List<UploadHistoryEntry> {
        val updated = buildList {
            add(entry)
            addAll(loadFromPrefs(prefs))
        }.take(MAX_ENTRIES)

        val arr = JSONArray()
        for (item in updated) {
            arr.put(item.toJson())
        }
        prefs.edit().putString(KEY_UPLOAD_HISTORY, arr.toString()).apply()
        return updated
    }

    fun clear(context: Context) {
        clearPrefs(prefs(context))
    }

    fun clearPrefs(prefs: SharedPreferences) {
        prefs.edit().remove(KEY_UPLOAD_HISTORY).apply()
    }

    fun saveLastOkBatchSignature(context: Context, signature: String) {
        prefs(context).edit().putString(KEY_LAST_OK_BATCH_SIG, signature).apply()
    }

    fun getLastOkBatchSignature(context: Context): String? =
        prefs(context).getString(KEY_LAST_OK_BATCH_SIG, null)?.takeIf { it.isNotBlank() }

    fun buildBatchSignature(dateIso: String, lokasi: String, photoNames: List<String>): String {
        val normalized = photoNames.map { it.trim().lowercase(Locale.ROOT) }.sorted()
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        val input = "$dateIso|${lokasi.trim().lowercase(Locale.ROOT)}|${normalized.size}|${normalized.joinToString(",")}"
        val hash = digest.digest(input.toByteArray(Charsets.UTF_8))
        return hash.joinToString("") { "%02x".format(it) }
    }

    fun formatTimestamp(timestampMs: Long): String {
        if (timestampMs <= 0L) return ""
        val formatter = SimpleDateFormat("dd/MM HH:mm", Locale.forLanguageTag("id-ID"))
        return formatter.format(Date(timestampMs))
    }
}
