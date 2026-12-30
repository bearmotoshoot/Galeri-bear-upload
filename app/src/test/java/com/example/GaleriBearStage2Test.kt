package com.example

import android.content.Context
import android.util.Base64
import androidx.test.core.app.ApplicationProvider
import com.example.engine.GaleriBearDriveClient
import com.example.engine.GaleriBearNetworkMonitor
import com.example.engine.GaleriBearUploadJobManifest
import com.example.engine.GaleriBearUploadPipeline
import com.example.engine.GaleriBearUploadService
import com.example.engine.SecureTokenStore
import com.example.engine.UploadHistoryEntry
import com.example.engine.UploadHistoryStore
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class GaleriBearStage2Test {

    private class JvmAesGcmCipher : SecureTokenStore.TokenCipher {
        private val key: SecretKey = KeyGenerator.getInstance("AES").apply {
            init(256, SecureRandom())
        }.generateKey()

        override fun encrypt(plaintext: String): String {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val iv = cipher.iv
            val enc = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
            return "v1:${Base64.encodeToString(iv, Base64.NO_WRAP)}:${Base64.encodeToString(enc, Base64.NO_WRAP)}"
        }

        override fun decrypt(payload: String): String {
            val parts = payload.split(':')
            require(parts.size == 3 && parts[0] == "v1")
            val iv = Base64.decode(parts[1], Base64.NO_WRAP)
            val enc = Base64.decode(parts[2], Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            return String(cipher.doFinal(enc), StandardCharsets.UTF_8)
        }
    }

    private fun fakeClient(handler: (okhttp3.Request) -> Response): OkHttpClient {
        return OkHttpClient.Builder()
            .addInterceptor(Interceptor { chain -> handler(chain.request()) })
            .build()
    }

    private fun jsonResponse(request: okhttp3.Request, code: Int, body: String): Response {
        return Response.Builder()
            .request(request)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message(if (code in 200..299) "OK" else "ERR")
            .body(body.toResponseBody("application/json".toMediaType()))
            .build()
    }

    @Test
    fun `secure token store encrypts migrates legacy token and handles corruption`() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val legacyPrefs = ctx.getSharedPreferences(SecureTokenStore.LEGACY_PREFS_NAME, Context.MODE_PRIVATE)
        val securePrefs = ctx.getSharedPreferences(SecureTokenStore.SECURE_PREFS_NAME, Context.MODE_PRIVATE)
        legacyPrefs.edit().clear().commit()
        securePrefs.edit().clear().commit()

        val cipher = JvmAesGcmCipher()
        val store = SecureTokenStore(ctx, cipher)

        // Legacy plaintext token is automatically migrated & deleted.
        legacyPrefs.edit().putString(SecureTokenStore.KEY_LEGACY_ADMIN_TOKEN, "legacy-secret-123").commit()
        val migrated = store.getAdminToken()
        assertEquals("legacy-secret-123", migrated)
        assertFalse(legacyPrefs.contains(SecureTokenStore.KEY_LEGACY_ADMIN_TOKEN))
        val storedEnc = securePrefs.getString(SecureTokenStore.KEY_ADMIN_TOKEN_ENC, null)
        assertNotNull(storedEnc)
        assertNotEquals("legacy-secret-123", storedEnc)
        assertTrue(storedEnc!!.startsWith("v1:"))

        // Save new token overwrites encrypted copy without touching legacy prefs.
        assertTrue(store.saveAdminToken("new-secret-456"))
        assertEquals("new-secret-456", store.getAdminToken())
        assertFalse(legacyPrefs.contains(SecureTokenStore.KEY_LEGACY_ADMIN_TOKEN))

        // Corrupted ciphertext clears itself and returns empty safely.
        securePrefs.edit().putString(SecureTokenStore.KEY_ADMIN_TOKEN_ENC, "v1:broken:ciphertext").commit()
        assertEquals("", store.getAdminToken())
        assertFalse(securePrefs.contains(SecureTokenStore.KEY_ADMIN_TOKEN_ENC))

        // Clear removes token completely.
        store.saveAdminToken("to-clear")
        store.clearAdminToken()
        assertEquals("", store.getAdminToken())
    }

    @Test
    fun `manifest persists 250 photos in filesDir without tokens`() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        GaleriBearUploadJobManifest.clear(ctx)

        val photos = (1..250).map { i ->
            GaleriBearUploadJobManifest.ManifestPhoto(
                uriString = "content://com.example.docs/photo_$i.jpg",
                name = "DSC00$i.JPG",
                lastModifiedMs = 1_700_000_000_000L + i
            )
        }
        val manifest = GaleriBearUploadJobManifest(
            dateIso = "2026-12-31",
            lokasi = "Cijapati",
            fullMode = true,
            serviceAccountEmail = "reader@example.iam.gserviceaccount.com",
            photos = photos
        )
        val file = GaleriBearUploadJobManifest.save(ctx, manifest)
        assertTrue(file.exists())

        val raw = file.readText()
        assertFalse(raw.contains("adminToken"))
        assertFalse(raw.contains("driveToken"))

        val loaded = GaleriBearUploadJobManifest.load(ctx)
        assertNotNull(loaded)
        assertEquals(250, loaded!!.photos.size)
        assertEquals("Cijapati", loaded.lokasi)
        assertEquals("DSC00250.JPG", loaded.photos.last().name)

        GaleriBearUploadJobManifest.clear(ctx)
        assertNull(GaleriBearUploadJobManifest.load(ctx))
    }

    @Test
    fun `backup rules exclude encrypted prefs manifest and queue cache`() {
        val backupXml = File("src/main/res/xml/backup_rules.xml").readText()
        val extractionXml = File("src/main/res/xml/data_extraction_rules.xml").readText()

        listOf(
            "galeri_bear_secure_prefs.xml",
            "galeri_bear_prefs.xml",
            "active_upload_job.json",
            "gb_upload_queue"
        ).forEach { entry ->
            assertTrue("backup_rules.xml missing $entry", backupXml.contains(entry))
            assertTrue("data_extraction_rules.xml missing $entry", extractionXml.contains(entry))
        }
    }

    @Test
    fun `default http client allows at least 8 parallel requests per host`() {
        val client = GaleriBearDriveClient.createDefaultHttpClient()
        assertTrue(client.dispatcher.maxRequestsPerHost >= GaleriBearUploadPipeline.DEFAULT_UP_LANES)
        assertTrue(client.dispatcher.maxRequests >= GaleriBearUploadPipeline.DEFAULT_UP_LANES)
    }

    @Test
    fun `backoff grows exponentially and caps at 60 seconds`() {
        assertEquals(2_000L, GaleriBearDriveClient.computeBackoffMs(0))
        assertEquals(4_000L, GaleriBearDriveClient.computeBackoffMs(1))
        assertEquals(8_000L, GaleriBearDriveClient.computeBackoffMs(2))
        assertEquals(16_000L, GaleriBearDriveClient.computeBackoffMs(3))
        assertEquals(32_000L, GaleriBearDriveClient.computeBackoffMs(4))
        assertEquals(60_000L, GaleriBearDriveClient.computeBackoffMs(5))
        assertEquals(60_000L, GaleriBearDriveClient.computeBackoffMs(10))
    }

    @Test
    fun `drive request retries transient errors then succeeds`() = runBlocking {
        val attempts = AtomicInteger(0)
        val sleeps = mutableListOf<Long>()
        val client = GaleriBearDriveClient(
            httpClient = fakeClient { req ->
                when (attempts.incrementAndGet()) {
                    1 -> jsonResponse(req, 503, """{"error":{"message":"backendError"}}""")
                    2 -> jsonResponse(req, 429, """{"error":{"message":"tooManyRequests"}}""")
                    3 -> jsonResponse(req, 403, """{"error":{"message":"userRateLimitExceeded"}}""")
                    else -> jsonResponse(req, 200, """{"files":[{"id":"ok"}]}""")
                }
            },
            sleepFn = { ms -> sleeps.add(ms) }
        )

        val result = client.driveRequestWithRetry(
            token = "tok",
            requestBuilder = { okhttp3.Request.Builder().url("https://example.test/files").get().build() }
        )
        assertEquals("ok", result.getJSONArray("files").getJSONObject(0).getString("id"))
        assertEquals(4, attempts.get())
        assertEquals(listOf(2_000L, 4_000L, 8_000L), sleeps)
    }

    @Test
    fun `storage quota exceeded fails immediately without retry`() = runBlocking {
        val attempts = AtomicInteger(0)
        val sleeps = mutableListOf<Long>()
        val client = GaleriBearDriveClient(
            httpClient = fakeClient { req ->
                attempts.incrementAndGet()
                jsonResponse(req, 403, """{"error":{"message":"storageQuotaExceeded"}}""")
            },
            sleepFn = { ms -> sleeps.add(ms) }
        )

        var caught: GaleriBearDriveClient.StorageQuotaExceededException? = null
        try {
            client.driveRequestWithRetry(
                token = "tok",
                requestBuilder = { okhttp3.Request.Builder().url("https://example.test/files").get().build() }
            )
        } catch (e: GaleriBearDriveClient.StorageQuotaExceededException) {
            caught = e
        }
        assertNotNull(caught)
        assertEquals(1, attempts.get())
        assertTrue(sleeps.isEmpty())
    }

    @Test
    fun `upload retries check drive first and skip second post when already landed`() = runBlocking {
        val postCount = AtomicInteger(0)
        val checkCount = AtomicInteger(0)
        val sleeps = mutableListOf<Long>()
        val tmpFile = File.createTempFile("gb_test_up_", ".jpg").apply {
            writeBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x01, 0x02, 0xFF.toByte(), 0xD9.toByte()))
        }
        try {
            var observedUploadBodyBytes = 0L
            val client = GaleriBearDriveClient(
                httpClient = fakeClient { req ->
                    if (req.method == "POST") {
                        postCount.incrementAndGet()
                        val buf = Buffer()
                        req.body?.writeTo(buf)
                        observedUploadBodyBytes = buf.size
                        // Simulate dropped response after server already stored the file.
                        throw IOException("connection reset")
                    } else {
                        checkCount.incrementAndGet()
                        jsonResponse(req, 200, """{"files":[{"id":"already-there"}]}""")
                    }
                },
                sleepFn = { ms -> sleeps.add(ms) },
                driveFilesBaseUrl = "https://example.test/drive/v3/files",
                driveUploadUrl = "https://example.test/upload/drive/v3/files?uploadType=multipart"
            )

            client.uploadFileWithRetry("tok", "parent123", "DSC0001_20261231.jpg", tmpFile)
            assertEquals(1, postCount.get())
            assertEquals(1, checkCount.get())
            assertEquals(listOf(2_000L), sleeps)
            assertTrue(observedUploadBodyBytes > tmpFile.length())
        } finally {
            tmpFile.delete()
        }
    }

    @Test
    fun `upload retries second post when drive check says file is missing`() = runBlocking {
        val postCount = AtomicInteger(0)
        val checkCount = AtomicInteger(0)
        val tmpFile = File.createTempFile("gb_test_up2_", ".jpg").apply {
            writeBytes(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xD9.toByte()))
        }
        try {
            val client = GaleriBearDriveClient(
                httpClient = fakeClient { req ->
                    if (req.method == "POST") {
                        if (postCount.incrementAndGet() == 1) {
                            jsonResponse(req, 500, """{"error":{"message":"internal"}}""")
                        } else {
                            jsonResponse(req, 200, """{"id":"new-file"}""")
                        }
                    } else {
                        checkCount.incrementAndGet()
                        jsonResponse(req, 200, """{"files":[]}""")
                    }
                },
                sleepFn = { },
                driveFilesBaseUrl = "https://example.test/drive/v3/files",
                driveUploadUrl = "https://example.test/upload/drive/v3/files?uploadType=multipart"
            )

            client.uploadFileWithRetry("tok", "parent123", "DSC0002_20261231.jpg", tmpFile)
            assertEquals(2, postCount.get())
            assertEquals(1, checkCount.get())
        } finally {
            tmpFile.delete()
        }
    }

    @Test
    fun `pipeline runs 6 upload lanes concurrently uses disk queue and cleans all cache files`() = runBlocking {
        val queueDir = File.createTempFile("gb_queue_dir_", "").apply {
            delete()
            mkdirs()
        }
        try {
            // Seed a stale file that must be wiped before starting.
            File(queueDir, "stale_leftover.jpg").writeBytes(byteArrayOf(1, 2, 3))

            val pipeline = GaleriBearUploadPipeline(
                queueDir = queueDir,
                queueCapacity = 5,
                compLanes = 2,
                upLanes = 6
            )

            val photos = (1..24).map { i ->
                GaleriBearUploadPipeline.InputPhoto(origName = "IMG_$i.JPG", lastModifiedMs = i.toLong())
            }
            val activeUploads = AtomicInteger(0)
            val peakUploads = AtomicInteger(0)
            val peakDiskFiles = AtomicInteger(0)

            val result = pipeline.execute(
                photos = photos,
                prepareAndCompress = { idx, photo ->
                    when (idx) {
                        3 -> null // simulate skipped duplicate
                        7 -> throw IllegalStateException("corrupt test photo") // triggers hemat fallback
                        else -> GaleriBearUploadPipeline.CompressedOutput(
                            uploadFileName = "${photo.origName.removeSuffix(".JPG")}_123.jpg",
                            bytes = ByteArray(1024) { idx.toByte() }
                        )
                    }
                },
                uploadItem = { _, cacheFile ->
                    assertTrue("Cache file must exist on disk during upload", cacheFile.exists())
                    val countNow = queueDir.listFiles()?.size ?: 0
                    peakDiskFiles.updateAndGet { prev -> maxOf(prev, countNow) }

                    val cur = activeUploads.incrementAndGet()
                    peakUploads.updateAndGet { prev -> maxOf(prev, cur) }
                    try {
                        delay(40)
                    } finally {
                        activeUploads.decrementAndGet()
                    }
                },
                onProgress = { }
            )

            assertNull(result.fatalError)
            assertEquals(24, result.total)
            assertEquals(22, result.uploaded)
            assertEquals(1, result.skipped)
            assertEquals(1, result.failed)
            assertEquals(listOf(7), result.failedIndices)
            assertEquals("Expected all 6 upload lanes to be utilized concurrently", 6, peakUploads.get())
            assertTrue("Queue dir should never contain more than capacity + active in-flight items", peakDiskFiles.get() <= 13)
            assertEquals("All cache files must be deleted after completion", 0, queueDir.listFiles()?.size ?: 0)
        } finally {
            queueDir.deleteRecursively()
        }
    }

    @Test
    fun `pipeline fatal quota error stops lanes and deletes all remaining cache files`() = runBlocking {
        val queueDir = File.createTempFile("gb_queue_fatal_", "").apply {
            delete()
            mkdirs()
        }
        try {
            val pipeline = GaleriBearUploadPipeline(
                queueDir = queueDir,
                queueCapacity = 10,
                compLanes = 2,
                upLanes = 6
            )
            val photos = (1..30).map { i ->
                GaleriBearUploadPipeline.InputPhoto(origName = "IMG_$i.JPG", lastModifiedMs = i.toLong())
            }
            val uploadCalls = AtomicInteger(0)

            val result = pipeline.execute(
                photos = photos,
                prepareAndCompress = { idx, photo ->
                    GaleriBearUploadPipeline.CompressedOutput(
                        uploadFileName = "${photo.origName}.jpg",
                        bytes = ByteArray(256) { idx.toByte() }
                    )
                },
                uploadItem = { _, _ ->
                    if (uploadCalls.incrementAndGet() == 2) {
                        throw GaleriBearDriveClient.StorageQuotaExceededException("Drive penuh")
                    }
                    delay(20)
                },
                onProgress = { }
            )

            assertTrue(result.fatalError is GaleriBearDriveClient.StorageQuotaExceededException)
            assertEquals("All queued cache files must be cleaned up on fatal error", 0, queueDir.listFiles()?.size ?: 0)
        } finally {
            queueDir.deleteRecursively()
        }
    }

    @Test
    fun `pipeline records consumer upload failures in failedIndices`() = runBlocking {
        val queueDir = File.createTempFile("gb_queue_consumer_fail_", "").apply {
            delete()
            mkdirs()
        }
        try {
            val pipeline = GaleriBearUploadPipeline(
                queueDir = queueDir,
                queueCapacity = 8,
                compLanes = 2,
                upLanes = 4
            )
            val photos = (0 until 6).map { i ->
                GaleriBearUploadPipeline.InputPhoto(origName = "IMG_$i.JPG", lastModifiedMs = i.toLong())
            }
            val result = pipeline.execute(
                photos = photos,
                prepareAndCompress = { idx, photo ->
                    GaleriBearUploadPipeline.CompressedOutput(
                        uploadFileName = photo.origName,
                        bytes = ByteArray(128) { idx.toByte() }
                    )
                },
                uploadItem = { fileName, _ ->
                    if (fileName == "IMG_2.JPG" || fileName == "IMG_4.JPG") {
                        throw IOException("simulated timeout for $fileName")
                    }
                },
                onProgress = { }
            )
            assertNull(result.fatalError)
            assertEquals(4, result.uploaded)
            assertEquals(2, result.failed)
            assertEquals(listOf(2, 4), result.failedIndices)
            assertEquals(0, queueDir.listFiles()?.size ?: 0)
        } finally {
            queueDir.deleteRecursively()
        }
    }

    @Test
    fun `service formats speed duration and eta accurately`() {
        assertEquals("0 KB/d", GaleriBearUploadService.formatSpeed(0.0))
        assertEquals("450 KB/d", GaleriBearUploadService.formatSpeed(450.8))
        assertEquals("1.0 MB/d", GaleriBearUploadService.formatSpeed(1024.0))
        assertEquals("1.5 MB/d", GaleriBearUploadService.formatSpeed(1536.0))

        assertEquals("0d", GaleriBearUploadService.formatDuration(0L))
        assertEquals("45d", GaleriBearUploadService.formatDuration(45_000L))
        assertEquals("2m 5d", GaleriBearUploadService.formatDuration(125_000L))
        assertEquals("1j 15m", GaleriBearUploadService.formatDuration((75 * 60 + 20) * 1000L))

        assertEquals("", GaleriBearUploadService.formatEta(5_000L, done = 0, remaining = 10))
        assertEquals("", GaleriBearUploadService.formatEta(5_000L, done = 10, remaining = 0))
        assertEquals("", GaleriBearUploadService.formatEta(500L, done = 2, remaining = 10))
        assertEquals("20d", GaleriBearUploadService.formatEta(10_000L, done = 5, remaining = 10))
        assertEquals("2m 0d", GaleriBearUploadService.formatEta(60_000L, done = 50, remaining = 100))
    }

    @Test
    fun `manifest preserves skipSync and defaults missing legacy skipSync to false`() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        GaleriBearUploadJobManifest.clear(ctx)

        val manifest = GaleriBearUploadJobManifest(
            dateIso = "2026-12-31",
            lokasi = "Cijapati",
            fullMode = false,
            skipSync = true,
            serviceAccountEmail = "reader@example.iam.gserviceaccount.com",
            photos = listOf(
                GaleriBearUploadJobManifest.ManifestPhoto(
                    uriString = "content://com.example.docs/DSC0001.JPG",
                    name = "DSC0001.JPG",
                    lastModifiedMs = 1_700_000_000_000L
                )
            )
        )
        GaleriBearUploadJobManifest.save(ctx, manifest)
        val loaded = GaleriBearUploadJobManifest.load(ctx)
        assertNotNull(loaded)
        assertTrue(loaded!!.skipSync)
        assertFalse(loaded.fullMode)

        // Simulate legacy JSON written before skipSync existed.
        val legacyJson = """
            {
              "jobId": "legacy-1",
              "dateIso": "2026-12-30",
              "lokasi": "Lembang",
              "fullMode": true,
              "serviceAccountEmail": "reader@example.iam.gserviceaccount.com",
              "photos": [
                {"uri": "content://com.example.docs/DSC0002.JPG", "name": "DSC0002.JPG", "lastModifiedMs": 123}
              ]
            }
        """.trimIndent()
        File(ctx.filesDir, GaleriBearUploadJobManifest.FILE_NAME).writeText(legacyJson)
        val legacyLoaded = GaleriBearUploadJobManifest.load(ctx)
        assertNotNull(legacyLoaded)
        assertFalse(legacyLoaded!!.skipSync)
        assertTrue(legacyLoaded.fullMode)

        GaleriBearUploadJobManifest.clear(ctx)
    }

    @Test
    fun `upload history keeps newest 5 entries and supports clear`() {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        UploadHistoryStore.clear(ctx)
        assertTrue(UploadHistoryStore.load(ctx).isEmpty())

        for (i in 1..7) {
            UploadHistoryStore.record(
                ctx,
                UploadHistoryEntry(
                    timestampMs = 1_700_000_000_000L + i * 60_000L,
                    dateIso = "2026-12-0$i",
                    lokasi = "Lokasi $i",
                    modeLabel = if (i % 2 == 0) "SYNC" else "UPLOAD SAJA",
                    uploaded = i * 10,
                    skipped = 1,
                    failed = 0,
                    durationMs = i * 10_000L,
                    avgKbPerSec = 350,
                    status = "ok"
                )
            )
        }

        val loaded = UploadHistoryStore.load(ctx)
        assertEquals(5, loaded.size)
        assertEquals("Lokasi 7", loaded.first().lokasi)
        assertEquals("07/12/2026", loaded.first().formattedDate)
        assertEquals("Lokasi 3", loaded.last().lokasi)

        UploadHistoryStore.clear(ctx)
        assertTrue(UploadHistoryStore.load(ctx).isEmpty())
    }

    @Test
    fun `batch signature is deterministic regardless of photo order or case`() {
        val sigA = UploadHistoryStore.buildBatchSignature(
            "2026-12-03",
            "Cijapati",
            listOf("DSC0002.JPG", "dsc0001.jpg")
        )
        val sigB = UploadHistoryStore.buildBatchSignature(
            "2026-12-03",
            "cijapati",
            listOf("DSC0001.JPG", "DSC0002.jpg")
        )
        val sigC = UploadHistoryStore.buildBatchSignature(
            "2026-12-04",
            "Cijapati",
            listOf("DSC0001.JPG", "DSC0002.JPG")
        )
        assertEquals(sigA, sigB)
        assertNotEquals(sigA, sigC)
    }

    @Test
    fun `network monitor waits until back online and toggles waiting state`() = runBlocking {
        val checks = AtomicInteger(0)
        val waitingEvents = mutableListOf<Boolean>()
        val ok = GaleriBearNetworkMonitor.awaitInternetConnection(
            isOnlineFn = { checks.incrementAndGet() >= 3 },
            maxWaitMs = 10_000L,
            pollIntervalMs = 500L,
            sleepFn = { },
            onWaitingChange = { waitingEvents.add(it) }
        )
        assertTrue(ok)
        assertEquals(listOf(true, false), waitingEvents)

        val timedOutEvents = mutableListOf<Boolean>()
        val failed = GaleriBearNetworkMonitor.awaitInternetConnection(
            isOnlineFn = { false },
            maxWaitMs = 1_500L,
            pollIntervalMs = 500L,
            sleepFn = { },
            onWaitingChange = { timedOutEvents.add(it) }
        )
        assertFalse(failed)
        assertEquals(listOf(true, false), timedOutEvents)
    }

    @Test
    fun `drive client waits for network recovery on IO error then succeeds`() = runBlocking {
        val attempts = AtomicInteger(0)
        val waitCalls = AtomicInteger(0)
        val client = GaleriBearDriveClient(
            httpClient = fakeClient { req ->
                if (attempts.incrementAndGet() == 1) {
                    throw IOException("network unreachable")
                }
                jsonResponse(req, 200, """{"files":[{"id":"recovered"}]}""")
            },
            sleepFn = { },
            networkWaitFn = {
                waitCalls.incrementAndGet()
                true
            }
        )
        val res = client.driveRequestWithRetry(
            token = "tok",
            requestBuilder = { okhttp3.Request.Builder().url("https://example.test/files").get().build() }
        )
        assertEquals("recovered", res.getJSONArray("files").getJSONObject(0).getString("id"))
        assertEquals(1, waitCalls.get())
        assertEquals(2, attempts.get())
    }
}
