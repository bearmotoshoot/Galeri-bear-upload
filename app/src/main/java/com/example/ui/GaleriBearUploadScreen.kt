package com.example.ui

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CalendarMonth
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun GaleriBearUploadScreen(
    viewModel: GaleriBearUploadViewModel = viewModel()
) {
    val state by viewModel.state.collectAsStateWithLifecycle()
    val context = LocalContext.current

    val imagePickerLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        if (uris.isNotEmpty()) {
            viewModel.onPhotosPicked(uris, context)
        }
    }

    val folderPickerLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocumentTree()
    ) { treeUri ->
        if (treeUri != null) {
            viewModel.onFolderPicked(treeUri, context)
        }
    }

    val driveAuthLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartIntentSenderForResult()
    ) { result ->
        viewModel.onDriveAuthorizationResult(
            context = context,
            resultCode = result.resultCode,
            data = result.data
        )
    }

    val notificationPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission()
    ) { _ ->
        // Proceed with upload regardless of notification permission grant/deny.
        viewModel.startUploadProcess(context)
    }

    LaunchedEffect(viewModel) {
        viewModel.authRequest.collect { request ->
            try {
                driveAuthLauncher.launch(request)
            } catch (e: Exception) {
                viewModel.onDriveAuthorizationLaunchFailed(e)
            }
        }
    }

    // Pressing Back during an active upload moves the app to background so ViewModel keeps running.
    BackHandler(enabled = state.isBusy) {
        Toast.makeText(
            context,
            "Unggahan tetap berjalan di latar belakang.",
            Toast.LENGTH_SHORT
        ).show()
        context.findActivity()?.moveTaskToBack(true)
    }

    var locationExpanded by remember { mutableStateOf(false) }
    var modeExpanded by remember { mutableStateOf(false) }
    var showDatePicker by remember { mutableStateOf(false) }
    var showLogoutDialog by remember { mutableStateOf(false) }
    var isBatteryIgnored by remember { mutableStateOf(isIgnoringBatteryOptimizations(context)) }

    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner, context) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                isBatteryIgnored = isIgnoringBatteryOptimizations(context)
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }

    val openPanelAdmin = { openExternalUrl(context, PANEL_ADMIN_URL) }
    val openKatalog = { openExternalUrl(context, KATALOG_URL) }

    val fieldColors = OutlinedTextFieldDefaults.colors(
        focusedBorderColor = MaterialTheme.colorScheme.primary,
        unfocusedBorderColor = MaterialTheme.colorScheme.outline,
        disabledBorderColor = MaterialTheme.colorScheme.outlineVariant,
        focusedContainerColor = MaterialTheme.colorScheme.surfaceVariant,
        unfocusedContainerColor = MaterialTheme.colorScheme.surfaceVariant,
        disabledContainerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.65f),
        focusedTextColor = MaterialTheme.colorScheme.onSurface,
        unfocusedTextColor = MaterialTheme.colorScheme.onSurface,
        disabledTextColor = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.6f),
        focusedTrailingIconColor = MaterialTheme.colorScheme.primary,
        unfocusedTrailingIconColor = MaterialTheme.colorScheme.onSurfaceVariant,
        disabledTrailingIconColor = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.45f)
    )

    val bgColor = MaterialTheme.colorScheme.background

    if (showDatePicker) {
        GaleriBearDatePickerDialog(
            currentDateInput = state.dateInput,
            onDismiss = { showDatePicker = false },
            onDateSelected = { formatted ->
                viewModel.updateDateInput(formatted)
                showDatePicker = false
            }
        )
    }

    if (showLogoutDialog) {
        LogoutConfirmDialog(
            onDismiss = { showLogoutDialog = false },
            onConfirm = {
                showLogoutDialog = false
                viewModel.logoutAdmin()
            }
        )
    }

    if (state.showCellularWarning) {
        CellularWarningDialog(
            onDismiss = viewModel::dismissCellularWarning,
            onProceed = { viewModel.confirmCellularUpload(context) }
        )
    }

    Scaffold(
        containerColor = bgColor,
        contentWindowInsets = WindowInsets(0, 0, 0, 0),
        modifier = Modifier
            .fillMaxSize()
            .drawBehind {
                drawRect(color = bgColor)
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(
                            Color(0xFF29D3E6).copy(alpha = 0.14f),
                            Color(0xFF0EA5B7).copy(alpha = 0.05f),
                            Color.Transparent
                        ),
                        center = Offset(size.width * 0.5f, 0f),
                        radius = size.maxDimension * 0.54f
                    ),
                    center = Offset(size.width * 0.5f, 0f),
                    radius = size.maxDimension * 0.54f
                )
                drawCircle(
                    brush = Brush.radialGradient(
                        colors = listOf(
                            Color(0xFF0C8FA3).copy(alpha = 0.09f),
                            Color.Transparent
                        ),
                        center = Offset(size.width * 0.92f, size.height * 0.88f),
                        radius = size.maxDimension * 0.45f
                    ),
                    center = Offset(size.width * 0.92f, size.height * 0.88f),
                    radius = size.maxDimension * 0.45f
                )
            }
    ) { _ ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding(),
            contentAlignment = if (!state.isAdminLoggedIn) Alignment.Center else Alignment.TopCenter
        ) {
            if (!state.isAdminLoggedIn) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 20.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    Column(
                        modifier = Modifier.widthIn(max = 460.dp),
                        verticalArrangement = Arrangement.spacedBy(20.dp),
                        horizontalAlignment = Alignment.CenterHorizontally
                    ) {
                        BrandHeader(centered = true)

                        AdminLoginCard(
                            passwordInput = state.adminPasswordInput,
                            isLoading = state.isLoadingAdmin,
                            errorMessage = state.adminError,
                            sessionExpired = state.sessionExpired,
                            onPasswordChange = viewModel::updateAdminPassword,
                            onSubmit = viewModel::loginAdmin
                        )

                        AdminNavRow(
                            onOpenPanelAdmin = openPanelAdmin,
                            onOpenKatalog = openKatalog,
                            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally)
                        )
                    }
                }
            } else {
                Column(
                    modifier = Modifier
                        .widthIn(max = 520.dp)
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 18.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp)
                ) {
                    // Header & Nav row matching upload.html
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        BrandHeader(modifier = Modifier.fillMaxWidth())
                        AdminNavRow(
                            onOpenPanelAdmin = openPanelAdmin,
                            onOpenKatalog = openKatalog,
                            onLogout = {
                                if (!state.isBusy) {
                                    showLogoutDialog = true
                                } else {
                                    Toast.makeText(
                                        context,
                                        "Hentikan unggahan terlebih dahulu sebelum keluar.",
                                        Toast.LENGTH_SHORT
                                    ).show()
                                }
                            },
                            modifier = Modifier.fillMaxWidth()
                        )
                    }

                    if (!isBatteryIgnored) {
                        BatteryOptimizationBanner(
                            onRequestExempt = { requestIgnoreBatteryOptimizations(context) }
                        )
                    }

                    // Main Upload Form Card
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(CardCornerShape)
                            .background(CarbonSurface)
                            .border(BorderStroke(1.dp, CarbonBorder), CardCornerShape)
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
                            modifier = Modifier.padding(16.dp),
                            verticalArrangement = Arrangement.spacedBy(16.dp)
                        ) {
                            // 1. Tanggal
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                FormSectionLabel("Tanggal")
                                Box(modifier = Modifier.fillMaxWidth()) {
                                    OutlinedTextField(
                                        value = state.dateInput,
                                        onValueChange = {},
                                        readOnly = true,
                                        enabled = !state.isBusy,
                                        placeholder = {
                                            Text(
                                                text = "hh/bb/tttt",
                                                color = Color(0xFF6F7E90),
                                                style = MaterialTheme.typography.bodyLarge
                                            )
                                        },
                                        singleLine = true,
                                        shape = ControlCornerShape,
                                        textStyle = MaterialTheme.typography.bodyLarge,
                                        trailingIcon = {
                                            IconButton(
                                                onClick = { if (!state.isBusy) showDatePicker = true },
                                                enabled = !state.isBusy,
                                                modifier = Modifier.testTag("date_picker_icon_button")
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.CalendarMonth,
                                                    contentDescription = "Buka kalender",
                                                    tint = if (!state.isBusy) {
                                                        MaterialTheme.colorScheme.primary
                                                    } else {
                                                        MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.45f)
                                                    }
                                                )
                                            }
                                        },
                                        colors = fieldColors,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .testTag("date_input")
                                    )
                                    Box(
                                        modifier = Modifier
                                            .matchParentSize()
                                            .clip(ControlCornerShape)
                                            .clickable(
                                                enabled = !state.isBusy,
                                                role = Role.Button,
                                                onClickLabel = "Pilih tanggal",
                                                interactionSource = remember { MutableInteractionSource() },
                                                indication = ripple(color = MaterialTheme.colorScheme.primary),
                                                onClick = { showDatePicker = true }
                                            )
                                    )
                                }
                                if (state.dayOfWeekLabel.isNotBlank()) {
                                    val isInvalid = state.dayOfWeekLabel.contains("tidak valid", ignoreCase = true)
                                    Text(
                                        text = state.dayOfWeekLabel,
                                        style = MaterialTheme.typography.bodyMedium.copy(
                                            fontSize = 13.sp,
                                            fontWeight = FontWeight.SemiBold
                                        ),
                                        color = if (isInvalid) {
                                            MaterialTheme.colorScheme.error
                                        } else {
                                            MaterialTheme.colorScheme.primary
                                        },
                                        modifier = Modifier.padding(top = 2.dp)
                                    )
                                }
                            }

                            // 2. Lokasi
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                FormSectionLabel("Lokasi")
                                ExposedDropdownMenuBox(
                                    expanded = locationExpanded && !state.isBusy,
                                    onExpandedChange = {
                                        if (!state.isBusy) locationExpanded = !locationExpanded
                                    },
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    OutlinedTextField(
                                        value = state.selectedLocation.ifBlank { "(pilih lokasi)" },
                                        onValueChange = {},
                                        readOnly = true,
                                        enabled = !state.isBusy,
                                        shape = ControlCornerShape,
                                        textStyle = MaterialTheme.typography.bodyLarge,
                                        trailingIcon = {
                                            ExposedDropdownMenuDefaults.TrailingIcon(
                                                expanded = locationExpanded && !state.isBusy
                                            )
                                        },
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .menuAnchor()
                                            .testTag("location_dropdown"),
                                        colors = fieldColors
                                    )
                                    ExposedDropdownMenu(
                                        expanded = locationExpanded && !state.isBusy,
                                        onDismissRequest = { locationExpanded = false },
                                        containerColor = MaterialTheme.colorScheme.surfaceVariant
                                    ) {
                                        if (state.locations.isEmpty()) {
                                            DropdownMenuItem(
                                                text = {
                                                    Text(
                                                        text = "Memuat daftar lokasi...",
                                                        style = MaterialTheme.typography.bodyMedium,
                                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                                    )
                                                },
                                                onClick = { locationExpanded = false }
                                            )
                                        } else {
                                            state.locations.forEach { loc ->
                                                DropdownMenuItem(
                                                    text = {
                                                        Text(
                                                            text = loc,
                                                            style = MaterialTheme.typography.bodyLarge,
                                                            color = MaterialTheme.colorScheme.onSurface
                                                        )
                                                    },
                                                    onClick = {
                                                        viewModel.setLocation(loc)
                                                        locationExpanded = false
                                                    }
                                                )
                                            }
                                        }
                                    }
                                }
                            }

                            // 3. Foto (JPG)
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                FormSectionLabel("Foto (JPG)")
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(IntrinsicSize.Min),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    SecondaryPhotoButton(
                                        text = "Pilih foto",
                                        enabled = !state.isBusy,
                                        onClick = { imagePickerLauncher.launch(arrayOf("image/jpeg")) },
                                        testTag = "pick_photos_button",
                                        modifier = Modifier
                                            .weight(1f)
                                            .fillMaxHeight()
                                    )
                                    SecondaryPhotoButton(
                                        text = "Pilih folder",
                                        enabled = !state.isBusy,
                                        onClick = { folderPickerLauncher.launch(null) },
                                        testTag = "pick_folder_button",
                                        modifier = Modifier
                                            .weight(1f)
                                            .fillMaxHeight()
                                    )
                                }

                                if (state.pickedPhotosCount > 0) {
                                    Button(
                                        onClick = viewModel::clearPickedPhotos,
                                        enabled = !state.isBusy,
                                        colors = ButtonDefaults.buttonColors(
                                            containerColor = MaterialTheme.colorScheme.surfaceVariant,
                                            contentColor = MaterialTheme.colorScheme.onSurfaceVariant,
                                            disabledContainerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                                            disabledContentColor = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.45f)
                                        ),
                                        shape = ControlCornerShape,
                                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .heightIn(min = 48.dp)
                                            .testTag("clear_photos_button")
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.DeleteOutline,
                                            contentDescription = null,
                                            modifier = Modifier.size(18.dp)
                                        )
                                        Spacer(Modifier.size(6.dp))
                                        Text(
                                            text = "Hapus pilihan foto (${state.pickedPhotosCount} foto)",
                                            style = MaterialTheme.typography.labelLarge.copy(fontSize = 13.sp),
                                            textAlign = TextAlign.Center
                                        )
                                    }
                                }

                                // Full-width photo selection status box
                                val photoStatusText = if (state.pickedPhotosCount > 0) {
                                    "${state.pickedPhotosCount} foto dipilih."
                                } else {
                                    "Belum ada foto dipilih."
                                }
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(ControlCornerShape)
                                        .background(
                                            if (state.pickedPhotosCount > 0) {
                                                InfoContainer
                                            } else {
                                                Color(0x0DFFFFFF)
                                            }
                                        )
                                        .dashedBorder(
                                            color = if (state.pickedPhotosCount > 0) {
                                                MaterialTheme.colorScheme.primary.copy(alpha = 0.55f)
                                            } else {
                                                MaterialTheme.colorScheme.outline
                                            },
                                            cornerRadius = 12.dp
                                        )
                                        .padding(horizontal = 14.dp, vertical = 12.dp)
                                ) {
                                    Text(
                                        text = photoStatusText,
                                        style = MaterialTheme.typography.bodyMedium.copy(
                                            fontSize = 14.sp,
                                            fontWeight = FontWeight.SemiBold
                                        ),
                                        color = if (state.pickedPhotosCount > 0) {
                                            MaterialTheme.colorScheme.primary
                                        } else {
                                            Color(0xFFE4ECF4)
                                        }
                                    )
                                }

                                if (state.duplicateNamesWarning != null) {
                                    WarningNoticeBanner(text = state.duplicateNamesWarning!!)
                                }

                                Text(
                                    text = buildAnnotatedString {
                                        append("Tip: gunakan ")
                                        withStyle(SpanStyle(fontWeight = FontWeight.Bold, color = Color(0xFFCFD9E3))) {
                                            append("Pilih folder")
                                        }
                                        append(" untuk langsung mengambil semua JPG dalam 1 folder, atau ")
                                        withStyle(SpanStyle(fontWeight = FontWeight.Bold, color = Color(0xFFCFD9E3))) {
                                            append("Pilih foto")
                                        }
                                        append(" untuk menandai satu per satu di galeri HP. Foto otomatis dikecilkan ke 1152 piksel (JPG 85%).")
                                    },
                                    style = MaterialTheme.typography.bodySmall.copy(
                                        fontSize = 12.sp,
                                        lineHeight = 18.sp
                                    ),
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }

                            // 4. Setelah unggah
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                FormSectionLabel("Setelah unggah")
                                ExposedDropdownMenuBox(
                                    expanded = modeExpanded && !state.isBusy,
                                    onExpandedChange = {
                                        if (!state.isBusy) modeExpanded = !modeExpanded
                                    },
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    val modeDisplayText = when (state.selectedMode) {
                                        "full" -> "SYNC + WM + SCAN AI"
                                        "upload_only" -> "UPLOAD SAJA"
                                        else -> "SYNC"
                                    }
                                    OutlinedTextField(
                                        value = modeDisplayText,
                                        onValueChange = {},
                                        readOnly = true,
                                        enabled = !state.isBusy,
                                        shape = ControlCornerShape,
                                        textStyle = MaterialTheme.typography.bodyLarge,
                                        trailingIcon = {
                                            ExposedDropdownMenuDefaults.TrailingIcon(
                                                expanded = modeExpanded && !state.isBusy
                                            )
                                        },
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .menuAnchor()
                                            .testTag("mode_dropdown"),
                                        colors = fieldColors
                                    )
                                    ExposedDropdownMenu(
                                        expanded = modeExpanded && !state.isBusy,
                                        onDismissRequest = { modeExpanded = false },
                                        containerColor = MaterialTheme.colorScheme.surfaceVariant
                                    ) {
                                        DropdownMenuItem(
                                            text = {
                                                Text(
                                                    text = "SYNC + WM + SCAN AI",
                                                    style = MaterialTheme.typography.bodyLarge,
                                                    color = MaterialTheme.colorScheme.onSurface
                                                )
                                            },
                                            onClick = {
                                                viewModel.setMode("full")
                                                modeExpanded = false
                                            }
                                        )
                                        DropdownMenuItem(
                                            text = {
                                                Text(
                                                    text = "SYNC",
                                                    style = MaterialTheme.typography.bodyLarge,
                                                    color = MaterialTheme.colorScheme.onSurface
                                                )
                                            },
                                            onClick = {
                                                viewModel.setMode("sync")
                                                modeExpanded = false
                                            }
                                        )
                                        DropdownMenuItem(
                                            text = {
                                                Text(
                                                    text = "UPLOAD SAJA",
                                                    style = MaterialTheme.typography.bodyLarge,
                                                    color = MaterialTheme.colorScheme.onSurface
                                                )
                                            },
                                            onClick = {
                                                viewModel.setMode("upload_only")
                                                modeExpanded = false
                                            }
                                        )
                                    }
                                }
                            }

                            // 5. Primary Action Button
                            val actionLabel = when {
                                state.isBusy -> "Sedang memproses..."
                                state.isConfirmed -> "Ya, unggah"
                                else -> "Kompres dan unggah"
                            }
                            Button(
                                onClick = {
                                    val needsNotifPerm = state.isConfirmed &&
                                        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                                        ContextCompat.checkSelfPermission(
                                            context,
                                            Manifest.permission.POST_NOTIFICATIONS
                                        ) != PackageManager.PERMISSION_GRANTED
                                    if (needsNotifPerm) {
                                        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                                    } else {
                                        viewModel.startUploadProcess(context)
                                    }
                                },
                                enabled = !state.isBusy,
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = MaterialTheme.colorScheme.primary,
                                    contentColor = MaterialTheme.colorScheme.onPrimary,
                                    disabledContainerColor = MaterialTheme.colorScheme.primary.copy(alpha = 0.45f),
                                    disabledContentColor = MaterialTheme.colorScheme.onPrimary.copy(alpha = 0.85f)
                                ),
                                shape = ControlCornerShape,
                                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 52.dp)
                                    .testTag("upload_action_button")
                            ) {
                                Text(
                                    text = actionLabel,
                                    style = MaterialTheme.typography.titleMedium.copy(
                                        fontSize = 15.sp,
                                        fontWeight = FontWeight.ExtraBold
                                    ),
                                    textAlign = TextAlign.Center
                                )
                            }

                            if (!state.isBusy && state.failedPhotosCount > 0) {
                                SecondaryPhotoButton(
                                    text = "Ulangi foto gagal (${state.failedPhotosCount})",
                                    enabled = true,
                                    onClick = { viewModel.retryFailedPhotos(context) },
                                    testTag = "retry_failed_button",
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }

                            if (state.pendingSyncInfo != null) {
                                SecondaryPhotoButton(
                                    text = state.pendingSyncInfo!!,
                                    enabled = !state.isBusy,
                                    onClick = { viewModel.runPendingSync(context) },
                                    testTag = "retry_sync_button",
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                        }
                    }

                    // Status / Progress / Notification Card (skip exact duplicate of photo info box when idle)
                    val currentPhotoBoxText = if (state.pickedPhotosCount > 0) {
                        "${state.pickedPhotosCount} foto dipilih."
                    } else {
                        "Belum ada foto dipilih."
                    }
                    val shouldShowStatusCard = state.isBusy ||
                        (!state.isStatusDismissed && state.statusLog.isNotBlank() && state.statusLog != currentPhotoBoxText)

                    if (state.isConfirmed && state.recentBatchWarning != null) {
                        WarningNoticeBanner(text = state.recentBatchWarning!!)
                    }

                    if (shouldShowStatusCard) {
                        StatusLogCard(
                            message = state.statusLog.ifBlank { "Menyiapkan unggahan..." },
                            isBusy = state.isBusy,
                            isConfirmed = state.isConfirmed,
                            progressValue = state.progressValue,
                            progressMax = state.progressMax,
                            isWaitingForNetwork = state.isWaitingForNetwork,
                            onStopUpload = { viewModel.stopActiveUpload(context) },
                            onDismiss = { viewModel.dismissStatusCard() }
                        )
                    }

                    if (state.uploadHistory.isNotEmpty()) {
                        UploadHistoryCard(
                            entries = state.uploadHistory,
                            onClear = viewModel::clearUploadHistory
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun FormSectionLabel(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.labelLarge.copy(
            fontSize = 13.sp,
            fontWeight = FontWeight.Bold
        ),
        color = Color(0xFFCFD9E3)
    )
}
