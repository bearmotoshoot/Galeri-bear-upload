package com.example.engine

import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Collections
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Concurrent disk-backed compression & upload pipeline:
 * - [compLanes] producers (default 2, matching upload.html) with automatic fallback to
 *   single-threaded `hemat` mode after any compression error or OOM.
 * - Bounded queue of at most [queueCapacity] (default 100) compressed JPEG **files on cache disk**
 *   (NOT ByteArrays in RAM); producer naturally suspends when queue is full.
 * - [upLanes] consumers (default 6, matching upload.html) uploading in parallel.
 * - Each cache file is ALWAYS deleted right after upload succeeds, fails permanently, or is cancelled.
 */
class GaleriBearUploadPipeline(
    private val queueDir: File,
    private val queueCapacity: Int = DEFAULT_QUEUE_CAPACITY,
    private val compLanes: Int = DEFAULT_COMP_LANES,
    private val upLanes: Int = DEFAULT_UP_LANES
) {
    data class InputPhoto(
        val origName: String,
        val lastModifiedMs: Long,
        val exifDateOverride: String? = null,
        val tag: Any? = null
    )

    data class CompressedOutput(
        val uploadFileName: String,
        val bytes: ByteArray
    )

    data class ProgressSnapshot(
        val total: Int,
        val uploaded: Int,
        val skipped: Int,
        val failed: Int,
        val queuedOnDisk: Int
    ) {
        val done: Int get() = uploaded + skipped + failed
        val remaining: Int get() = (total - done).coerceAtLeast(0)
    }

    data class PipelineResult(
        val total: Int,
        val uploaded: Int,
        val skipped: Int,
        val failed: Int,
        val failedDetails: List<String>,
        val fatalError: Throwable?,
        val failedIndices: List<Int> = emptyList()
    )

    private data class QueuedFileItem(
        val index: Int,
        val origName: String,
        val uploadFileName: String,
        val cacheFile: File
    )

    fun clearQueueDir() {
        try {
            if (queueDir.exists()) {
                queueDir.listFiles()?.forEach { file ->
                    try {
                        file.deleteRecursively()
                    } catch (_: Exception) {
                    }
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun allocateSafeCacheFile(index: Int): File {
        if (!queueDir.exists() && !queueDir.mkdirs()) {
            throw IllegalStateException("Gagal membuat direktori cache antrean.")
        }
        val safeName = String.format(Locale.US, "q_%05d_%d.jpg", index, System.nanoTime())
        val baseCanonical = queueDir.canonicalPath
        val target = File(queueDir, safeName)
        val targetCanonical = target.canonicalPath
        if (!targetCanonical.startsWith(baseCanonical + File.separator)) {
            throw SecurityException("Path file cache keluar dari direktori antrean.")
        }
        return target
    }

    /**
     * Runs the bounded disk-queued pipeline.
     *
     * @param prepareAndCompress returns `null` if the photo already exists in [existingNames]
     * (caller skips it), otherwise returns the compressed bytes and final Drive filename.
     * @param uploadItem uploads the disk [File] to Drive; throws [GaleriBearDriveClient.StorageQuotaExceededException]
     * or [GaleriBearDriveClient.DriveAuthExpiredException] to abort all lanes immediately.
     */
    suspend fun execute(
        photos: List<InputPhoto>,
        prepareAndCompress: suspend (index: Int, photo: InputPhoto) -> CompressedOutput?,
        uploadItem: suspend (fileName: String, cacheFile: File) -> Unit,
        onProgress: (ProgressSnapshot) -> Unit
    ): PipelineResult = coroutineScope {
        val total = photos.size
        val nextIndex = AtomicInteger(0)
        val uploaded = AtomicInteger(0)
        val skipped = AtomicInteger(0)
        val failed = AtomicInteger(0)
        val queuedOnDisk = AtomicInteger(0)
        val failedDetails = Collections.synchronizedList(mutableListOf<String>())
        val failedIndices = Collections.synchronizedList(mutableListOf<Int>())
        val stopError = AtomicReference<Throwable?>(null)
        val hematMode = AtomicBoolean(false)
        val hematMutex = Mutex()

        clearQueueDir()
        if (!queueDir.exists()) {
            queueDir.mkdirs()
        }

        val channel = Channel<QueuedFileItem>(capacity = queueCapacity)

        fun report() {
            onProgress(
                ProgressSnapshot(
                    total = total,
                    uploaded = uploaded.get(),
                    skipped = skipped.get(),
                    failed = failed.get(),
                    queuedOnDisk = queuedOnDisk.get().coerceAtLeast(0)
                )
            )
        }

        fun deleteQuietly(file: File) {
            try {
                if (file.exists()) file.delete()
            } catch (_: Exception) {
            }
        }

        report()

        val producerJobs = List(compLanes.coerceAtLeast(1)) {
            launch(Dispatchers.IO) {
                while (stopError.get() == null) {
                    val idx = nextIndex.getAndIncrement()
                    if (idx >= total) break
                    val photo = photos[idx]
                    var cacheFile: File? = null
                    try {
                        val compressed = if (hematMode.get()) {
                            hematMutex.withLock {
                                if (stopError.get() != null) return@withLock null
                                prepareAndCompress(idx, photo)
                            }
                        } else {
                            prepareAndCompress(idx, photo)
                        }

                        if (stopError.get() != null) break
                        if (compressed == null) {
                            skipped.incrementAndGet()
                            report()
                            continue
                        }

                        val file = allocateSafeCacheFile(idx)
                        cacheFile = file
                        file.outputStream().use { out ->
                            out.write(compressed.bytes)
                            out.flush()
                        }

                        if (stopError.get() != null) {
                            deleteQuietly(file)
                            cacheFile = null
                            break
                        }

                        queuedOnDisk.incrementAndGet()
                        try {
                            channel.send(
                                QueuedFileItem(
                                    index = idx,
                                    origName = photo.origName,
                                    uploadFileName = compressed.uploadFileName,
                                    cacheFile = file
                                )
                            )
                            cacheFile = null // Ownership transferred to consumer.
                            report()
                        } catch (e: Throwable) {
                            queuedOnDisk.decrementAndGet()
                            deleteQuietly(file)
                            cacheFile = null
                            if (e is CancellationException) throw e
                            break
                        }
                    } catch (e: CancellationException) {
                        cacheFile?.let { deleteQuietly(it) }
                        throw e
                    } catch (e: GaleriBearImageEngine.CompressStageException) {
                        cacheFile?.let { deleteQuietly(it) }
                        hematMode.set(true)
                        val detail = e.toDisplayMessage()
                        Log.e(TAG, "[${photo.origName}] $detail", e)
                        failed.incrementAndGet()
                        failedIndices.add(idx)
                        failedDetails.add("${photo.origName}: $detail")
                        report()
                    } catch (e: OutOfMemoryError) {
                        cacheFile?.let { deleteQuietly(it) }
                        hematMode.set(true)
                        val detail = "[out_of_memory] OutOfMemoryError: ${e.message ?: "Memori penuh"}"
                        Log.e(TAG, "[${photo.origName}] $detail", e)
                        failed.incrementAndGet()
                        failedIndices.add(idx)
                        failedDetails.add("${photo.origName}: $detail")
                        report()
                    } catch (e: Exception) {
                        cacheFile?.let { deleteQuietly(it) }
                        hematMode.set(true)
                        val detail = "${e.javaClass.simpleName}: ${e.localizedMessage ?: "Gagal memproses"}"
                        Log.e(TAG, "[${photo.origName}] $detail", e)
                        failed.incrementAndGet()
                        failedIndices.add(idx)
                        failedDetails.add("${photo.origName}: $detail")
                        report()
                    }
                }
            }
        }

        val consumerJobs = List(upLanes.coerceAtLeast(1)) {
            launch(Dispatchers.IO) {
                for (item in channel) {
                    queuedOnDisk.decrementAndGet()
                    try {
                        if (stopError.get() != null) {
                            // Drain queued items and ensure their disk files are deleted immediately.
                            continue
                        }
                        uploadItem(item.uploadFileName, item.cacheFile)
                        uploaded.incrementAndGet()
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: GaleriBearDriveClient.StorageQuotaExceededException) {
                        stopError.compareAndSet(null, e)
                        failed.incrementAndGet()
                        failedIndices.add(item.index)
                        failedDetails.add("${item.uploadFileName}: ${e.message}")
                        producerJobs.forEach { it.cancel() }
                    } catch (e: GaleriBearDriveClient.DriveAuthExpiredException) {
                        stopError.compareAndSet(null, e)
                        failed.incrementAndGet()
                        failedIndices.add(item.index)
                        failedDetails.add("${item.uploadFileName}: ${e.message}")
                        producerJobs.forEach { it.cancel() }
                    } catch (e: Exception) {
                        failed.incrementAndGet()
                        failedIndices.add(item.index)
                        val msg = e.localizedMessage ?: "Upload gagal"
                        failedDetails.add("${item.uploadFileName}: $msg")
                        Log.e(TAG, "Upload failed for ${item.uploadFileName}: $msg", e)
                    } finally {
                        deleteQuietly(item.cacheFile)
                        report()
                    }
                }
            }
        }

        try {
            withContext(Dispatchers.IO) {
                producerJobs.forEach { it.join() }
                channel.close()
                consumerJobs.forEach { it.join() }
            }
        } finally {
            producerJobs.forEach { it.cancel() }
            channel.close()
            // Drain any items left unread on cancellation and remove their files.
            while (true) {
                val leftover = channel.tryReceive().getOrNull() ?: break
                deleteQuietly(leftover.cacheFile)
            }
            clearQueueDir()
        }

        PipelineResult(
            total = total,
            uploaded = uploaded.get(),
            skipped = skipped.get(),
            failed = failed.get(),
            failedDetails = failedDetails.toList(),
            fatalError = stopError.get(),
            failedIndices = failedIndices.distinct().sorted()
        )
    }

    companion object {
        private const val TAG = "GaleriBearPipeline"
        const val QUEUE_DIR_NAME = "gb_upload_queue"
        const val DEFAULT_QUEUE_CAPACITY = 100
        const val DEFAULT_COMP_LANES = 4
        const val DEFAULT_UP_LANES = 8
    }
}
