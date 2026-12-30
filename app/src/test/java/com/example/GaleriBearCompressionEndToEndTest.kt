package com.example

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.net.Uri
import androidx.exifinterface.media.ExifInterface
import androidx.test.core.app.ApplicationProvider
import com.example.engine.GaleriBearImageEngine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.io.FileOutputStream
import kotlin.math.max

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class GaleriBearCompressionEndToEndTest {

    private fun context(): Context = ApplicationProvider.getApplicationContext()

    @Test
    fun compressPhoto_largeRotatedJpegWithGps_producesUpright1152JpegWithOnlyDateTimeOriginal() {
        val ctx = context()
        val cr = ctx.contentResolver
        val srcFile = File.createTempFile("gb_src_rot_", ".jpg", ctx.cacheDir)
        val outFile = File.createTempFile("gb_out_rot_", ".jpg", ctx.cacheDir)

        try {
            // Create a real 2000x1000 landscape JPEG with red left half, blue right half
            val srcBitmap = Bitmap.createBitmap(2000, 1000, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(srcBitmap)
            canvas.drawColor(Color.RED)
            srcBitmap.eraseColor(Color.BLUE)
            FileOutputStream(srcFile).use { fos ->
                assertTrue(srcBitmap.compress(Bitmap.CompressFormat.JPEG, 92, fos))
            }
            srcBitmap.recycle()

            // Write EXIF: Rotate 90, DateTimeOriginal, GPS, Make/Model
            val srcExif = ExifInterface(srcFile.absolutePath)
            srcExif.setAttribute(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_ROTATE_90.toString())
            srcExif.setAttribute(ExifInterface.TAG_DATETIME_ORIGINAL, "2026:12:03 09:30:15")
            srcExif.setAttribute(ExifInterface.TAG_MAKE, "Sony")
            srcExif.setAttribute(ExifInterface.TAG_MODEL, "ILCE-7M4")
            srcExif.setLatLong(-7.0123, 107.8456)
            srcExif.saveAttributes()

            val uri = Uri.fromFile(srcFile)
            val header = GaleriBearImageEngine.readHeaderMetadata(cr, uri)
            val exifInfo = header.exifInfo
            assertEquals("2026:12:03 09:30:15", exifInfo.dateTimeOriginal)
            assertEquals(ExifInterface.ORIENTATION_ROTATE_90, exifInfo.orientation)
            assertEquals(2000, header.rawWidth)
            assertEquals(1000, header.rawHeight)

            val outputName = GaleriBearImageEngine.buildUploadFileName("DSC00725.JPG", exifInfo.dateTimeOriginal, 123L)
            assertEquals("DSC00725.JPG", outputName)

            val compressedBytes = GaleriBearImageEngine.compressPhoto(
                cr = cr,
                uri = uri,
                exifInfo = exifInfo,
                knownRawWidth = header.rawWidth,
                knownRawHeight = header.rawHeight
            )
            assertTrue("Output JPEG must be non-empty", compressedBytes.size > 1000)
            // SOI + APP1 markers right at start
            assertEquals(0xFF.toByte(), compressedBytes[0])
            assertEquals(0xD8.toByte(), compressedBytes[1])
            assertEquals(0xFF.toByte(), compressedBytes[2])
            assertEquals(0xE1.toByte(), compressedBytes[3])

            outFile.writeBytes(compressedBytes)

            // Verify resulting JPEG decodes cleanly and was rotated upright (portrait 576x1152)
            val decoded = BitmapFactory.decodeByteArray(compressedBytes, 0, compressedBytes.size)
            assertNotNull("Compressed JPEG must decode cleanly", decoded)
            decoded!!
            assertEquals(576, decoded.width)
            assertEquals(1152, decoded.height)
            decoded.recycle()

            // Verify resulting EXIF keeps ONLY DateTimeOriginal (no GPS, no Orientation, no Make/Model)
            val outExif = ExifInterface(outFile.absolutePath)
            assertEquals("2026:12:03 09:30:15", outExif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL))
            assertEquals(
                ExifInterface.ORIENTATION_UNDEFINED,
                outExif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_UNDEFINED)
            )
            assertNull(outExif.getAttribute(ExifInterface.TAG_GPS_LATITUDE))
            assertNull(outExif.getAttribute(ExifInterface.TAG_MAKE))
            assertNull(outExif.getAttribute(ExifInterface.TAG_MODEL))
        } finally {
            srcFile.delete()
            outFile.delete()
        }
    }

    @Test
    fun compressPhoto_smallJpeg_doesNotUpscaleAndPreservesValidJpeg() {
        val ctx = context()
        val cr = ctx.contentResolver
        val srcFile = File.createTempFile("gb_src_small_", ".jpg", ctx.cacheDir)
        try {
            val small = Bitmap.createBitmap(640, 480, Bitmap.Config.ARGB_8888)
            small.eraseColor(Color.GREEN)
            FileOutputStream(srcFile).use { fos ->
                assertTrue(small.compress(Bitmap.CompressFormat.JPEG, 90, fos))
            }
            small.recycle()

            val uri = Uri.fromFile(srcFile)
            val exifInfo = GaleriBearImageEngine.readExifInfo(cr, uri)
            val outBytes = GaleriBearImageEngine.compressPhoto(cr, uri, exifInfo)
            val decoded = BitmapFactory.decodeByteArray(outBytes, 0, outBytes.size)
            assertNotNull(decoded)
            decoded!!
            assertEquals(640, decoded.width)
            assertEquals(480, decoded.height)
            assertTrue(max(decoded.width, decoded.height) <= 1152)
            decoded.recycle()
        } finally {
            srcFile.delete()
        }
    }

    @Test
    fun compressPhoto_realBundledJpgDrawable_compressesEndToEnd() {
        val ctx = context()
        val cr = ctx.contentResolver
        val srcFile = File.createTempFile("gb_src_real_", ".jpg", ctx.cacheDir)
        try {
            ctx.resources.openRawResource(R.drawable.img_studio_empty_1796498627455).use { input ->
                FileOutputStream(srcFile).use { output ->
                    input.copyTo(output)
                }
            }
            val uri = Uri.fromFile(srcFile)
            val exifInfo = GaleriBearImageEngine.readExifInfo(cr, uri)
            val outBytes = GaleriBearImageEngine.compressPhoto(cr, uri, exifInfo)
            val decoded = BitmapFactory.decodeByteArray(outBytes, 0, outBytes.size)
            assertNotNull(decoded)
            decoded!!
            assertTrue(max(decoded.width, decoded.height) <= 1152)
            assertTrue(decoded.width > 0 && decoded.height > 0)
            decoded.recycle()
        } finally {
            srcFile.delete()
        }
    }

    @Test
    fun compressPhoto_missingUri_throwsOpenBoundsStreamStage() {
        val ctx = context()
        val missingUri = Uri.fromFile(File(ctx.cacheDir, "does_not_exist_12345.jpg"))
        try {
            GaleriBearImageEngine.compressPhoto(ctx.contentResolver, missingUri, GaleriBearImageEngine.ExifInfo())
            fail("Expected CompressStageException")
        } catch (e: GaleriBearImageEngine.CompressStageException) {
            assertEquals("open_bounds_stream", e.stage)
            assertTrue(e.toDisplayMessage().contains("[open_bounds_stream]"))
        }
    }

    @Test
    fun compressPhoto_corruptBytes_throwsReadBoundsStage() {
        val ctx = context()
        val corruptFile = File.createTempFile("gb_corrupt_", ".jpg", ctx.cacheDir)
        try {
            corruptFile.writeBytes("not a jpeg file".toByteArray())
            val uri = Uri.fromFile(corruptFile)
            GaleriBearImageEngine.compressPhoto(ctx.contentResolver, uri, GaleriBearImageEngine.ExifInfo())
            fail("Expected CompressStageException")
        } catch (e: GaleriBearImageEngine.CompressStageException) {
            assertEquals("read_bounds", e.stage)
            assertTrue(e.toDisplayMessage().contains("[read_bounds]"))
        } finally {
            corruptFile.delete()
        }
    }
}
