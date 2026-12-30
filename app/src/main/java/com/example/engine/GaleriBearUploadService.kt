package com.example.engine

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
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.example.MainActivity
import com.example.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.File
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Foreground Service (`dataSync`) executing the Tahap 2 concurrent compression + upload pipeline.
 *
 * Guarantees:
 * - Continues running when the user switches apps, presses Back, or swipes the app away from Recents.
 * - Uses a bounded partial WakeLock (2h timeout) released in `finally` to prevent CPU sleep mid-batch.
 * - Reads the photo list from `filesDir/active_upload_job.json` (avoids Intent TransactionTooLargeException).
 * - Reads Google Drive access token from in-memory [GaleriBearUploadStateHolder] (never disk/Intent).
 * - Reads admin bearer token from encrypted [SecureTokenStore] so server sync finishes even with UI closed.
 * - Throttles notification and UI StateFlow updates (~350ms) so 6 parallel lanes stay smooth on Xiaomi 12 Lite.
 * - Handles Android 15+ `onTimeout` cleanly by stopping without corrupting state or losing pending sync.
 */
class GaleriBearUploadService : Service() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var uploadJob: Job? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private val lastProgressNotifyMs = AtomicLong(0L)
    private val waitingNetworkCount = AtomicInteger(0)
    @Volatile
    private var activeBatchStartMs: Long = 0L
    @Volatile
    private var activeManifest: GaleriBearUploadJobManifest? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        ensureNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP_UPLOAD) {
            val activeJob = uploadJob
            if (activeJob != null && activeJob.isActive) {
                activeJob.cancel()
            } else {
                releaseWakeLock()
                GaleriBearUploadStateHolder.markStopped()
                stopForegroundAndSelf(startId)
            }
            return START_NOT_STICKY
        }

        // Always promote immediately to foreground to satisfy Android 12-16 FGS startup rules.
        startForegroundSafely(buildProgressNotification("Menyiapkan unggahan...", 0, 1, indeterminate = true))

        if (!GaleriBearUploadStateHolder.tryMarkRunning()) {
            Log.d(TAG, "Upload already running; ignoring duplicate start request.")
            return START_NOT_STICKY
        }

        val manifest = GaleriBearUploadJobManifest.load(this)
        val driveToken = GaleriBearUploadStateHolder.peekDriveToken()

        if (manifest == null || manifest.photos.isEmpty() || driveToken.isNullOrBlank()) {
            val msg = if (driveToken.isNullOrBlank()) {
                "Sesi Google Drive tidak tersedia. Silakan tekan Kompres dan unggah lagi."
            } else {
                "Daftar foto unggahan tidak ditemukan."
            }
            Log.w(TAG, msg)
            GaleriBearUploadStateHolder.update {
                it.copy(
                    isRunning = false,
                    hasActiveSession = true,
                    statusLog = msg
                )
            }
            GaleriBearUploadStateHolder.markStopped()
            postCompletionNotification("Unggahan tidak dimulai", msg)
            stopForegroundAndSelf(startId)
            return START_NOT_STICKY
        }

        acquireWakeLock()
        activeManifest = manifest
        activeBatchStartMs = System.currentTimeMillis()
        waitingNetworkCount.set(0)

        uploadJob = serviceScope.launch {
            try {
                executeUpload(manifest, driveToken)
            } catch (e: CancellationException) {
                Log.w(TAG, "Upload job cancelled.", e)
                val current = GaleriBearUploadStateHolder.state.value
                val stoppedManifest = activeManifest
                if (stoppedManifest != null && (current.uploaded > 0 || current.skipped > 0 || current.failed > 0)) {
                    recordHistoryEntry(
                        manifest = stoppedManifest,
                        uploaded = current.uploaded,
                        skipped = current.skipped,
                        failed = current.failed,
                        durationMs = (System.currentTimeMillis() - activeBatchStartMs).coerceAtLeast(0L),
                        avgKbPerSec = 0,
                        status = "stopped"
                    )
                }
                val msg = "Unggahan dihentikan (${current.uploaded} masuk, ${current.skipped} dilewati). Tekan Kompres dan unggah untuk melanjutkan tanpa duplikat."
                GaleriBearUploadStateHolder.update {
                    it.copy(
                        isRunning = false,
                        hasActiveSession = true,
                        isWaitingForNetwork = false,
                        statusLog = msg
                    )
                }
                postCompletionNotification("Unggahan dijeda", msg)
            } catch (e: Exception) {
                val msg = "Gagal: ${e.localizedMessage ?: e.javaClass.simpleName}"
                Log.e(TAG, "Unexpected upload service error", e)
                GaleriBearUploadStateHolder.update {
                    it.copy(
                        isRunning = false,
                        hasActiveSession = true,
                        statusLog = msg
                    )
                }
                postCompletionNotification("Unggahan gagal", msg)
            } finally {
                releaseWakeLock()
                GaleriBearUploadStateHolder.markStopped()
                stopForegroundAndSelf(startId)
            }
        }

        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "Foreground service dataSync timeout reached (fgsType=$fgsType).")
        uploadJob?.cancel()
        val msg = "Unggahan dijeda (batas waktu sistem). Tekan Kompres dan unggah untuk melanjutkan tanpa duplikat."
        GaleriBearUploadStateHolder.update {
            it.copy(
                isRunning = false,
                hasActiveSession = true,
                statusLog = msg
            )
        }
        postCompletionNotification("Unggahan dijeda", msg)
        releaseWakeLock()
        GaleriBearUploadStateHolder.markStopped()
        stopForegroundAndSelf(startId)
    }

    override fun onDestroy() {
        uploadJob?.cancel()
        serviceScope.cancel()
        releaseWakeLock()
        super.onDestroy()
    }

    private suspend fun executeUpload(
        manifest: GaleriBearUploadJobManifest,
        driveToken: String
    ) {
        val prefs = getSharedPreferences(SecureTokenStore.LEGACY_PREFS_NAME, Context.MODE_PRIVATE)
        val tokenStore = SecureTokenStore(this)
        val total = manifest.photos.size
        val saEmail = manifest.serviceAccountEmail.trim()
        val lokasi = manifest.lokasi
        val dateIso = manifest.dateIso
        val full = manifest.fullMode
        val driveClient = GaleriBearDriveClient(
            networkWaitFn = {
                GaleriBearNetworkMonitor.awaitInternetConnection(
                    isOnlineFn = { GaleriBearNetworkMonitor.isOnline(this@GaleriBearUploadService) },
                    onWaitingChange = { waiting ->
                        val count = if (waiting) {
                            waitingNetworkCount.incrementAndGet()
                        } else {
                            waitingNetworkCount.decrementAndGet().coerceAtLeast(0)
                        }
                        if (waiting && count == 1) {
                            val waitText = "Menunggu koneksi internet kembali..."
                            GaleriBearUploadStateHolder.update {
                                it.copy(
                                    isWaitingForNetwork = true,
                                    statusLog = waitText
                                )
                            }
                            updateProgressNotification(
                                contentText = waitText,
                                done = GaleriBearUploadStateHolder.state.value.progressValue.toInt(),
                                total = total,
                                indeterminate = true
                            )
                        } else if (!waiting && count == 0) {
                            GaleriBearUploadStateHolder.update {
                                it.copy(isWaitingForNetwork = false)
                            }
                        }
                    }
                )
            }
        )
        val queueDir = File(cacheDir, GaleriBearUploadPipeline.QUEUE_DIR_NAME)
        val pipeline = GaleriBearUploadPipeline(
            queueDir = queueDir,
            queueCapacity = GaleriBearUploadPipeline.DEFAULT_QUEUE_CAPACITY,
            compLanes = GaleriBearUploadPipeline.DEFAULT_COMP_LANES,
            upLanes = GaleriBearUploadPipeline.DEFAULT_UP_LANES
        )

        prefs.edit().putString("gb_up_lok", lokasi).apply()

        GaleriBearUploadStateHolder.update {
            it.copy(
                isRunning = true,
                hasActiveSession = true,
                jobId = manifest.jobId,
                progressValue = 0f,
                progressMax = total.toFloat().coerceAtLeast(1f),
                uploaded = 0,
                skipped = 0,
                failed = 0,
                total = total,
                failedPhotos = emptyList(),
                isWaitingForNetwork = false,
                statusLog = "Menyiapkan folder..."
            )
        }
        updateProgressNotification("Menyiapkan folder...", 0, total, indeterminate = true)

        val destFolderId: String
        val existingNames: MutableSet<String>
        try {
            val rootId = driveClient.getOrCreateFolder(driveToken, ROOT_FOLDER_NAME, null)
            driveClient.ensureReaderPermission(driveToken, rootId, saEmail)
            val subfolderName = "${dateIso.split("-").reversed().joinToString("-")} $lokasi"
            destFolderId = driveClient.getOrCreateFolder(driveToken, subfolderName, rootId)
            existingNames = driveClient.listExistingFileNames(driveToken, destFolderId)
        } catch (e: GaleriBearDriveClient.DriveAuthExpiredException) {
            val msg = "Sesi Google Drive ditolak (HTTP ${e.code}). Silakan coba unggah lagi."
            Log.w(TAG, msg, e)
            GaleriBearUploadStateHolder.notifyAuthExpired(msg)
            GaleriBearUploadStateHolder.update {
                it.copy(isRunning = false, hasActiveSession = true, statusLog = msg)
            }
            postCompletionNotification("Izin Google Drive habis", msg)
            return
        } catch (e: Exception) {
            val msg = "Gagal: ${e.localizedMessage ?: e.javaClass.simpleName}"
            Log.e(TAG, msg, e)
            GaleriBearUploadStateHolder.update {
                it.copy(isRunning = false, hasActiveSession = true, statusLog = msg)
            }
            postCompletionNotification("Unggahan gagal", msg)
            return
        }

        val syncJobObj = JSONObject()
            .put("folderLink", destFolderId)
            .put("folderDate", dateIso)
            .put("lokasi", lokasi)
            .put("autoWm", full)
            .put("autoAi", full)

        val inputPhotos = manifest.photos.map {
            GaleriBearUploadPipeline.InputPhoto(
                origName = it.name,
                lastModifiedMs = it.lastModifiedMs,
                tag = it.uri
            )
        }

        lastProgressNotifyMs.set(0L)
        val cr = contentResolver
        val batchStartMs = System.currentTimeMillis()
        val compressTotalMs = AtomicLong(0L)
        val compressCount = AtomicLong(0L)
        val uploadTotalMs = AtomicLong(0L)
        val uploadCount = AtomicLong(0L)
        val uploadedBytesTotal = AtomicLong(0L)

        val result = pipeline.execute(
            photos = inputPhotos,
            prepareAndCompress = { _, photo ->
                val uri = photo.tag as android.net.Uri
                val fileName = GaleriBearImageEngine.buildUploadFileName(
                    originalName = photo.origName,
                    lastModifiedMs = photo.lastModifiedMs
                )
                // Fast duplicate skip: avoids opening SAF streams/EXIF for files already in Drive.
                if (!existingNames.add(fileName)) {
                    return@execute null
                }
                val t0 = System.currentTimeMillis()
                val header = GaleriBearImageEngine.readHeaderMetadata(cr, uri)
                val bytes = GaleriBearImageEngine.compressPhoto(
                    cr = cr,
                    uri = uri,
                    exifInfo = header.exifInfo,
                    knownRawWidth = header.rawWidth,
                    knownRawHeight = header.rawHeight
                )
                compressTotalMs.addAndGet((System.currentTimeMillis() - t0).coerceAtLeast(0L))
                compressCount.incrementAndGet()
                GaleriBearUploadPipeline.CompressedOutput(uploadFileName = fileName, bytes = bytes)
            },
            uploadItem = { fileName, cacheFile ->
                val fileLen = cacheFile.length().coerceAtLeast(0L)
                val t0 = System.currentTimeMillis()
                driveClient.uploadFileWithRetry(
                    token = driveToken,
                    parentId = destFolderId,
                    fileName = fileName,
                    cacheFile = cacheFile
                )
                uploadTotalMs.addAndGet((System.currentTimeMillis() - t0).coerceAtLeast(0L))
                uploadCount.incrementAndGet()
                uploadedBytesTotal.addAndGet(fileLen)
            },
            onProgress = { snap ->
                val elapsedMs = (System.currentTimeMillis() - batchStartMs).coerceAtLeast(1L)
                val speedKbPerSec = ((uploadedBytesTotal.get() / 1024.0) / (elapsedMs / 1000.0)).coerceAtLeast(0.0)
                val speedLabel = formatSpeed(speedKbPerSec)
                val etaLabel = formatEta(elapsedMs, snap.done, snap.remaining)
                val metrics = buildString {
                    if (uploadCount.get() > 0L) {
                        append(" | ")
                        append(speedLabel)
                    }
                    if (etaLabel.isNotBlank()) {
                        append(" | Sisa ")
                        append(etaLabel)
                    }
                }
                val text = "Unggah: ${snap.uploaded} masuk | Lewati ${snap.skipped} | Gagal ${snap.failed} | Sisa ${snap.remaining} | Antre ${snap.queuedOnDisk}$metrics"
                val now = System.currentTimeMillis()
                val prev = lastProgressNotifyMs.get()
                val isFinal = snap.done >= snap.total
                val shouldEmit = isFinal || prev == 0L || (now - prev) >= PROGRESS_THROTTLE_MS
                if (shouldEmit && (isFinal || lastProgressNotifyMs.compareAndSet(prev, now))) {
                    GaleriBearUploadStateHolder.update {
                        it.copy(
                            isRunning = true,
                            hasActiveSession = true,
                            progressValue = snap.done.toFloat().coerceAtMost(snap.total.toFloat()),
                            progressMax = snap.total.toFloat().coerceAtLeast(1f),
                            uploaded = snap.uploaded,
                            skipped = snap.skipped,
                            failed = snap.failed,
                            total = snap.total,
                            statusLog = text
                        )
                    }
                    updateProgressNotification(
                        contentText = text,
                        done = snap.done,
                        total = snap.total,
                        indeterminate = false
                    )
                }
            }
        )

        val elapsedMsTotal = (System.currentTimeMillis() - batchStartMs).coerceAtLeast(1L)
        val elapsedSec = elapsedMsTotal / 1000.0
        val avgCompMs = if (compressCount.get() > 0L) compressTotalMs.get() / compressCount.get() else 0L
        val avgUpMs = if (uploadCount.get() > 0L) uploadTotalMs.get() / uploadCount.get() else 0L
        val avgKbPerSec = ((uploadedBytesTotal.get() / 1024.0) / elapsedSec).toInt()
        val durationLabel = formatDuration(elapsedMsTotal)
        val avgSpeedLabel = formatSpeed(avgKbPerSec.toDouble())
        Log.i(
            "GaleriBearPerf",
            "Batch selesai dalam ${"%.1f".format(elapsedSec)}s | compLanes=${GaleriBearUploadPipeline.DEFAULT_COMP_LANES} upLanes=${GaleriBearUploadPipeline.DEFAULT_UP_LANES} | avgComp=${avgCompMs}ms avgUp=${avgUpMs}ms | avgSpeed=${avgKbPerSec}KB/s | up=${result.uploaded} skip=${result.skipped} fail=${result.failed}"
        )

        val uploadedCount = result.uploaded
        val skippedCount = result.skipped
        val failedCount = result.failed
        val failedManifestPhotos = result.failedIndices.mapNotNull { manifest.photos.getOrNull(it) }
        val masuk = uploadedCount + skippedCount
        val skipSync = manifest.skipSync

        if (result.fatalError is GaleriBearDriveClient.DriveAuthExpiredException) {
            if (!skipSync && masuk > 0) {
                prefs.edit().putString("gb_up_sync", syncJobObj.toString()).apply()
                GaleriBearUploadStateHolder.notifySyncChanged()
            }
            val msg = "Sesi Google Drive habis saat mengunggah ($uploadedCount masuk, $skippedCount dilewati). Tekan Kompres dan unggah untuk melanjutkan tanpa duplikat."
            GaleriBearUploadStateHolder.notifyAuthExpired(msg)
            GaleriBearUploadStateHolder.update {
                it.copy(
                    isRunning = false,
                    hasActiveSession = true,
                    progressValue = (uploadedCount + skippedCount + failedCount).toFloat(),
                    progressMax = total.toFloat().coerceAtLeast(1f),
                    uploaded = uploadedCount,
                    skipped = skippedCount,
                    failed = failedCount,
                    total = total,
                    statusLog = msg
                )
            }
            postCompletionNotification("Izin Google Drive habis", msg)
            return
        }

        if (result.fatalError != null || failedCount > 0) {
            if (!skipSync && masuk > 0) {
                prefs.edit().putString("gb_up_sync", syncJobObj.toString()).apply()
                GaleriBearUploadStateHolder.notifySyncChanged()
            }
            recordHistoryEntry(
                manifest = manifest,
                uploaded = uploadedCount,
                skipped = skippedCount,
                failed = failedCount,
                durationMs = elapsedMsTotal,
                avgKbPerSec = avgKbPerSec,
                status = "partial"
            )
            val detailLines = result.failedDetails.take(10).joinToString("\n") { "• $it" } +
                if (result.failedDetails.size > 10) "\n• dan ${result.failedDetails.size - 10} lainnya" else ""
            val header = result.fatalError?.message
                ?: "$failedCount foto gagal ($uploadedCount masuk, $skippedCount dilewati)."
            val msg = "$header\n$detailLines\nTekan Kompres dan unggah untuk mengulang" +
                if (!skipSync && masuk > 0) ", atau sinkronkan yang sudah masuk." else "."
            GaleriBearUploadStateHolder.update {
                it.copy(
                    isRunning = false,
                    hasActiveSession = true,
                    isWaitingForNetwork = false,
                    progressValue = (uploadedCount + skippedCount + failedCount).toFloat().coerceAtMost(total.toFloat()),
                    progressMax = total.toFloat().coerceAtLeast(1f),
                    uploaded = uploadedCount,
                    skipped = skippedCount,
                    failed = failedCount,
                    total = total,
                    failedPhotos = failedManifestPhotos,
                    statusLog = msg
                )
            }
            val notifSummary = result.fatalError?.message
                ?: "$failedCount gagal, $uploadedCount masuk, $skippedCount dilewati."
            postCompletionNotification("Perlu perhatian", notifSummary)
            return
        }

        // Upload-only test mode: skip server sync & GitHub Actions completely.
        if (skipSync) {
            GaleriBearUploadJobManifest.clear(this)
            recordHistoryEntry(
                manifest = manifest,
                uploaded = uploadedCount,
                skipped = skippedCount,
                failed = 0,
                durationMs = elapsedMsTotal,
                avgKbPerSec = avgKbPerSec,
                status = "ok"
            )
            val sig = UploadHistoryStore.buildBatchSignature(dateIso, lokasi, manifest.photos.map { it.name })
            UploadHistoryStore.saveLastOkBatchSignature(this, sig)
            val perfNote = if (uploadedCount > 0) " Waktu $durationLabel (rata-rata $avgSpeedLabel)." else " Waktu $durationLabel."
            val msg = "Selesai. $uploadedCount foto diunggah, $skippedCount dilewati karena sudah ada.$perfNote\nMode UPLOAD SAJA — sinkronisasi server dilewati."
            GaleriBearUploadStateHolder.update {
                it.copy(
                    isRunning = false,
                    hasActiveSession = true,
                    isWaitingForNetwork = false,
                    progressValue = total.toFloat().coerceAtLeast(1f),
                    progressMax = total.toFloat().coerceAtLeast(1f),
                    uploaded = uploadedCount,
                    skipped = skippedCount,
                    failed = 0,
                    total = total,
                    failedPhotos = emptyList(),
                    statusLog = msg
                )
            }
            postCompletionNotification(
                title = "Unggahan selesai ($durationLabel)",
                contentText = "$uploadedCount diunggah, $skippedCount dilewati (tanpa sync server)."
            )
            return
        }

        // All photos succeeded or were already present in Drive — persist sync job and call server.
        prefs.edit().putString("gb_up_sync", syncJobObj.toString()).apply()
        GaleriBearUploadStateHolder.notifySyncChanged()
        GaleriBearUploadStateHolder.update {
            it.copy(
                isRunning = true,
                hasActiveSession = true,
                isWaitingForNetwork = false,
                progressValue = total.toFloat().coerceAtLeast(1f),
                progressMax = total.toFloat().coerceAtLeast(1f),
                uploaded = uploadedCount,
                skipped = skippedCount,
                failed = 0,
                total = total,
                failedPhotos = emptyList(),
                statusLog = "Menjalankan sinkronisasi server..."
            )
        }
        updateProgressNotification("Menjalankan sinkronisasi server...", total, total, indeterminate = true)

        val adminToken = tokenStore.getAdminToken()
        try {
            val syncRes = driveClient.callFoldersAdd(
                adminToken = adminToken,
                folderLink = destFolderId,
                folderDate = dateIso,
                lokasi = lokasi,
                autoWm = full,
                autoAi = full
            )
            prefs.edit().remove("gb_up_sync").apply()
            GaleriBearUploadJobManifest.clear(this)
            GaleriBearUploadStateHolder.notifySyncChanged()
            recordHistoryEntry(
                manifest = manifest,
                uploaded = uploadedCount,
                skipped = skippedCount,
                failed = 0,
                durationMs = elapsedMsTotal,
                avgKbPerSec = avgKbPerSec,
                status = "ok"
            )
            val sig = UploadHistoryStore.buildBatchSignature(dateIso, lokasi, manifest.photos.map { it.name })
            UploadHistoryStore.saveLastOkBatchSignature(this, sig)

            val perfNote = if (uploadedCount > 0) " Waktu $durationLabel (rata-rata $avgSpeedLabel)." else " Waktu $durationLabel."
            val msg = "Selesai. $uploadedCount foto diunggah, $skippedCount dilewati karena sudah ada.$perfNote ${syncRes.optString("message", "")}\nBrowser/App boleh ditutup."
            GaleriBearUploadStateHolder.update {
                it.copy(
                    isRunning = false,
                    hasActiveSession = true,
                    isWaitingForNetwork = false,
                    progressValue = total.toFloat().coerceAtLeast(1f),
                    progressMax = total.toFloat().coerceAtLeast(1f),
                    uploaded = uploadedCount,
                    skipped = skippedCount,
                    failed = 0,
                    total = total,
                    failedPhotos = emptyList(),
                    statusLog = msg
                )
            }
            postCompletionNotification(
                title = "Unggahan selesai ($durationLabel)",
                contentText = "$uploadedCount diunggah, $skippedCount dilewati. Sinkronisasi terkirim."
            )
        } catch (e: Exception) {
            GaleriBearUploadJobManifest.clear(this)
            recordHistoryEntry(
                manifest = manifest,
                uploaded = uploadedCount,
                skipped = skippedCount,
                failed = 0,
                durationMs = elapsedMsTotal,
                avgKbPerSec = avgKbPerSec,
                status = "sync_failed"
            )
            val msg = "Foto sudah masuk Drive ($uploadedCount diunggah, $skippedCount dilewati, $durationLabel), tetapi sinkronisasi gagal: ${e.localizedMessage ?: "error"}\nMasuk lagi di panel admin, lalu tekan Ulangi sinkronisasi."
            GaleriBearUploadStateHolder.update {
                it.copy(
                    isRunning = false,
                    hasActiveSession = true,
                    isWaitingForNetwork = false,
                    failedPhotos = emptyList(),
                    statusLog = msg
                )
            }
            postCompletionNotification(
                title = "Sinkronisasi perlu diulang",
                contentText = "$uploadedCount diunggah, $skippedCount dilewati. Buka app untuk ulangi sinkronisasi."
            )
        }
    }

    private fun recordHistoryEntry(
        manifest: GaleriBearUploadJobManifest,
        uploaded: Int,
        skipped: Int,
        failed: Int,
        durationMs: Long,
        avgKbPerSec: Int,
        status: String
    ) {
        val modeLabel = when {
            manifest.skipSync -> "UPLOAD SAJA"
            manifest.fullMode -> "SYNC + WM + SCAN AI"
            else -> "SYNC"
        }
        UploadHistoryStore.record(
            context = this,
            entry = UploadHistoryEntry(
                timestampMs = System.currentTimeMillis(),
                dateIso = manifest.dateIso,
                lokasi = manifest.lokasi,
                modeLabel = modeLabel,
                uploaded = uploaded,
                skipped = skipped,
                failed = failed,
                durationMs = durationMs,
                avgKbPerSec = avgKbPerSec,
                status = status
            )
        )
        GaleriBearUploadStateHolder.notifyHistoryChanged()
    }

    private fun acquireWakeLock() {
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG).apply {
                setReferenceCounted(false)
                acquire(WAKE_LOCK_TIMEOUT_MS)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Unable to acquire wake lock: ${e.message}")
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.let { wl ->
                if (wl.isHeld) wl.release()
            }
        } catch (_: Exception) {
        } finally {
            wakeLock = null
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java) ?: return
            val existing = nm.getNotificationChannel(CHANNEL_ID)
            if (existing == null) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "Progres Unggahan Galeri Bear",
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    description = "Menampilkan progres kompres dan unggah foto di latar belakang"
                    setShowBadge(false)
                }
                nm.createNotificationChannel(channel)
            }
        }
    }

    private fun createOpenAppPendingIntent(): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getActivity(this, 0, intent, flags)
    }

    private fun createStopPendingIntent(): PendingIntent {
        val stopIntent = Intent(this, GaleriBearUploadService::class.java).apply {
            action = ACTION_STOP_UPLOAD
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getService(this, 1, stopIntent, flags)
    }

    private fun buildProgressNotification(
        contentText: String,
        done: Int,
        total: Int,
        indeterminate: Boolean
    ): Notification {
        val safeTotal = total.coerceAtLeast(1)
        val safeDone = done.coerceIn(0, safeTotal)
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_upload)
            .setContentTitle("Galeri Bear Upload")
            .setContentText(contentText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(contentText))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(safeTotal, safeDone, indeterminate)
            .setContentIntent(createOpenAppPendingIntent())
            .addAction(0, "Stop", createStopPendingIntent())
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    private fun updateProgressNotification(
        contentText: String,
        done: Int,
        total: Int,
        indeterminate: Boolean
    ) {
        try {
            val nm = getSystemService(NotificationManager::class.java) ?: return
            nm.notify(NOTIFICATION_ID_PROGRESS, buildProgressNotification(contentText, done, total, indeterminate))
        } catch (_: Exception) {
        }
    }

    private fun postCompletionNotification(title: String, contentText: String) {
        try {
            val nm = getSystemService(NotificationManager::class.java) ?: return
            val notif = NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_upload)
                .setContentTitle(title)
                .setContentText(contentText)
                .setStyle(NotificationCompat.BigTextStyle().bigText(contentText))
                .setAutoCancel(true)
                .setOnlyAlertOnce(false)
                .setContentIntent(createOpenAppPendingIntent())
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .build()
            nm.notify(NOTIFICATION_ID_DONE, notif)
        } catch (_: Exception) {
        }
    }

    private fun startForegroundSafely(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceCompat.startForeground(
                this,
                NOTIFICATION_ID_PROGRESS,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            )
        } else {
            startForeground(NOTIFICATION_ID_PROGRESS, notification)
        }
    }

    private fun stopForegroundAndSelf(startId: Int) {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelfResult(startId)
    }

    companion object {
        private const val TAG = "GaleriBearService"
        const val CHANNEL_ID = "galeribear_upload_channel"
        const val NOTIFICATION_ID_PROGRESS = 2001
        const val NOTIFICATION_ID_DONE = 2002
        const val ACTION_START_UPLOAD = "id.web.galeribear.upload.START_UPLOAD"
        const val ACTION_STOP_UPLOAD = "id.web.galeribear.upload.STOP_UPLOAD"
        private const val ROOT_FOLDER_NAME = "Galeri Bear Upload"
        private const val WAKE_LOCK_TAG = "GaleriBear::UploadWakeLock"
        private const val WAKE_LOCK_TIMEOUT_MS = 2L * 60L * 60L * 1000L // 2 hours max
        private const val PROGRESS_THROTTLE_MS = 350L

        internal fun formatSpeed(kbPerSec: Double): String {
            return if (kbPerSec >= 1024.0) {
                String.format(Locale.US, "%.1f MB/d", kbPerSec / 1024.0)
            } else {
                "${kbPerSec.toInt()} KB/d"
            }
        }

        internal fun formatDuration(durationMs: Long): String {
            val totalSec = (durationMs / 1000L).coerceAtLeast(0L)
            val h = totalSec / 3600L
            val m = (totalSec % 3600L) / 60L
            val s = totalSec % 60L
            return when {
                h > 0 -> "${h}j ${m}m"
                m > 0 -> "${m}m ${s}d"
                else -> "${s}d"
            }
        }

        internal fun formatEta(elapsedMs: Long, done: Int, remaining: Int): String {
            if (done <= 0 || remaining <= 0 || elapsedMs < 1_000L) return ""
            val msPerItem = elapsedMs.toDouble() / done.toDouble()
            val etaMs = (msPerItem * remaining).toLong().coerceAtLeast(1_000L)
            return formatDuration(etaMs)
        }

        fun startUpload(
            context: Context,
            manifest: GaleriBearUploadJobManifest,
            driveAccessToken: String
        ) {
            val appCtx = context.applicationContext
            GaleriBearUploadJobManifest.save(appCtx, manifest)
            GaleriBearUploadStateHolder.setPendingDriveToken(driveAccessToken)
            val intent = Intent(appCtx, GaleriBearUploadService::class.java).apply {
                action = ACTION_START_UPLOAD
            }
            ContextCompat.startForegroundService(appCtx, intent)
        }

        fun stopUpload(context: Context) {
            val appCtx = context.applicationContext
            val intent = Intent(appCtx, GaleriBearUploadService::class.java).apply {
                action = ACTION_STOP_UPLOAD
            }
            try {
                appCtx.startService(intent)
            } catch (e: Exception) {
                Log.w(TAG, "Unable to send stop intent: ${e.message}")
            }
        }
    }
}
