package com.example

import com.example.engine.GaleriBearImageEngine
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GaleriBearImageEngineTest {

    @Test
    fun buildUploadFileName_preservesOriginalGalleryName() {
        val result = GaleriBearImageEngine.buildUploadFileName(
            originalName = "DSC_0123.JPG",
            exifDate = "2026:12:31 08:15:42",
            lastModifiedMs = 1700000000000L
        )
        assertEquals("DSC_0123.JPG", result)
    }

    @Test
    fun buildUploadFileName_stripsPathSegmentsAndKeepsExtension() {
        val result = GaleriBearImageEngine.buildUploadFileName(
            originalName = "DCIM/100SONY/IMG_99.jpeg",
            exifDate = "",
            lastModifiedMs = 1767168000123L
        )
        assertEquals("IMG_99.jpeg", result)
        assertEquals("photo.jpg", GaleriBearImageEngine.buildUploadFileName("   "))
    }

    @Test
    fun isAllowedJpgName_filtersOnlyJpgAndIgnoresAppleDouble() {
        assertTrue(GaleriBearImageEngine.isAllowedJpgName("IMG_001.jpg"))
        assertTrue(GaleriBearImageEngine.isAllowedJpgName("IMG_002.JPEG"))
        assertFalse(GaleriBearImageEngine.isAllowedJpgName("._IMG_001.jpg"))
        assertFalse(GaleriBearImageEngine.isAllowedJpgName("._photo.jpeg"))
        assertFalse(GaleriBearImageEngine.isAllowedJpgName("photo.png"))
        assertFalse(GaleriBearImageEngine.isAllowedJpgName("doc.pdf"))
        assertFalse(GaleriBearImageEngine.isAllowedJpgName("video.mp4"))
    }

    @Test
    fun driveQuote_escapesBackslashAndSingleQuote() {
        assertEquals("'Folder\\\\O\\'Brien'", GaleriBearImageEngine.driveQuote("Folder\\O'Brien"))
        assertEquals("'31-12-2026 Cijapati'", GaleriBearImageEngine.driveQuote("31-12-2026 Cijapati"))
    }

    @Test
    fun naturalNameComparator_ordersNumericSuffixesCorrectly() {
        val sorted = listOf("IMG_10.jpg", "IMG_2.jpg", "IMG_1.jpg", "img_3.jpg")
            .sortedWith(GaleriBearImageEngine.naturalNameComparator)
        assertEquals(listOf("IMG_1.jpg", "IMG_2.jpg", "img_3.jpg", "IMG_10.jpg"), sorted)
    }

    @Test
    fun buildMinimalExifApp1_matches74ByteUploadHtmlSpec() {
        val date = "2026:12:31 08:15:42"
        val block = GaleriBearImageEngine.buildMinimalExifApp1(date)
        assertNotNull(block)
        block!!
        assertEquals(74, block.size)
        // APP1 marker FF E1, segment length 00 48 (72)
        assertEquals(0xFF.toByte(), block[0])
        assertEquals(0xE1.toByte(), block[1])
        assertEquals(0x00.toByte(), block[2])
        assertEquals(0x48.toByte(), block[3])
        // "Exif\0\0"
        assertEquals("Exif", String(block, 4, 4, Charsets.US_ASCII))
        assertEquals(0.toByte(), block[8])
        assertEquals(0.toByte(), block[9])
        // TIFF header "II" 42 offset 8
        assertEquals("II", String(block, 10, 2, Charsets.US_ASCII))
        assertEquals(42.toByte(), block[12])
        assertEquals(8.toByte(), block[14])
        // IFD0 count=1, tag=0x8769, type=4, count=1, val=26
        assertEquals(0x69.toByte(), block[20])
        assertEquals(0x87.toByte(), block[21])
        assertEquals(26.toByte(), block[28])
        // SubIFD count=1, tag=0x9003, type=2, count=20, val=44
        assertEquals(0x03.toByte(), block[38])
        assertEquals(0x90.toByte(), block[39])
        assertEquals(44.toByte(), block[46])
        // DateTimeOriginal ASCII string + null terminator
        assertEquals(date, String(block, 54, 19, Charsets.US_ASCII))
        assertEquals(0.toByte(), block[73])
        // Rejects invalid date
        assertNull(GaleriBearImageEngine.buildMinimalExifApp1("invalid"))
    }

    @Test
    fun injectMinimalDateExif_insertsRightAfterSoi() {
        val fakeJpeg = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte(), 0x00, 0x02)
        val out = GaleriBearImageEngine.injectMinimalDateExif(fakeJpeg, "2026:12:31 08:15:42")
        assertEquals(fakeJpeg.size + 74, out.size)
        assertEquals(0xFF.toByte(), out[0])
        assertEquals(0xD8.toByte(), out[1])
        assertEquals(0xFF.toByte(), out[2])
        assertEquals(0xE1.toByte(), out[3])
        assertEquals(0xFF.toByte(), out[76])
        assertEquals(0xE0.toByte(), out[77])
    }
}
