package com.example.engine

import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * Persists the active upload job metadata to internal app storage (`filesDir/active_upload_job.json`)
 * instead of passing large URI lists through Intent extras (avoids TransactionTooLargeException
 * when uploading 200-2000+ photos).
 *
 * Intentionally excludes admin and Google Drive OAuth tokens.
 */
data class GaleriBearUploadJobManifest(
    val jobId: String = UUID.randomUUID().toString(),
    val dateIso: String,
    val lokasi: String,
    val fullMode: Boolean,
    val skipSync: Boolean = false,
    val serviceAccountEmail: String,
    val photos: List<ManifestPhoto>
) {
    data class ManifestPhoto(
        val uriString: String,
        val name: String,
        val lastModifiedMs: Long
    ) {
        val uri: Uri get() = Uri.parse(uriString)
    }

    fun toJson(): JSONObject {
        val arr = JSONArray()
        for (p in photos) {
            arr.put(
                JSONObject()
                    .put("uri", p.uriString)
                    .put("name", p.name)
                    .put("lastModifiedMs", p.lastModifiedMs)
            )
        }
        return JSONObject()
            .put("jobId", jobId)
            .put("dateIso", dateIso)
            .put("lokasi", lokasi)
            .put("fullMode", fullMode)
            .put("skipSync", skipSync)
            .put("serviceAccountEmail", serviceAccountEmail)
            .put("photos", arr)
    }

    companion object {
        const val FILE_NAME = "active_upload_job.json"

        fun manifestFile(context: Context): File = File(context.filesDir, FILE_NAME)

        fun save(context: Context, manifest: GaleriBearUploadJobManifest): File {
            val target = manifestFile(context)
            val tmp = File(context.filesDir, "$FILE_NAME.tmp")
            tmp.writeText(manifest.toJson().toString(), Charsets.UTF_8)
            if (target.exists()) target.delete()
            if (!tmp.renameTo(target)) {
                target.writeText(manifest.toJson().toString(), Charsets.UTF_8)
                tmp.delete()
            }
            return target
        }

        fun load(context: Context): GaleriBearUploadJobManifest? {
            val file = manifestFile(context)
            if (!file.exists()) return null
            return try {
                fromJson(JSONObject(file.readText(Charsets.UTF_8)))
            } catch (_: Exception) {
                null
            }
        }

        fun clear(context: Context) {
            val file = manifestFile(context)
            if (file.exists()) file.delete()
            val tmp = File(context.filesDir, "$FILE_NAME.tmp")
            if (tmp.exists()) tmp.delete()
        }

        fun fromJson(json: JSONObject): GaleriBearUploadJobManifest {
            val arr = json.optJSONArray("photos") ?: JSONArray()
            val photos = ArrayList<ManifestPhoto>(arr.length())
            for (i in 0 until arr.length()) {
                val item = arr.getJSONObject(i)
                photos.add(
                    ManifestPhoto(
                        uriString = item.getString("uri"),
                        name = item.getString("name"),
                        lastModifiedMs = item.optLong("lastModifiedMs", 0L)
                    )
                )
            }
            return GaleriBearUploadJobManifest(
                jobId = json.optString("jobId").ifBlank { UUID.randomUUID().toString() },
                dateIso = json.getString("dateIso"),
                lokasi = json.getString("lokasi"),
                fullMode = json.optBoolean("fullMode", true),
                skipSync = json.optBoolean("skipSync", false),
                serviceAccountEmail = json.getString("serviceAccountEmail"),
                photos = photos
            )
        }
    }
}
