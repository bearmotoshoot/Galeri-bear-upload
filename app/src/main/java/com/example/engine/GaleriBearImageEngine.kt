package com.example.engine

import android.content.ContentResolver
import android.database.Cursor
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RectF
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.util.Log
import androidx.exifinterface.media.ExifInterface
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Image, EXIF, naming, folder-picking, and Drive query helpers.
 *
 * Performance tuned for high-volume batches (300+ photos) on mobile hardware:
 * - Single-open header read (EXIF + image bounds in one 256 KB read instead of separate opens).
 * - JPEG decode with RGB_565 (50% less RAM & faster CPU transform; falls back to ARGB_8888 if needed).
 * - Single-pass EXIF orientation correction + resize via Canvas/Matrix (1 bitmap allocation instead of 2).
 * - Preserves original gallery filename as-is for easy order matching.
 */
object GaleriBearImageEngine {

    private const val TAG = "GaleriBearCompress"
    const val MAX_SIDE_PX = 1152
    const val JPEG_QUALITY = 85
    private const val HEADER_READ_BYTES = 256 * 1024

    private val JPG_EXTENSION_REGEX = Regex("\\.jpe?g$", RegexOption.IGNORE_CASE)
    private val EXIF_DATE_PREFIX_REGEX = Regex("^\\d{4}:\\d{2}:\\d{2} \\d{2}:\\d{2}:\\d{2}")
    private val NATURAL_TOKEN_REGEX = Regex("(\\d+)|(\\D+)")
    private val FILTER_PAINT = Paint(Paint.FILTER_BITMAP_FLAG or Paint.DITHER_FLAG)

    class CompressStageException(
        val stage: String,
        override val message: String,
        cause: Throwable? = null
    ) : Exception(message, cause) {
        fun toDisplayMessage(): String {
            val causeText = cause?.let { "${it.javaClass.simpleName}: ${it.localizedMessage ?: "tanpa pesan"}" }
            return if (causeText != null) "[$stage] $causeText" else "[$stage] $message"
        }
    }

    data class PickedPhoto(
        val uri: Uri,
        val name: String,
        val lastModifiedMs: Long
    )

    data class ExifInfo(
        val dateTimeOriginal: String = "",
        val orientation: Int = ExifInterface.ORIENTATION_NORMAL
    )

    data class HeaderMetadata(
        val exifInfo: ExifInfo = ExifInfo(),
        val rawWidth: Int = 0,
        val rawHeight: Int = 0,
        val mimeType: String? = null
    )

    /**
     * Exact match of upload.html `quote(s)`: escapes backslash first, then single quote,
     * and wraps in single quotes for Google Drive API queries.
     */
    fun driveQuote(value: String): String {
        val escaped = value.replace("\\", "\\\\").replace("'", "\\'")
        return "'$escaped'"
    }

    /**
     * Only .jpg/.jpeg and ignores macOS "._*" metadata files.
     */
    fun isAllowedJpgName(name: String): Boolean {
        return JPG_EXTENSION_REGEX.containsMatchIn(name) && !name.startsWith("._")
    }

    /**
     * Keeps the original gallery filename as-is (without appending timestamps)
     * so filenames stay familiar for photographers and buyers when ordering photos.
     */
    fun buildUploadFileName(
        originalName: String,
        exifDate: String = "",
        lastModifiedMs: Long = 0L
    ): String {
        val cleaned = originalName
            .substringAfterLast('/')
            .substringAfterLast('\\')
            .trim()
        return cleaned.ifBlank { "photo.jpg" }
    }

    /**
     * Natural numeric case-insensitive comparator matching `localeCompare('id', { numeric: true })`.
     */
    val naturalNameComparator: Comparator<String> = Comparator { a, b ->
        val tokensA = NATURAL_TOKEN_REGEX.findAll(a.lowercase()).map { it.value }.toList()
        val tokensB = NATURAL_TOKEN_REGEX.findAll(b.lowercase()).map { it.value }.toList()
        val minCount = min(tokensA.size, tokensB.size)
        for (i in 0 until minCount) {
            val tA = tokensA[i]
            val tB = tokensB[i]
            val numA = tA.toLongOrNull()
            val numB = tB.toLongOrNull()
            val cmp = if (numA != null && numB != null) {
                numA.compareTo(numB)
            } else {
                tA.compareTo(tB)
            }
            if (cmp != 0) return@Comparator cmp
        }
        tokensA.size.compareTo(tokensB.size)
    }

    /**
     * Reads picked document URIs, filters only JPG (ignoring "._*"), captures lastModified,
     * and sorts naturally by name.
     */
    fun inspectPickedUris(cr: ContentResolver, uris: List<Uri>): List<PickedPhoto> {
        val picked = mutableListOf<PickedPhoto>()
        for (uri in uris) {
            val (name, lastMod) = queryNameAndLastModified(cr, uri)
            if (!isAllowedJpgName(name)) continue
            picked.add(PickedPhoto(uri = uri, name = name, lastModifiedMs = lastMod))
        }
        picked.sortWith { a, b -> naturalNameComparator.compare(a.name, b.name) }
        return picked
    }

    /**
     * Scans a single folder selected via OpenDocumentTree (non-recursive),
     * keeping only JPG/JPEG files and ignoring "._*".
     */
    fun scanFolderTreeForJpgs(cr: ContentResolver, treeUri: Uri): List<PickedPhoto> {
        val rootDocId = DocumentsContract.getTreeDocumentId(treeUri)
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, rootDocId)
        val projection = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED
        )
        val picked = mutableListOf<PickedPhoto>()
        cr.query(childrenUri, projection, null, null, null)?.use { cursor ->
            val idIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val nameIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            val mimeIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
            val modIdx = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)

            while (cursor.moveToNext()) {
                val docId = if (idIdx >= 0 && !cursor.isNull(idIdx)) cursor.getString(idIdx) else continue
                val mime = if (mimeIdx >= 0 && !cursor.isNull(mimeIdx)) cursor.getString(mimeIdx) else ""
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) continue
                val name = if (nameIdx >= 0 && !cursor.isNull(nameIdx)) cursor.getString(nameIdx) else ""
                if (!isAllowedJpgName(name)) continue
                val lastMod = if (modIdx >= 0 && !cursor.isNull(modIdx)) cursor.getLong(modIdx) else 0L
                val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, docId)
                picked.add(PickedPhoto(uri = docUri, name = name, lastModifiedMs = lastMod))
            }
        }
        picked.sortWith { a, b -> naturalNameComparator.compare(a.name, b.name) }
        return picked
    }

    /**
     * Reads up to 256 KB from the URI once to extract BOTH EXIF metadata and image bounds,
     * cutting SAF `openInputStream` IPC overhead from 3 opens down to 2 opens per photo.
     * Tolerates missing/corrupt EXIF gracefully.
     */
    fun readHeaderMetadata(cr: ContentResolver, uri: Uri): HeaderMetadata {
        return try {
            val stream = cr.openInputStream(uri)
            if (stream == null) {
                Log.w(TAG, "readHeaderMetadata: openInputStream returned null for $uri")
                return HeaderMetadata()
            }
            val headerBytes = stream.use { input ->
                readUpTo(input, HEADER_READ_BYTES)
            }
            if (headerBytes.isEmpty()) return HeaderMetadata()

            val exif = readExifInfoFromStream(ByteArrayInputStream(headerBytes))
            val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(headerBytes, 0, headerBytes.size, boundsOpts)
            HeaderMetadata(
                exifInfo = exif,
                rawWidth = boundsOpts.outWidth.coerceAtLeast(0),
                rawHeight = boundsOpts.outHeight.coerceAtLeast(0),
                mimeType = boundsOpts.outMimeType
            )
        } catch (e: Exception) {
            Log.w(TAG, "readHeaderMetadata failed for $uri: ${e.javaClass.simpleName}: ${e.message}", e)
            HeaderMetadata()
        }
    }

    private fun readUpTo(input: InputStream, maxBytes: Int): ByteArray {
        val out = ByteArrayOutputStream(min(maxBytes, 64 * 1024))
        val buffer = ByteArray(16 * 1024)
        var total = 0
        while (total < maxBytes) {
            val toRead = min(buffer.size, maxBytes - total)
            val read = input.read(buffer, 0, toRead)
            if (read <= 0) break
            out.write(buffer, 0, read)
            total += read
        }
        return out.toByteArray()
    }

    /**
     * Reads EXIF DateTimeOriginal (fallback DateTime 0x0132) and Orientation once per photo.
     * Tolerates corrupt/missing EXIF so upload can continue.
     */
    fun readExifInfo(cr: ContentResolver, uri: Uri): ExifInfo {
        return try {
            val stream = cr.openInputStream(uri)
            if (stream == null) {
                Log.w(TAG, "readExifInfo: openInputStream returned null for $uri")
                return ExifInfo()
            }
            stream.use { readExifInfoFromStream(it) }
        } catch (e: Exception) {
            Log.w(TAG, "readExifInfo failed for $uri: ${e.javaClass.simpleName}: ${e.message}", e)
            ExifInfo()
        }
    }

    fun readExifInfoFromStream(stream: InputStream): ExifInfo {
        return try {
            val exif = ExifInterface(stream)
            val rawDate = exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL)
                ?.takeIf { it.isNotBlank() }
                ?: exif.getAttribute(ExifInterface.TAG_DATETIME)
            val cleanDate = rawDate
                ?.trim()
                ?.takeIf { EXIF_DATE_PREFIX_REGEX.containsMatchIn(it) }
                ?.take(19)
                .orEmpty()
            val orientation = exif.getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL
            )
            ExifInfo(dateTimeOriginal = cleanDate, orientation = orientation)
        } catch (e: Exception) {
            Log.w(TAG, "readExifInfoFromStream failed: ${e.javaClass.simpleName}: ${e.message}", e)
            ExifInfo()
        }
    }

    /**
     * Builds the exact 74-byte minimal APP1 EXIF block containing ONLY DateTimeOriginal (0x9003),
     * with no GPS and no Orientation tag (prevents double rotation).
     */
    fun buildMinimalExifApp1(dateTimeOriginal: String): ByteArray? {
        if (dateTimeOriginal.length < 19 || !EXIF_DATE_PREFIX_REGEX.containsMatchIn(dateTimeOriginal)) {
            return null
        }
        val b = ByteArray(74)
        val header = intArrayOf(255, 225, 0, 72, 69, 120, 105, 102, 0, 0, 73, 73, 42, 0, 8, 0, 0, 0)
        for (i in header.indices) b[i] = header[i].toByte()

        fun writeU16LE(offset: Int, value: Int) {
            b[offset] = (value and 0xFF).toByte()
            b[offset + 1] = ((value shr 8) and 0xFF).toByte()
        }

        fun writeU32LE(offset: Int, value: Int) {
            b[offset] = (value and 0xFF).toByte()
            b[offset + 1] = ((value shr 8) and 0xFF).toByte()
            b[offset + 2] = ((value shr 16) and 0xFF).toByte()
            b[offset + 3] = ((value shr 24) and 0xFF).toByte()
        }

        fun writeSingleEntryIfd(offset: Int, tag: Int, type: Int, count: Int, value: Int) {
            writeU16LE(offset, 1)
            writeU16LE(offset + 2, tag)
            writeU16LE(offset + 4, type)
            writeU32LE(offset + 6, count)
            writeU32LE(offset + 10, value)
        }

        writeSingleEntryIfd(offset = 18, tag = 0x8769, type = 4, count = 1, value = 26)
        writeSingleEntryIfd(offset = 36, tag = 0x9003, type = 2, count = 20, value = 44)

        for (i in 0 until 19) {
            b[54 + i] = dateTimeOriginal[i].code.toByte()
        }
        b[73] = 0
        return b
    }

    /**
     * Inserts the minimal DateTimeOriginal APP1 block right after JPEG SOI (0xFF 0xD8).
     */
    fun injectMinimalDateExif(jpegBytes: ByteArray, dateTimeOriginal: String): ByteArray {
        val app1 = buildMinimalExifApp1(dateTimeOriginal) ?: return jpegBytes
        if (jpegBytes.size < 2 || jpegBytes[0] != 0xFF.toByte() || jpegBytes[1] != 0xD8.toByte()) {
            return jpegBytes
        }
        val out = ByteArray(jpegBytes.size + app1.size)
        out[0] = jpegBytes[0]
        out[1] = jpegBytes[1]
        System.arraycopy(app1, 0, out, 2, app1.size)
        System.arraycopy(jpegBytes, 2, out, 2 + app1.size, jpegBytes.size - 2)
        return out
    }

    /**
     * Decodes with inSampleSize downsampling (RGB_565 for 50% lower RAM & faster CPU processing),
     * performs single-pass EXIF orientation + resize into max 1152 px (no upscale),
     * encodes JPEG 85%, and injects ONLY DateTimeOriginal (no GPS, no Orientation tag).
     *
     * Pass [knownRawWidth] and [knownRawHeight] from [readHeaderMetadata] to skip opening
     * an extra stream just for image bounds.
     */
    fun compressPhoto(
        cr: ContentResolver,
        uri: Uri,
        exifInfo: ExifInfo,
        maxSide: Int = MAX_SIDE_PX,
        quality: Int = JPEG_QUALITY,
        knownRawWidth: Int = 0,
        knownRawHeight: Int = 0
    ): ByteArray {
        var rawW = knownRawWidth
        var rawH = knownRawHeight
        var boundsMime: String? = null

        // Step 1: Read bounds only if not already extracted from the 256 KB header buffer.
        if (rawW <= 0 || rawH <= 0) {
            val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            try {
                val boundsStream = cr.openInputStream(uri)
                    ?: throw CompressStageException("open_bounds_stream", "Stream URI null saat membaca dimensi")
                boundsStream.use { stream ->
                    BitmapFactory.decodeStream(stream, null, boundsOpts)
                }
            } catch (e: CompressStageException) {
                throw e
            } catch (e: Exception) {
                throw CompressStageException(
                    "open_bounds_stream",
                    "Gagal membuka file untuk membaca dimensi",
                    e
                )
            }
            rawW = boundsOpts.outWidth
            rawH = boundsOpts.outHeight
            boundsMime = boundsOpts.outMimeType
        }

        if (rawW <= 0 || rawH <= 0) {
            throw CompressStageException(
                "read_bounds",
                "Dimensi gambar tidak valid (${rawW}x${rawH}, mime=${boundsMime ?: "-"})"
            )
        }

        val orientation = exifInfo.orientation
        val swapDims = orientation == ExifInterface.ORIENTATION_ROTATE_90 ||
            orientation == ExifInterface.ORIENTATION_ROTATE_270 ||
            orientation == ExifInterface.ORIENTATION_TRANSPOSE ||
            orientation == ExifInterface.ORIENTATION_TRANSVERSE

        val orientedW = if (swapDims) rawH else rawW
        val orientedH = if (swapDims) rawW else rawH
        val scale = min(1f, maxSide.toFloat() / max(orientedW, orientedH).toFloat())
        val targetW = (orientedW * scale).roundToInt().coerceAtLeast(1)
        val targetH = (orientedH * scale).roundToInt().coerceAtLeast(1)

        val reqRawW = if (swapDims) targetH else targetW
        val reqRawH = if (swapDims) targetW else targetH
        var sampleSize = FormatUtils.calculateInSampleSize(rawW, rawH, reqRawW, reqRawH)

        // Step 2: Decode with RGB_565 (JPEG has no alpha -> 50% RAM savings, faster transform).
        // Retry with ARGB_8888 or doubled inSampleSize on rare decode/OOM failures.
        var decoded: Bitmap? = null
        var lastDecodeError: Throwable? = null
        var preferredConfig = Bitmap.Config.RGB_565
        for (attempt in 0..2) {
            try {
                val decodeStream = cr.openInputStream(uri)
                    ?: throw CompressStageException("open_decode_stream", "Stream URI null saat decode gambar")
                val decodeOpts = BitmapFactory.Options().apply {
                    inSampleSize = sampleSize
                    inPreferredConfig = preferredConfig
                }
                decoded = decodeStream.use { stream ->
                    BitmapFactory.decodeStream(stream, null, decodeOpts)
                }
                if (decoded != null) break
                lastDecodeError = IllegalStateException(
                    "BitmapFactory.decodeStream mengembalikan null (raw=${rawW}x${rawH}, inSampleSize=$sampleSize, cfg=$preferredConfig, attempt=${attempt + 1})"
                )
                if (preferredConfig == Bitmap.Config.RGB_565 && attempt == 0) {
                    preferredConfig = Bitmap.Config.ARGB_8888
                } else {
                    sampleSize *= 2
                }
            } catch (e: CompressStageException) {
                throw e
            } catch (e: OutOfMemoryError) {
                lastDecodeError = e
                preferredConfig = Bitmap.Config.RGB_565
                sampleSize *= 2
            } catch (e: Exception) {
                throw CompressStageException(
                    "decode_bitmap",
                    "Gagal decode gambar (raw=${rawW}x${rawH}, inSampleSize=$sampleSize)",
                    e
                )
            }
        }
        var working = decoded
            ?: throw CompressStageException(
                "decode_bitmap",
                "Gagal decode bitmap setelah 3 percobaan (raw=${rawW}x${rawH}, lastSampleSize=$sampleSize)",
                lastDecodeError
            )

        // Step 3: Single-pass EXIF rotate/flip + resize directly into targetW x targetH, then encode JPEG 85%.
        val compressedBytes = try {
            val baseMatrix = buildExifMatrix(orientation)
            val needsTransform = baseMatrix != null || working.width != targetW || working.height != targetH

            if (needsTransform) {
                try {
                    val outConfig = if (working.config == Bitmap.Config.RGB_565) {
                        Bitmap.Config.RGB_565
                    } else {
                        Bitmap.Config.ARGB_8888
                    }
                    val matrix = baseMatrix ?: Matrix()
                    val bounds = RectF(0f, 0f, working.width.toFloat(), working.height.toFloat())
                    matrix.mapRect(bounds)
                    matrix.postTranslate(-bounds.left, -bounds.top)
                    matrix.postScale(
                        targetW.toFloat() / bounds.width().coerceAtLeast(1f),
                        targetH.toFloat() / bounds.height().coerceAtLeast(1f)
                    )
                    val target = Bitmap.createBitmap(targetW, targetH, outConfig)
                    Canvas(target).drawBitmap(working, matrix, FILTER_PAINT)
                    working.recycle()
                    working = target
                } catch (e: Throwable) {
                    throw CompressStageException(
                        "transform_bitmap",
                        "Gagal rotasi/resize dari ${working.width}x${working.height} ke ${targetW}x${targetH} (orient=$orientation)",
                        e
                    )
                }
            }

            try {
                val out = ByteArrayOutputStream(128 * 1024)
                val ok = working.compress(Bitmap.CompressFormat.JPEG, quality.coerceIn(1, 100), out)
                if (!ok) {
                    throw CompressStageException("encode_jpeg", "Bitmap.compress mengembalikan false")
                }
                val bytes = out.toByteArray()
                if (bytes.size < 2 || bytes[0] != 0xFF.toByte() || bytes[1] != 0xD8.toByte()) {
                    throw CompressStageException("encode_jpeg", "Output JPEG tidak valid (${bytes.size} byte)")
                }
                bytes
            } catch (e: CompressStageException) {
                throw e
            } catch (e: Throwable) {
                throw CompressStageException("encode_jpeg", "Gagal encode JPEG $quality%", e)
            }
        } finally {
            if (!working.isRecycled) {
                working.recycle()
            }
        }

        // Step 4: Inject minimal 74-byte APP1 containing ONLY DateTimeOriginal
        return if (exifInfo.dateTimeOriginal.isNotBlank()) {
            try {
                injectMinimalDateExif(compressedBytes, exifInfo.dateTimeOriginal)
            } catch (e: Exception) {
                throw CompressStageException("inject_exif", "Gagal menyisipkan blok APP1 EXIF", e)
            }
        } else {
            compressedBytes
        }
    }

    private fun buildExifMatrix(orientation: Int): Matrix? {
        val matrix = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.setScale(-1f, 1f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.setRotate(180f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> {
                matrix.setRotate(180f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_TRANSPOSE -> {
                matrix.setRotate(90f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.setRotate(90f)
            ExifInterface.ORIENTATION_TRANSVERSE -> {
                matrix.setRotate(-90f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.setRotate(-90f)
            else -> return null
        }
        return matrix
    }

    private fun queryNameAndLastModified(cr: ContentResolver, uri: Uri): Pair<String, Long> {
        var name: String? = null
        var lastMod = 0L
        try {
            cr.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME, DocumentsContract.Document.COLUMN_LAST_MODIFIED),
                null,
                null,
                null
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    name = cursor.getStringOrNull(OpenableColumns.DISPLAY_NAME)
                    lastMod = cursor.getLongOrDefault(DocumentsContract.Document.COLUMN_LAST_MODIFIED, 0L)
                }
            }
        } catch (_: Exception) {
            try {
                cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        name = cursor.getStringOrNull(OpenableColumns.DISPLAY_NAME)
                    }
                }
            } catch (_: Exception) {
            }
        }
        val finalName = name ?: uri.lastPathSegment?.substringAfterLast('/') ?: "photo.jpg"
        return finalName to lastMod
    }

    private fun Cursor.getStringOrNull(columnName: String): String? {
        val idx = getColumnIndex(columnName)
        return if (idx >= 0 && !isNull(idx)) getString(idx) else null
    }

    private fun Cursor.getLongOrDefault(columnName: String, defaultValue: Long): Long {
        val idx = getColumnIndex(columnName)
        return if (idx >= 0 && !isNull(idx)) getLong(idx) else defaultValue
    }
}
