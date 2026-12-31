package com.example.ui

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.widget.Toast
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.Logout
import androidx.compose.material.icons.rounded.BatterySaver
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CloudUpload
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.History
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.SignalCellularAlt
import androidx.compose.material.icons.rounded.StopCircle
import androidx.compose.material.icons.rounded.Visibility
import androidx.compose.material.icons.rounded.VisibilityOff
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material.icons.rounded.WifiOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDefaults
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.example.engine.GaleriBearUploadService
import com.example.engine.UploadHistoryEntry
import com.example.engine.UploadHistoryStore
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone

internal const val PANEL_ADMIN_URL = "https://galeribear.web.id/admin/admin"
internal const val KATALOG_URL = "https://galeribear.web.id/"

internal val ControlCornerShape = RoundedCornerShape(12.dp)
internal val CardCornerShape = RoundedCornerShape(18.dp)
internal val PillCornerShape = RoundedCornerShape(999.dp)

// Palette rules: Top-edge highlight, text hierarchy, and status tints
internal val CarbonBg = Color(0xFF09090B)
internal val CarbonSurface = Color(0xFF121215)
internal val CarbonSurfaceElevated = Color(0xFF18181B)
internal val CarbonBorder = Color(0xFF27272A)
internal val CarbonTopHighlight = Color(0xFF3F3F46)
internal val TopHighlightBrush = Brush.verticalGradient(
    colors = listOf(Color(0x1AFFFFFF), Color.Transparent),
    startY = 0f,
    endY = 12f
)

internal val TextWhite = Color(0xFFFFFFFF)
internal val TextSoft = Color(0xFFF4F4F5)
internal val TextMuted = Color(0xFFA1A1AA)
internal val TextDim = Color(0xFF71717A)
internal val CyanSolid = Color(0xFF22D3EE)
internal val CyanLight = Color(0xFF67E8F9)
internal val CyanSoftBg = Color(0x1F22D3EE) // rgba(34,211,238, 0.12)
internal val CyanSoftBorder = Color(0x5922D3EE) // rgba(34,211,238, 0.35)

internal val SuccessAccent = Color(0xFF34D399)
internal val SuccessContainer = Color(0x1F34D399) // rgba(52,211,153, 0.12)
internal val SuccessBorder = Color(0x5934D399)
internal val WarningAccent = Color(0xFFFBBF24)
internal val WarningContainer = Color(0x1FFBBF24) // rgba(251,191,36, 0.12)
internal val WarningBorder = Color(0x59FBBF24)
internal val ErrorAccent = Color(0xFFF87171)
internal val ErrorContainer = Color(0x1FF87171) // rgba(248,113,113, 0.12)
internal val ErrorBorder = Color(0x59F87171)
internal val InfoContainer = Color(0x1F22D3EE)
internal val InfoBorder = Color(0x5922D3EE)

private const val CUSTOM_TAB_TOOLBAR_COLOR = 0xFF161B22.toInt()
private const val CUSTOM_TAB_NAV_BAR_COLOR = 0xFF09090B.toInt()

internal fun openExternalUrl(context: Context, url: String) {
    val parsedUri = Uri.parse(url)
    val scheme = parsedUri.scheme?.lowercase(Locale.ROOT)
    if (scheme != "https" && scheme != "http") {
        Toast.makeText(context, "Tautan tidak valid.", Toast.LENGTH_SHORT).show()
        return
    }
    val launchContext = context.findActivity() ?: context
    val darkSchemeParams = CustomTabColorSchemeParams.Builder()
        .setToolbarColor(CUSTOM_TAB_TOOLBAR_COLOR)
        .setSecondaryToolbarColor(CUSTOM_TAB_TOOLBAR_COLOR)
        .setNavigationBarColor(CUSTOM_TAB_NAV_BAR_COLOR)
        .build()

    val customTabsIntent = CustomTabsIntent.Builder()
        .setColorScheme(CustomTabsIntent.COLOR_SCHEME_DARK)
        .setDefaultColorSchemeParams(darkSchemeParams)
        .setShowTitle(true)
        .setShareState(CustomTabsIntent.SHARE_STATE_OFF)
        .setUrlBarHidingEnabled(true)
        .build()

    if (launchContext !is Activity) {
        customTabsIntent.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }

    try {
        customTabsIntent.launchUrl(launchContext, parsedUri)
    } catch (_: ActivityNotFoundException) {
        try {
            val fallback = Intent(Intent.ACTION_VIEW, parsedUri).apply {
                if (launchContext !is Activity) {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            }
            launchContext.startActivity(fallback)
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(context, "Tidak ada browser untuk membuka tautan.", Toast.LENGTH_SHORT).show()
        }
    }
}

internal tailrec fun Context.findActivity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.findActivity()
    else -> null
}

internal fun isIgnoringBatteryOptimizations(context: Context): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return true
    val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return true
    return pm.isIgnoringBatteryOptimizations(context.packageName)
}

internal fun requestIgnoreBatteryOptimizations(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
    val launchContext = context.findActivity() ?: context
    try {
        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
            data = Uri.parse("package:${context.packageName}")
            if (launchContext !is Activity) {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        launchContext.startActivity(intent)
    } catch (_: Exception) {
        try {
            val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
                if (launchContext !is Activity) {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            }
            launchContext.startActivity(fallback)
        } catch (_: Exception) {
            Toast.makeText(
                context,
                "Buka Pengaturan > Aplikasi > Galeri Bear Upload > Baterai > Tanpa pembatasan.",
                Toast.LENGTH_LONG
            ).show()
        }
    }
}

internal fun Modifier.dashedBorder(
    color: Color,
    cornerRadius: Dp = 12.dp,
    strokeWidth: Dp = 1.dp,
    dashLength: Dp = 6.dp,
    gapLength: Dp = 5.dp
): Modifier = drawBehind {
    val strokePx = strokeWidth.toPx()
    val radiusPx = cornerRadius.toPx()
    val stroke = Stroke(
        width = strokePx,
        pathEffect = PathEffect.dashPathEffect(floatArrayOf(dashLength.toPx(), gapLength.toPx()), 0f)
    )
    drawRoundRect(
        color = color,
        cornerRadius = CornerRadius(radiusPx, radiusPx),
        style = stroke
    )
}

@Composable
internal fun BrandHeader(
    modifier: Modifier = Modifier,
    centered: Boolean = false
) {
    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = if (centered) Arrangement.Center else Arrangement.Start
    ) {
        Box(
            modifier = Modifier
                .size(42.dp)
                .clip(ControlCornerShape)
                .background(
                    Brush.linearGradient(
                        colors = listOf(
                            CyanSolid,
                            Color(0xFF0891B2)
                        )
                    )
                ),
            contentAlignment = Alignment.Center
        ) {
            Icon(
                imageVector = Icons.Rounded.CloudUpload,
                contentDescription = "Ikon Galeri Bear Upload",
                tint = CarbonBg,
                modifier = Modifier.size(22.dp)
            )
        }
        Spacer(Modifier.width(12.dp))
        Column {
            Text(
                text = "Unggah Foto",
                style = MaterialTheme.typography.titleLarge.copy(
                    fontWeight = FontWeight.ExtraBold,
                    letterSpacing = (-0.3).sp
                ),
                color = TextWhite
            )
            Text(
                text = "Admin Galeri Bear",
                style = MaterialTheme.typography.bodySmall.copy(
                    fontSize = 12.sp,
                    lineHeight = 16.sp
                ),
                color = TextMuted
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AdminNavRow(
    onOpenPanelAdmin: () -> Unit,
    onOpenKatalog: () -> Unit,
    modifier: Modifier = Modifier,
    onLogout: (() -> Unit)? = null,
    horizontalArrangement: Arrangement.Horizontal = Arrangement.spacedBy(8.dp)
) {
    FlowRow(
        modifier = modifier,
        horizontalArrangement = horizontalArrangement,
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        NavPillButton(
            text = "Panel Admin",
            leadingIcon = {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = null,
                    tint = CyanLight,
                    modifier = Modifier.size(15.dp)
                )
            },
            contentColor = CyanLight,
            borderColor = CyanSoftBorder,
            containerColor = CyanSoftBg,
            onClick = onOpenPanelAdmin,
            testTag = "panel_admin_button"
        )
        NavPillButton(
            text = "Katalog",
            leadingIcon = null,
            contentColor = CyanLight,
            borderColor = CarbonBorder,
            containerColor = CarbonSurfaceElevated,
            onClick = onOpenKatalog,
            testTag = "katalog_button"
        )
        if (onLogout != null) {
            NavPillButton(
                text = "Keluar",
                leadingIcon = {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.Logout,
                        contentDescription = null,
                        tint = ErrorAccent,
                        modifier = Modifier.size(15.dp)
                    )
                },
                contentColor = ErrorAccent,
                borderColor = ErrorBorder,
                containerColor = ErrorContainer,
                onClick = onLogout,
                testTag = "admin_logout_button"
            )
        }
    }
}

@Composable
private fun NavPillButton(
    text: String,
    leadingIcon: (@Composable () -> Unit)?,
    contentColor: Color,
    borderColor: Color,
    containerColor: Color,
    onClick: () -> Unit,
    testTag: String
) {
    Surface(
        onClick = onClick,
        shape = PillCornerShape,
        color = containerColor,
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier
            .minimumInteractiveComponentSize()
            .testTag(testTag)
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            leadingIcon?.invoke()
            Text(
                text = text,
                style = MaterialTheme.typography.labelMedium.copy(
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold
                ),
                color = contentColor
            )
        }
    }
}

@Composable
internal fun BatteryOptimizationBanner(
    onRequestExempt: () -> Unit,
    modifier: Modifier = Modifier
) {
    Surface(
        onClick = onRequestExempt,
        color = WarningContainer,
        shape = ControlCornerShape,
        border = BorderStroke(1.dp, WarningBorder),
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .testTag("battery_optimization_button")
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.BatterySaver,
                contentDescription = null,
                tint = WarningAccent,
                modifier = Modifier.size(20.dp)
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp)
            ) {
                Text(
                    text = "Nonaktifkan pembatasan baterai",
                    style = MaterialTheme.typography.labelLarge.copy(
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Bold
                    ),
                    color = WarningAccent
                )
                Text(
                    text = "Ketuk agar unggahan latar belakang tidak dihentikan sistem (Xiaomi/HyperOS).",
                    style = MaterialTheme.typography.bodySmall.copy(
                        fontSize = 12.sp,
                        lineHeight = 16.sp
                    ),
                    color = TextMuted
                )
            }
        }
    }
}

@Composable
internal fun WarningNoticeBanner(
    text: String,
    modifier: Modifier = Modifier
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(ControlCornerShape)
            .background(WarningContainer)
            .border(1.dp, WarningBorder, ControlCornerShape)
            .padding(horizontal = 12.dp, vertical = 10.dp)
            .semantics { liveRegion = LiveRegionMode.Polite }
            .testTag("duplicate_warning_banner"),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Icon(
            imageVector = Icons.Rounded.WarningAmber,
            contentDescription = null,
            tint = WarningAccent,
            modifier = Modifier
                .padding(top = 1.dp)
                .size(18.dp)
        )
        Text(
            text = text,
            style = MaterialTheme.typography.bodySmall.copy(
                fontSize = 12.sp,
                lineHeight = 17.sp
            ),
            color = WarningAccent
        )
    }
}

@Composable
internal fun LogoutConfirmDialog(
    onDismiss: () -> Unit,
    onConfirm: () -> Unit
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = CarbonSurface,
        shape = CardCornerShape,
        title = {
            Text(
                text = "Keluar dari Admin?",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                color = TextWhite
            )
        },
        text = {
            Text(
                text = "Token admin dan sesi Google Drive di perangkat ini akan dihapus. Anda perlu masuk lagi dengan password admin.",
                style = MaterialTheme.typography.bodyMedium,
                color = TextMuted
            )
        },
        confirmButton = {
            TextButton(
                onClick = onConfirm,
                modifier = Modifier.testTag("logout_confirm_button")
            ) {
                Text(
                    text = "Keluar",
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.Bold),
                    color = ErrorAccent
                )
            }
        },
        dismissButton = {
            TextButton(
                onClick = onDismiss,
                modifier = Modifier.testTag("logout_cancel_button")
            ) {
                Text(
                    text = "Batal",
                    style = MaterialTheme.typography.labelLarge,
                    color = TextDim
                )
            }
        }
    )
}

@Composable
internal fun CellularWarningDialog(
    onDismiss: () -> Unit,
    onProceed: () -> Unit
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = CarbonSurface,
        shape = CardCornerShape,
        icon = {
            Icon(
                imageVector = Icons.Rounded.SignalCellularAlt,
                contentDescription = null,
                tint = WarningAccent,
                modifier = Modifier.size(28.dp)
            )
        },
        title = {
            Text(
                text = "Memakai Data Seluler",
                style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold),
                color = TextWhite
            )
        },
        text = {
            Text(
                text = "Wi-Fi tidak terhubung. Unggahan foto akan memakai kuota data seluler Anda. Lanjutkan?",
                style = MaterialTheme.typography.bodyMedium,
                color = TextMuted
            )
        },
        confirmButton = {
            TextButton(
                onClick = onProceed,
                modifier = Modifier.testTag("cellular_proceed_button")
            ) {
                Text(
                    text = "Lanjutkan",
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.Bold),
                    color = CyanLight
                )
            }
        },
        dismissButton = {
            TextButton(
                onClick = onDismiss,
                modifier = Modifier.testTag("cellular_cancel_button")
            ) {
                Text(
                    text = "Batal",
                    style = MaterialTheme.typography.labelLarge,
                    color = TextDim
                )
            }
        }
    )
}

@Composable
internal fun UploadHistoryCard(
    entries: List<UploadHistoryEntry>,
    onClear: () -> Unit,
    modifier: Modifier = Modifier
) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .clip(CardCornerShape)
            .background(CarbonSurface)
            .border(1.dp, CarbonBorder, CardCornerShape)
            .drawBehind {
                drawLine(
                    color = CarbonTopHighlight,
                    start = androidx.compose.ui.geometry.Offset(0f, 0f),
                    end = androidx.compose.ui.geometry.Offset(size.width, 0f),
                    strokeWidth = 1.dp.toPx()
                )
            }
            .testTag("upload_history_card")
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.History,
                        contentDescription = null,
                        tint = CyanLight,
                        modifier = Modifier.size(18.dp)
                    )
                    Text(
                        text = "Riwayat Unggahan (${entries.size})",
                        style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.Bold),
                        color = TextWhite
                    )
                }
                IconButton(
                    onClick = onClear,
                    modifier = Modifier.testTag("clear_history_button")
                ) {
                    Icon(
                        imageVector = Icons.Rounded.DeleteOutline,
                        contentDescription = "Hapus riwayat unggahan",
                        tint = TextDim,
                        modifier = Modifier.size(18.dp)
                    )
                }
            }

            entries.forEachIndexed { idx, entry ->
                if (idx > 0) {
                    HorizontalDivider(
                        thickness = 1.dp,
                        color = CarbonBorder.copy(alpha = 0.6f)
                    )
                }
                UploadHistoryRow(entry)
            }
        }
    }
}

@Composable
private fun UploadHistoryRow(entry: UploadHistoryEntry) {
    val (statusLabel, statusColor) = when (entry.status) {
        "ok" -> "Berhasil" to SuccessAccent
        "partial" -> "Sebagian gagal" to ErrorAccent
        "sync_failed" -> "Sync gagal" to WarningAccent
        "stopped" -> "Dijeda" to WarningAccent
        else -> "Selesai" to SuccessAccent
    }
    val duration = GaleriBearUploadService.formatDuration(entry.durationMs)
    val speed = if (entry.avgKbPerSec > 0) {
        " • ${GaleriBearUploadService.formatSpeed(entry.avgKbPerSec.toDouble())}"
    } else {
        ""
    }
    val timeStr = UploadHistoryStore.formatTimestamp(entry.timestampMs)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(3.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = "${entry.formattedDate} • ${entry.lokasi}",
                style = MaterialTheme.typography.labelLarge.copy(
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold
                ),
                color = TextSoft,
                modifier = Modifier.weight(1f)
            )
            Text(
                text = statusLabel,
                style = MaterialTheme.typography.labelSmall.copy(
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold
                ),
                color = statusColor
            )
        }
        Text(
            text = "${entry.uploaded} masuk, ${entry.skipped} lewat, ${entry.failed} gagal • $duration$speed",
            style = MaterialTheme.typography.bodySmall.copy(fontSize = 12.sp),
            color = TextMuted
        )
        Text(
            text = buildString {
                append(entry.modeLabel)
                if (timeStr.isNotBlank()) {
                    append(" • ")
                    append(timeStr)
                }
            },
            style = MaterialTheme.typography.bodySmall.copy(fontSize = 11.sp),
            color = TextDim
        )
    }
}

@Composable
internal fun AdminLoginCard(
    passwordInput: String,
    isLoading: Boolean,
    errorMessage: String?,
    sessionExpired: Boolean,
    onPasswordChange: (String) -> Unit,
    onSubmit: () -> Unit,
    modifier: Modifier = Modifier
) {
    var passwordVisible by remember { mutableStateOf(false) }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .clip(CardCornerShape)
            .background(CarbonSurface)
            .border(1.dp, CarbonBorder, CardCornerShape)
            .drawBehind {
                drawLine(
                    color = CarbonTopHighlight,
                    start = androidx.compose.ui.geometry.Offset(0f, 0f),
                    end = androidx.compose.ui.geometry.Offset(size.width, 0f),
                    strokeWidth = 1.dp.toPx()
                )
            }
    ) {
        Column(
            modifier = Modifier.padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(
                    text = "Masuk Admin",
                    style = MaterialTheme.typography.titleMedium.copy(
                        fontSize = 17.sp,
                        fontWeight = FontWeight.Bold
                    ),
                    color = TextWhite
                )
                Text(
                    text = "Gunakan password admin galeribear.web.id untuk mulai mengunggah foto.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = TextMuted
                )
            }

            if (sessionExpired && errorMessage == null) {
                InlineBanner(
                    text = "Sesi admin berakhir. Silakan masuk kembali.",
                    isError = true
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = "Password Admin",
                    style = MaterialTheme.typography.labelLarge.copy(
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold
                    ),
                    color = TextSoft
                )
                OutlinedTextField(
                    value = passwordInput,
                    onValueChange = onPasswordChange,
                    placeholder = {
                        Text(
                            text = "Masukkan password admin",
                            color = TextDim,
                            style = MaterialTheme.typography.bodyLarge
                        )
                    },
                    singleLine = true,
                    shape = ControlCornerShape,
                    textStyle = MaterialTheme.typography.bodyLarge,
                    visualTransformation = if (passwordVisible) {
                        VisualTransformation.None
                    } else {
                        PasswordVisualTransformation()
                    },
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        imeAction = ImeAction.Done
                    ),
                    keyboardActions = KeyboardActions(
                        onDone = {
                            if (!isLoading) onSubmit()
                        }
                    ),
                    trailingIcon = {
                        IconButton(
                            onClick = { passwordVisible = !passwordVisible },
                            modifier = Modifier.testTag("toggle_password_visibility")
                        ) {
                            Icon(
                                imageVector = if (passwordVisible) {
                                    Icons.Rounded.VisibilityOff
                                } else {
                                    Icons.Rounded.Visibility
                                },
                                contentDescription = if (passwordVisible) {
                                    "Sembunyikan password"
                                } else {
                                    "Tampilkan password"
                                },
                                tint = TextMuted
                            )
                        }
                    },
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = CyanSolid,
                        unfocusedBorderColor = CarbonBorder,
                        focusedContainerColor = CarbonSurfaceElevated,
                        unfocusedContainerColor = CarbonSurfaceElevated,
                        focusedTextColor = TextWhite,
                        unfocusedTextColor = TextSoft,
                        cursorColor = CyanSolid
                    ),
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("admin_password_input")
                )
            }

            if (errorMessage != null) {
                InlineBanner(text = errorMessage, isError = true)
            }

            Button(
                onClick = onSubmit,
                enabled = !isLoading,
                colors = ButtonDefaults.buttonColors(
                    containerColor = CyanSolid,
                    contentColor = CarbonBg,
                    disabledContainerColor = CyanSolid.copy(alpha = 0.45f),
                    disabledContentColor = CarbonBg.copy(alpha = 0.7f)
                ),
                shape = ControlCornerShape,
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 52.dp)
                    .testTag("admin_login_button")
            ) {
                if (isLoading) {
                    CircularProgressIndicator(
                        color = CarbonBg,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(18.dp)
                    )
                    Spacer(Modifier.width(10.dp))
                }
                Text(
                    text = if (isLoading) "Memproses..." else "Masuk Admin",
                    style = MaterialTheme.typography.titleMedium.copy(
                        fontWeight = FontWeight.ExtraBold
                    ),
                    textAlign = TextAlign.Center
                )
            }
        }
    }
}

@Composable
private fun InlineBanner(
    text: String,
    isError: Boolean
) {
    val container = if (isError) ErrorContainer else InfoContainer
    val border = if (isError) ErrorBorder else InfoBorder
    val content = if (isError) ErrorAccent else CyanLight

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(ControlCornerShape)
            .background(container)
            .border(1.dp, border, ControlCornerShape)
            .padding(horizontal = 12.dp, vertical = 10.dp)
            .semantics { liveRegion = LiveRegionMode.Polite },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Icon(
            imageVector = if (isError) Icons.Rounded.ErrorOutline else Icons.Rounded.Info,
            contentDescription = null,
            tint = content,
            modifier = Modifier.size(18.dp)
        )
        Text(
            text = text,
            style = MaterialTheme.typography.bodyMedium.copy(
                fontSize = 13.sp,
                lineHeight = 18.sp
            ),
            color = content
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
internal fun GaleriBearDatePickerDialog(
    currentDateInput: String,
    onDismiss: () -> Unit,
    onDateSelected: (String) -> Unit
) {
    val initialMillis = remember(currentDateInput) {
        parseDdMmYyyyToUtcMillis(currentDateInput) ?: todayUtcMillis()
    }
    val datePickerState = rememberDatePickerState(initialSelectedDateMillis = initialMillis)
    val pickerColors = DatePickerDefaults.colors(
        containerColor = CarbonSurface,
        titleContentColor = TextMuted,
        headlineContentColor = TextWhite,
        weekdayContentColor = TextMuted,
        subheadContentColor = TextSoft,
        yearContentColor = TextSoft,
        currentYearContentColor = CyanSolid,
        selectedYearContentColor = CarbonBg,
        selectedYearContainerColor = CyanSolid,
        dayContentColor = TextSoft,
        selectedDayContentColor = CarbonBg,
        selectedDayContainerColor = CyanSolid,
        todayContentColor = CyanSolid,
        todayDateBorderColor = CyanSolid,
        navigationContentColor = TextWhite
    )

    DatePickerDialog(
        onDismissRequest = onDismiss,
        shape = CardCornerShape,
        colors = pickerColors,
        confirmButton = {
            TextButton(
                onClick = {
                    val millis = datePickerState.selectedDateMillis
                    if (millis != null) {
                        onDateSelected(formatUtcMillisToDdMmYyyy(millis))
                    } else {
                        onDismiss()
                    }
                },
                modifier = Modifier.testTag("date_picker_confirm_button")
            ) {
                Text(
                    text = "Pilih",
                    style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.Bold),
                    color = CyanLight
                )
            }
        },
        dismissButton = {
            TextButton(
                onClick = onDismiss,
                modifier = Modifier.testTag("date_picker_cancel_button")
            ) {
                Text(
                    text = "Batal",
                    style = MaterialTheme.typography.labelLarge,
                    color = TextDim
                )
            }
        }
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            DatePicker(
                state = datePickerState,
                colors = pickerColors,
                showModeToggle = true
            )
            FlowRow(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                SecondaryPhotoButton(
                    text = "Kemarin",
                    enabled = true,
                    onClick = { onDateSelected(formatUtcMillisToDdMmYyyy(yesterdayUtcMillis())) },
                    testTag = "date_picker_yesterday_button"
                )
                SecondaryPhotoButton(
                    text = "Hari ini",
                    enabled = true,
                    onClick = { onDateSelected(formatUtcMillisToDdMmYyyy(todayUtcMillis())) },
                    testTag = "date_picker_today_button"
                )
            }
        }
    }
}

@Composable
internal fun StatusLogCard(
    message: String,
    isBusy: Boolean,
    isConfirmed: Boolean,
    progressValue: Float,
    progressMax: Float,
    modifier: Modifier = Modifier,
    isWaitingForNetwork: Boolean = false,
    onStopUpload: (() -> Unit)? = null,
    onDismiss: (() -> Unit)? = null
) {
    val lower = message.lowercase(Locale.forLanguageTag("id-ID"))
    val isWarning = (isBusy && isWaitingForNetwork) || (!isBusy && (
        lower.contains("dihentikan") ||
            lower.contains("dijeda")
        ))
    val isError = !isBusy && !isWarning && (
        lower.contains("gagal") ||
            lower.contains("dibatalkan") ||
            lower.contains("ditolak") ||
            lower.contains("kosong") ||
            lower.contains("lengkapi tanggal") ||
            lower.contains("tidak valid")
        )
    val isSuccess = !isBusy && (lower.startsWith("selesai") || lower.startsWith("sinkronisasi terkirim"))

    val containerColor = when {
        isError -> ErrorContainer
        isWarning -> WarningContainer
        isSuccess -> SuccessContainer
        isConfirmed || isBusy -> InfoContainer
        else -> CarbonSurfaceElevated
    }
    val borderColor = when {
        isError -> ErrorBorder
        isWarning -> WarningBorder
        isSuccess -> SuccessBorder
        isConfirmed || isBusy -> InfoBorder
        else -> CarbonBorder
    }
    val accentColor = when {
        isError -> ErrorAccent
        isWarning -> WarningAccent
        isSuccess -> SuccessAccent
        isConfirmed || isBusy -> CyanLight
        else -> TextMuted
    }
    val headerLabel = when {
        isBusy && isWaitingForNetwork -> "Menunggu Jaringan"
        isBusy -> "Progres Unggahan"
        isError -> "Perlu Perhatian"
        isWarning -> "Dijeda"
        isSuccess -> "Berhasil"
        isConfirmed -> "Konfirmasi Unggahan"
        else -> "Status"
    }
    val iconVector = when {
        isBusy && isWaitingForNetwork -> Icons.Rounded.WifiOff
        isError -> Icons.Rounded.ErrorOutline
        isWarning -> Icons.Rounded.WarningAmber
        isSuccess -> Icons.Rounded.CheckCircle
        isBusy -> Icons.Rounded.CloudUpload
        else -> Icons.Rounded.Info
    }

    val safeFraction = if (progressMax > 0f) (progressValue / progressMax).coerceIn(0f, 1f) else 0f
    val percent = (safeFraction * 100f).toInt()

    Box(
        modifier = modifier
            .fillMaxWidth()
            .clip(ControlCornerShape)
            .background(containerColor)
            .border(1.dp, borderColor, ControlCornerShape)
            .drawBehind {
                drawLine(
                    color = CarbonTopHighlight,
                    start = androidx.compose.ui.geometry.Offset(0f, 0f),
                    end = androidx.compose.ui.geometry.Offset(size.width, 0f),
                    strokeWidth = 1.dp.toPx()
                )
            }
            .semantics { liveRegion = LiveRegionMode.Polite }
            .testTag("status_log_card")
    ) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Icon(
                        imageVector = iconVector,
                        contentDescription = null,
                        tint = accentColor,
                        modifier = Modifier.size(18.dp)
                    )
                    Text(
                        text = headerLabel,
                        style = MaterialTheme.typography.titleSmall.copy(
                            fontWeight = FontWeight.Bold
                        ),
                        color = accentColor
                    )
                }
                if (isBusy && progressMax > 0f) {
                    Text(
                        text = "$percent%",
                        style = MaterialTheme.typography.titleSmall.copy(
                            fontWeight = FontWeight.ExtraBold
                        ),
                        color = if (isWaitingForNetwork) WarningAccent else CyanLight
                    )
                } else if (!isBusy && onDismiss != null) {
                    IconButton(
                        onClick = onDismiss,
                        modifier = Modifier.testTag("status_card_dismiss_button")
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Tutup notifikasi",
                            tint = accentColor,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
            }

            if (isBusy) {
                LinearProgressIndicator(
                    progress = { safeFraction },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(10.dp)
                        .clip(PillCornerShape),
                    color = CyanSolid,
                    trackColor = CarbonSurfaceElevated,
                    strokeCap = StrokeCap.Round
                )
            }

            Text(
                text = message,
                style = MaterialTheme.typography.bodyMedium.copy(
                    fontSize = 14.sp,
                    lineHeight = 20.sp
                ),
                color = TextSoft
            )

            if (isBusy && onStopUpload != null) {
                OutlinedButton(
                    onClick = onStopUpload,
                    shape = ControlCornerShape,
                    border = BorderStroke(1.dp, ErrorBorder),
                    colors = ButtonDefaults.outlinedButtonColors(
                        containerColor = ErrorContainer,
                        contentColor = ErrorAccent
                    ),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .testTag("stop_upload_button")
                ) {
                    Icon(
                        imageVector = Icons.Rounded.StopCircle,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp)
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = "Stop unggahan",
                        style = MaterialTheme.typography.labelLarge.copy(
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Bold
                        )
                    )
                }
            }
        }
    }
}

@Composable
internal fun SecondaryPhotoButton(
    text: String,
    enabled: Boolean,
    onClick: () -> Unit,
    testTag: String,
    modifier: Modifier = Modifier
) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        shape = ControlCornerShape,
        border = BorderStroke(
            width = 1.dp,
            color = if (enabled) CyanSoftBorder else CarbonBorder
        ),
        colors = ButtonDefaults.outlinedButtonColors(
            containerColor = if (enabled) CyanSoftBg else CarbonSurfaceElevated,
            contentColor = if (enabled) CyanLight else TextDim,
            disabledContainerColor = CarbonSurfaceElevated,
            disabledContentColor = TextDim.copy(alpha = 0.5f)
        ),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 12.dp),
        modifier = modifier
            .heightIn(min = 48.dp)
            .testTag(testTag)
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelLarge.copy(
                fontSize = 14.sp,
                lineHeight = 18.sp,
                fontWeight = FontWeight.Bold
            ),
            textAlign = TextAlign.Center
        )
    }
}

private fun parseDdMmYyyyToUtcMillis(dateStr: String): Long? {
    val match = Regex("^(\\d{2})/(\\d{2})/(20\\d{2})$").find(dateStr.trim()) ?: return null
    val (d, mo, y) = match.destructured
    return try {
        val cal = Calendar.getInstance(TimeZone.getTimeZone("UTC")).apply {
            isLenient = false
            clear()
            set(y.toInt(), mo.toInt() - 1, d.toInt(), 0, 0, 0)
        }
        cal.timeInMillis
    } catch (_: Exception) {
        null
    }
}

private fun todayUtcMillis(): Long {
    val local = Calendar.getInstance()
    return Calendar.getInstance(TimeZone.getTimeZone("UTC")).apply {
        clear()
        set(local.get(Calendar.YEAR), local.get(Calendar.MONTH), local.get(Calendar.DAY_OF_MONTH), 0, 0, 0)
    }.timeInMillis
}

private fun yesterdayUtcMillis(): Long {
    val local = Calendar.getInstance().apply { add(Calendar.DAY_OF_MONTH, -1) }
    return Calendar.getInstance(TimeZone.getTimeZone("UTC")).apply {
        clear()
        set(local.get(Calendar.YEAR), local.get(Calendar.MONTH), local.get(Calendar.DAY_OF_MONTH), 0, 0, 0)
    }.timeInMillis
}

private fun formatUtcMillisToDdMmYyyy(millis: Long): String {
    val formatter = SimpleDateFormat("dd/MM/yyyy", Locale("id", "ID")).apply {
        timeZone = TimeZone.getTimeZone("UTC")
    }
    return formatter.format(millis)
}
