package com.example.engine

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import okhttp3.Dispatcher
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import kotlin.math.min

/**
 * Google Drive v3 and Galeri Bear admin sync HTTP client aligned with upload.html.
 *
 * Key properties:
 * - Configured with `maxRequestsPerHost = 8` so all 6 parallel upload lanes run concurrently
 *   (OkHttp's default is 5 per host).
 * - Automatic retry with exponential backoff (`min(60_000, 2_000 * 2^attempt)`) on transient
 *   network/5xx/429/403 rateLimit errors.
 * - Fatal stop on 403 `storageQuotaExceeded` and explicit signal on 401 auth expiration.
 * - Multipart uploads stream directly from cache [File] on disk (never buffered in RAM).
 * - Before retrying any failed POST upload, checks Drive for the filename to prevent duplicates.
 */
class GaleriBearDriveClient(
    val httpClient: OkHttpClient = createDefaultHttpClient(),
    private val sleepFn: suspend (Long) -> Unit = { ms -> delay(ms) },
    private val networkWaitFn: (suspend () -> Boolean)? = null,
    private val driveFilesBaseUrl: String = DEFAULT_DRIVE_FILES_URL,
    private val driveUploadUrl: String = DEFAULT_DRIVE_UPLOAD_URL,
    private val adminFoldersAddUrl: String = DEFAULT_ADMIN_FOLDERS_ADD_URL
) {

    class DriveAuthExpiredException(val code: Int, val detail: String) :
        IOException("Sesi Google Drive ditolak (HTTP $code): $detail")

    class StorageQuotaExceededException(message: String) :
        IOException(message)

    class DriveRequestException(message: String, val httpCode: Int? = null, cause: Throwable? = null) :
        IOException(message, cause)

    private data class RawResponse(
        val code: Int,
        val isSuccessful: Boolean,
        val body: String
    )

    suspend fun driveRequestWithRetry(
        token: String,
        requestBuilder: () -> Request,
        isPost: Boolean = false,
        maxRetries: Int = MAX_NON_POST_RETRIES
    ): JSONObject = withContext(Dispatchers.IO) {
        var attempt = 0
        var networkWaits = 0
        while (attempt <= maxRetries || (!isPost && attempt == 0)) {
            val raw: RawResponse? = try {
                val req = requestBuilder().newBuilder()
                    .header("Authorization", "Bearer $token")
                    .build()
                httpClient.newCall(req).execute().use { resp ->
                    val text = resp.body?.string().orEmpty()
                    RawResponse(resp.code, resp.isSuccessful, text)
                }
            } catch (_: IOException) {
                null
            }

            if (raw != null && raw.isSuccessful) {
                return@withContext if (raw.body.isBlank()) JSONObject() else JSONObject(raw.body)
            }

            if (raw != null && raw.code == 401) {
                throw DriveAuthExpiredException(raw.code, extractDriveErrorMessage(raw.body).ifBlank { "Unauthorized" })
            }

            if (raw != null && raw.code == 403 && STORAGE_QUOTA_REGEX.containsMatchIn(raw.body)) {
                throw StorageQuotaExceededException(
                    "Penyimpanan Google Drive penuh. Kosongkan ruang, lalu unggah lagi."
                )
            }

            val transient = raw == null ||
                raw.code >= 500 ||
                raw.code == 429 ||
                (raw.code == 403 && RATE_LIMIT_REGEX.containsMatchIn(raw.body))

            if (raw == null && networkWaitFn != null && networkWaits < MAX_NETWORK_WAITS) {
                networkWaits++
                val onlineAgain = networkWaitFn()
                if (!onlineAgain) {
                    throw DriveRequestException("Drive gagal: menunggu koneksi internet terlalu lama")
                }
                sleepFn(1_000L)
                if (!isPost) continue
            }

            if (!transient || isPost || attempt >= maxRetries) {
                val msg = if (raw != null) {
                    val why = extractDriveErrorMessage(raw.body)
                    "Drive gagal (HTTP ${raw.code})${if (why.isNotBlank()) ": $why" else ""}"
                } else {
                    "Drive gagal: jaringan"
                }
                throw DriveRequestException(msg, raw?.code)
            }

            val waitMs = computeBackoffMs(attempt)
            attempt++
            sleepFn(waitMs)
        }
        throw DriveRequestException("Drive gagal: batas percobaan terlampaui")
    }

    suspend fun getOrCreateFolder(token: String, name: String, parentId: String?): String {
        val q = "name=${GaleriBearImageEngine.driveQuote(name)} and mimeType='$FOLDER_MIME' and trashed=false" +
            if (parentId != null) " and ${GaleriBearImageEngine.driveQuote(parentId)} in parents" else ""
        val encodedQ = withContext(Dispatchers.IO) { URLEncoder.encode(q, "UTF-8") }
        val listJson = driveRequestWithRetry(
            token = token,
            requestBuilder = {
                Request.Builder()
                    .url("$driveFilesBaseUrl?q=$encodedQ&fields=files(id,name)")
                    .get()
                    .build()
            },
            isPost = false
        )
        val existing = listJson.optJSONArray("files")
        if (existing != null && existing.length() > 0) {
            return existing.getJSONObject(0).getString("id")
        }

        val createBody = JSONObject().apply {
            put("name", name)
            put("mimeType", FOLDER_MIME)
            if (parentId != null) {
                put("parents", JSONArray().put(parentId))
            }
        }.toString()
        val created = driveRequestWithRetry(
            token = token,
            requestBuilder = {
                Request.Builder()
                    .url(driveFilesBaseUrl)
                    .post(createBody.toRequestBody(JSON_MEDIA_TYPE))
                    .build()
            },
            isPost = true
        )
        return created.getString("id")
    }

    suspend fun ensureReaderPermission(token: String, folderId: String, readerEmail: String) {
        if (readerEmail.isBlank()) return
        val existing = driveRequestWithRetry(
            token = token,
            requestBuilder = {
                Request.Builder()
                    .url("$driveFilesBaseUrl/$folderId/permissions?fields=permissions(emailAddress)")
                    .get()
                    .build()
            },
            isPost = false
        )
        val permissions = existing.optJSONArray("permissions")
        if (permissions != null) {
            for (i in 0 until permissions.length()) {
                val email = permissions.getJSONObject(i).optString("emailAddress")
                if (email.equals(readerEmail, ignoreCase = true)) {
                    return
                }
            }
        }
        val body = JSONObject()
            .put("type", "user")
            .put("role", "reader")
            .put("emailAddress", readerEmail)
            .toString()
        driveRequestWithRetry(
            token = token,
            requestBuilder = {
                Request.Builder()
                    .url("$driveFilesBaseUrl/$folderId/permissions?sendNotificationEmail=false")
                    .post(body.toRequestBody(JSON_MEDIA_TYPE))
                    .build()
            },
            isPost = true
        )
    }

    suspend fun listExistingFileNames(token: String, folderId: String): MutableSet<String> {
        val names = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
        var pageToken = ""
        do {
            val q = "${GaleriBearImageEngine.driveQuote(folderId)} in parents and trashed=false"
            val encodedQ = withContext(Dispatchers.IO) { URLEncoder.encode(q, "UTF-8") }
            val pageParam = if (pageToken.isNotBlank()) {
                "&pageToken=${withContext(Dispatchers.IO) { URLEncoder.encode(pageToken, "UTF-8") }}"
            } else {
                ""
            }
            val json = driveRequestWithRetry(
                token = token,
                requestBuilder = {
                    Request.Builder()
                        .url("$driveFilesBaseUrl?q=$encodedQ&pageSize=1000&fields=nextPageToken,files(name)$pageParam")
                        .get()
                        .build()
                },
                isPost = false
            )
            val files = json.optJSONArray("files")
            if (files != null) {
                for (i in 0 until files.length()) {
                    val name = files.getJSONObject(i).optString("name")
                    if (name.isNotBlank()) names.add(name)
                }
            }
            pageToken = json.optString("nextPageToken").orEmpty()
        } while (pageToken.isNotBlank())
        return names
    }

    suspend fun fileExistsInFolder(token: String, parentId: String, fileName: String): Boolean {
        val q = "name=${GaleriBearImageEngine.driveQuote(fileName)} and ${GaleriBearImageEngine.driveQuote(parentId)} in parents and trashed=false"
        val encodedQ = withContext(Dispatchers.IO) { URLEncoder.encode(q, "UTF-8") }
        val json = driveRequestWithRetry(
            token = token,
            requestBuilder = {
                Request.Builder()
                    .url("$driveFilesBaseUrl?q=$encodedQ&fields=files(id)&pageSize=1")
                    .get()
                    .build()
            },
            isPost = false
        )
        val files = json.optJSONArray("files")
        return files != null && files.length() > 0
    }

    suspend fun uploadFileMultipartOnce(
        token: String,
        parentId: String,
        fileName: String,
        cacheFile: File
    ): JSONObject {
        val metadata = JSONObject()
            .put("name", fileName)
            .put("parents", JSONArray().put(parentId))
            .toString()
        return driveRequestWithRetry(
            token = token,
            requestBuilder = {
                val requestBody = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart(
                        "metadata",
                        null,
                        metadata.toRequestBody(JSON_MEDIA_TYPE)
                    )
                    .addFormDataPart(
                        "file",
                        fileName,
                        cacheFile.asRequestBody(JPEG_MEDIA_TYPE)
                    )
                    .build()
                Request.Builder()
                    .url(driveUploadUrl)
                    .post(requestBody)
                    .build()
            },
            isPost = true
        )
    }

    /**
     * Exact match of upload.html `uploadOne`:
     * - Streams [cacheFile] directly from disk.
     * - Retries up to 5 times with exponential backoff (`min(60s, 2s * 2^attempt)`).
     * - Before EVERY retry POST, queries Drive to check if the file already landed
     *   (handles dropped responses without creating duplicates).
     * - Immediately rethrows fatal errors (`StorageQuotaExceededException`, `DriveAuthExpiredException`).
     */
    suspend fun uploadFileWithRetry(
        token: String,
        parentId: String,
        fileName: String,
        cacheFile: File,
        maxRetries: Int = MAX_UPLOAD_RETRIES
    ) {
        var attempt = 0
        while (true) {
            try {
                uploadFileMultipartOnce(token, parentId, fileName, cacheFile)
                return
            } catch (e: StorageQuotaExceededException) {
                throw e
            } catch (e: DriveAuthExpiredException) {
                throw e
            } catch (e: Exception) {
                if (attempt >= maxRetries) throw e
                val waitMs = computeBackoffMs(attempt)
                attempt++
                sleepFn(waitMs)
                // Check if the previous POST actually succeeded even though the response dropped.
                val alreadyInDrive = fileExistsInFolder(token, parentId, fileName)
                if (alreadyInDrive) {
                    return
                }
            }
        }
    }

    suspend fun callFoldersAdd(
        adminToken: String,
        folderLink: String,
        folderDate: String,
        lokasi: String,
        autoWm: Boolean,
        autoAi: Boolean
    ): JSONObject = withContext(Dispatchers.IO) {
        val payload = JSONObject()
            .put("folderLink", folderLink)
            .put("folderDate", folderDate)
            .put("lokasi", lokasi)
            .put("autoWm", autoWm)
            .put("autoAi", autoAi)
            .put("autoSync", true)
            .toString()
        val req = Request.Builder()
            .url(adminFoldersAddUrl)
            .addHeader("Authorization", "Bearer $adminToken")
            .addHeader("Content-Type", "application/json")
            .post(payload.toRequestBody(JSON_MEDIA_TYPE))
            .build()
        httpClient.newCall(req).execute().use { resp ->
            val str = resp.body?.string().orEmpty().ifBlank { "{}" }
            val json = try {
                JSONObject(str)
            } catch (_: Exception) {
                JSONObject()
            }
            if (!resp.isSuccessful || json.optString("status") == "error") {
                throw IOException(json.optString("message", "Gagal sync server (HTTP ${resp.code})"))
            }
            json
        }
    }

    companion object {
        const val DEFAULT_DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files"
        const val DEFAULT_DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart"
        const val DEFAULT_ADMIN_FOLDERS_ADD_URL = "https://galeribear.web.id/api/admin/folders/add"
        const val FOLDER_MIME = "application/vnd.google-apps.folder"
        const val MAX_NON_POST_RETRIES = 6
        const val MAX_UPLOAD_RETRIES = 5
        const val MAX_NETWORK_WAITS = 3
        const val BASE_BACKOFF_MS = 2_000L
        const val MAX_BACKOFF_MS = 60_000L
        const val CONNECT_TIMEOUT_SEC = 20L
        const val IO_TIMEOUT_SEC = 90L

        private val JSON_MEDIA_TYPE = "application/json;charset=utf-8".toMediaType()
        private val JPEG_MEDIA_TYPE = "image/jpeg".toMediaType()
        private val STORAGE_QUOTA_REGEX = Regex("storageQuotaExceeded", RegexOption.IGNORE_CASE)
        private val RATE_LIMIT_REGEX = Regex("rateLimit", RegexOption.IGNORE_CASE)

        fun computeBackoffMs(attempt: Int): Long {
            val shift = attempt.coerceIn(0, 16)
            val delay = BASE_BACKOFF_MS * (1L shl shift)
            return min(MAX_BACKOFF_MS, delay)
        }

        fun extractDriveErrorMessage(body: String): String {
            return try {
                JSONObject(body).optJSONObject("error")?.optString("message").orEmpty()
            } catch (_: Exception) {
                ""
            }
        }

        fun createDefaultHttpClient(): OkHttpClient {
            val dispatcher = Dispatcher().apply {
                maxRequests = 24
                // Default OkHttp maxRequestsPerHost is 5, which would throttle 8 upload lanes.
                maxRequestsPerHost = 12
            }
            return OkHttpClient.Builder()
                .dispatcher(dispatcher)
                .connectTimeout(CONNECT_TIMEOUT_SEC, TimeUnit.SECONDS)
                .readTimeout(IO_TIMEOUT_SEC, TimeUnit.SECONDS)
                .writeTimeout(IO_TIMEOUT_SEC, TimeUnit.SECONDS)
                .build()
        }
    }
}
