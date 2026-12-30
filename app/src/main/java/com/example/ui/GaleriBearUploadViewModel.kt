package com.example.ui

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import androidx.activity.result.IntentSenderRequest
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.example.engine.GaleriBearDriveClient
import com.example.engine.GaleriBearImageEngine
import com.example.engine.GaleriBearNetworkMonitor
import com.example.engine.GaleriBearUploadJobManifest
import com.example.engine.GaleriBearUploadService
import com.example.engine.GaleriBearUploadStateHolder
import com.example.engine.SecureTokenStore
import com.example.engine.UploadHistoryEntry
import com.example.engine.UploadHistoryStore
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.auth.api.signin.GoogleSignInStatusCodes
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.Scope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone

data class GaleriState(
    val adminToken: String = "",
    val isAdminLoggedIn: Boolean = false,
    val adminPasswordInput: String = "",
    val isLoadingAdmin: Boolean = false,
    val adminError: String? = null,
    val locations: List<String> = emptyList(),
    val selectedLocation: String = "",
    val dateInput: String = "",
    val dayOfWeekLabel: String = "",
    val clientId: String = "85107940085-f2r1sth0adlnq5v17al007ftmo9aubb2.apps.googleusercontent.com",
    val serviceAccountEmail: String = "galeri-drive-reader@project-1d152e53-3ce0-441d-a26.iam.gserviceaccount.com",
    val isSetupOpen: Boolean = false,
    val pickedPhotosCount: Int = 0,
    val pickedPhotoUris: List<Uri> = emptyList(),
    val pickedPhotoNames: List<String> = emptyList(),
    val pickedPhotoLastModified: List<Long> = emptyList(),
    val selectedMode: String = "full", // "full", "sync", or "upload_only"
    val isConfirmed: Boolean = false,
    val isBusy: Boolean = false,
    val progressValue: Float = 0f,
    val progressMax: Float = 1f,
    val statusLog: String = "",
    val pendingSyncInfo: String? = null,
    val sessionExpired: Boolean = false,
    val failedPhotosCount: Int = 0,
    val duplicateNamesWarning: String? = null,
    val isStatusDismissed: Boolean = false,
    val isWaitingForNetwork: Boolean = false,
    val uploadHistory: List<UploadHistoryEntry> = emptyList(),
    val showCellularWarning: Boolean = false,
    val recentBatchWarning: String? = null
)

class GaleriBearUploadViewModel(application: Application) : AndroidViewModel(application) {
    private val prefs = application.getSharedPreferences(SecureTokenStore.LEGACY_PREFS_NAME, Context.MODE_PRIVATE)
    private val tokenStore = SecureTokenStore(application)
    private val driveClient = GaleriBearDriveClient()
    private val httpClient: OkHttpClient = driveClient.httpClient

    private val _state = MutableStateFlow(GaleriState())
    val state: StateFlow<GaleriState> = _state.asStateFlow()

    private val _authRequest = MutableSharedFlow<IntentSenderRequest>(extraBufferCapacity = 1)
    val authRequest: SharedFlow<IntentSenderRequest> = _authRequest.asSharedFlow()

    @Volatile
    private var cachedDriveToken: String? = null
    @Volatile
    private var cachedDriveTokenExpiresAtMs: Long = 0L
    private var authResolutionCount: Int = 0

    private var lastObservedSyncCounter: Long = GaleriBearUploadStateHolder.state.value.syncChangedCounter
    private var lastObservedHistoryCounter: Long = GaleriBearUploadStateHolder.state.value.historyChangedCounter
    private var lastObservedAuthExpiredCounter: Long = GaleriBearUploadStateHolder.state.value.authExpiredCounter
    private var lastObservedServiceJobId: String = ""
    private var lastObservedServiceRunning: Boolean = false
    private var lastObservedServiceLog: String = ""
    private var lastObservedFailedCount: Int = -1
    private var lastObservedWaitingNet: Boolean = false
    private var pendingRetryFailedOnly: Boolean = false

    companion object {
        private const val TAG = "GaleriBearAuth"
        private const val DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file"
        private const val DRIVE_TOKEN_TTL_MS = 50L * 60L * 1000L
        private const val MAX_AUTH_RESOLUTIONS = 2
        private const val KEY_LAST_MODE = "last_mode"
        private val VALID_MODES = setOf("full", "sync", "upload_only")
    }

    init {
        val savedToken = tokenStore.getAdminToken()
        val savedCid = prefs.getString("client_id", "85107940085-f2r1sth0adlnq5v17al007ftmo9aubb2.apps.googleusercontent.com") ?: "85107940085-f2r1sth0adlnq5v17al007ftmo9aubb2.apps.googleusercontent.com"
        val savedSa = prefs.getString("service_account", "galeri-drive-reader@project-1d152e53-3ce0-441d-a26.iam.gserviceaccount.com") ?: "galeri-drive-reader@project-1d152e53-3ce0-441d-a26.iam.gserviceaccount.com"

        val savedModeRaw = prefs.getString(KEY_LAST_MODE, "full") ?: "full"
        val savedMode = if (savedModeRaw in VALID_MODES) savedModeRaw else "full"

        val todayCalendar = Calendar.getInstance()
        val defaultDateStr = SimpleDateFormat("dd/MM/yyyy", Locale("id", "ID")).format(todayCalendar.time)

        _state.update {
            it.copy(
                adminToken = savedToken,
                isAdminLoggedIn = savedToken.isNotBlank(),
                clientId = savedCid,
                serviceAccountEmail = savedSa,
                dateInput = defaultDateStr,
                selectedMode = savedMode,
                uploadHistory = UploadHistoryStore.load(application)
            )
        }
        updateDayOfWeek(defaultDateStr)
        checkPendingSync()
        observeUploadService()

        if (savedToken.isNotBlank()) {
            fetchBootstrap(savedToken)
        }
    }

    private fun observeUploadService() {
        viewModelScope.launch {
            GaleriBearUploadStateHolder.state.collect { svc ->
                if (svc.syncChangedCounter != lastObservedSyncCounter) {
                    lastObservedSyncCounter = svc.syncChangedCounter
                    checkPendingSync()
                }
                if (svc.historyChangedCounter != lastObservedHistoryCounter) {
                    lastObservedHistoryCounter = svc.historyChangedCounter
                    _state.update { it.copy(uploadHistory = UploadHistoryStore.load(getApplication())) }
                }
                if (svc.authExpiredCounter != lastObservedAuthExpiredCounter) {
                    lastObservedAuthExpiredCounter = svc.authExpiredCounter
                    clearCachedDriveToken()
                }
                val failedCountNow = svc.failedPhotos.size
                val serviceUpdated = svc.jobId != lastObservedServiceJobId ||
                    svc.isRunning != lastObservedServiceRunning ||
                    svc.statusLog != lastObservedServiceLog ||
                    failedCountNow != lastObservedFailedCount ||
                    svc.isWaitingForNetwork != lastObservedWaitingNet
                if (svc.hasActiveSession && serviceUpdated) {
                    lastObservedServiceJobId = svc.jobId
                    lastObservedServiceRunning = svc.isRunning
                    lastObservedServiceLog = svc.statusLog
                    lastObservedFailedCount = failedCountNow
                    lastObservedWaitingNet = svc.isWaitingForNetwork
                    _state.update { cur ->
                        cur.copy(
                            isBusy = svc.isRunning,
                            progressValue = svc.progressValue,
                            progressMax = svc.progressMax,
                            statusLog = svc.statusLog,
                            failedPhotosCount = failedCountNow,
                            isWaitingForNetwork = svc.isWaitingForNetwork,
                            isStatusDismissed = false,
                            isConfirmed = if (svc.isRunning) false else cur.isConfirmed
                        )
                    }
                }
            }
        }
    }

    fun updateClientId(value: String) {
        prefs.edit().putString("client_id", value).apply()
        _state.update { it.copy(clientId = value) }
    }

    fun updateServiceAccount(value: String) {
        prefs.edit().putString("service_account", value).apply()
        _state.update { it.copy(serviceAccountEmail = value) }
    }

    fun toggleSetupOpen(open: Boolean) {
        _state.update { it.copy(isSetupOpen = open) }
    }

    fun updateAdminPassword(password: String) {
        _state.update { it.copy(adminPasswordInput = password) }
    }

    fun loginAdmin() {
        val pwd = _state.value.adminPasswordInput.trim()
        if (pwd.isBlank()) {
            _state.update { it.copy(adminError = "Masukkan password admin.") }
            return
        }
        viewModelScope.launch {
            _state.update { it.copy(isLoadingAdmin = true, adminError = null) }
            try {
                val jsonBody = JSONObject().put("password", pwd).toString()
                val req = Request.Builder()
                    .url("https://galeribear.web.id/api/admin/login")
                    .post(jsonBody.toRequestBody("application/json;charset=utf-8".toMediaType()))
                    .build()
                val resp = withContext(Dispatchers.IO) { httpClient.newCall(req).execute() }
                val respStr = resp.body?.string() ?: "{}"
                val json = JSONObject(respStr)
                if (resp.isSuccessful && json.optString("status") == "success") {
                    val token = json.optString("token")
                    tokenStore.saveAdminToken(token)
                    _state.update {
                        it.copy(
                            adminToken = token,
                            isAdminLoggedIn = true,
                            isLoadingAdmin = false,
                            adminPasswordInput = ""
                        )
                    }
                    fetchBootstrap(token)
                } else {
                    val msg = json.optString("message", "Login admin gagal (HTTP ${resp.code})")
                    _state.update { it.copy(isLoadingAdmin = false, adminError = msg) }
                }
            } catch (e: Exception) {
                _state.update { it.copy(isLoadingAdmin = false, adminError = e.localizedMessage ?: "Gagal terhubung ke server.") }
            }
        }
    }

    private fun fetchBootstrap(token: String) {
        viewModelScope.launch {
            try {
                val req = Request.Builder()
                    .url("https://galeribear.web.id/api/admin/bootstrap")
                    .addHeader("Authorization", "Bearer $token")
                    .get()
                    .build()
                val resp = withContext(Dispatchers.IO) { httpClient.newCall(req).execute() }
                if (resp.isSuccessful) {
                    val json = JSONObject(resp.body?.string() ?: "{}")
                    val settings = json.optJSONObject("settings")
                    val locArr = settings?.optJSONArray("locations")
                    val locs = mutableListOf<String>()
                    if (locArr != null) {
                        for (i in 0 until locArr.length()) {
                            locs.add(locArr.getString(i))
                        }
                    }
                    val lastLoc = prefs.getString("last_location", "") ?: ""
                    _state.update {
                        it.copy(
                            locations = locs,
                            selectedLocation = if (locs.contains(lastLoc)) lastLoc else locs.firstOrNull() ?: ""
                        )
                    }
                } else if (resp.code == 401) {
                    tokenStore.clearAdminToken()
                    _state.update { it.copy(isAdminLoggedIn = false, adminToken = "", sessionExpired = true) }
                }
            } catch (_: Exception) {}
        }
    }

    fun updateDateInput(dateStr: String) {
        val clean = dateStr.replace(Regex("\\D"), "").take(8)
        val formatted = buildString {
            if (clean.length >= 2) {
                append(clean.substring(0, 2))
                append('/')
                if (clean.length >= 4) {
                    append(clean.substring(2, 4))
                    append('/')
                    append(clean.substring(4, clean.length.coerceAtMost(8)))
                } else {
                    append(clean.substring(2, clean.length))
                }
            } else {
                append(clean)
            }
        }
        _state.update { it.copy(dateInput = formatted, isConfirmed = false) }
        updateDayOfWeek(formatted)
    }

    private fun updateDayOfWeek(dateStr: String) {
        val m = Regex("^(\\d{2})/(\\d{2})/(20\\d{2})$").find(dateStr)
        if (m != null) {
            val (d, mo, y) = m.destructured
            val cal = Calendar.getInstance(TimeZone.getTimeZone("UTC")).apply {
                set(y.toInt(), mo.toInt() - 1, d.toInt(), 0, 0, 0)
            }
            val formatter = SimpleDateFormat("EEEE, d MMMM yyyy", Locale("id", "ID")).apply {
                timeZone = TimeZone.getTimeZone("UTC")
            }
            _state.update { it.copy(dayOfWeekLabel = formatter.format(cal.time)) }
        } else {
            _state.update { it.copy(dayOfWeekLabel = if (dateStr.length == 10) "Tanggal tidak valid" else "") }
        }
    }

    fun setLocation(loc: String) {
        prefs.edit().putString("last_location", loc).apply()
        _state.update { it.copy(selectedLocation = loc, isConfirmed = false, recentBatchWarning = null) }
    }

    fun setMode(mode: String) {
        val safeMode = if (mode in VALID_MODES) mode else "full"
        prefs.edit().putString(KEY_LAST_MODE, safeMode).apply()
        _state.update { it.copy(selectedMode = safeMode, isConfirmed = false, recentBatchWarning = null) }
    }

    fun dismissStatusCard() {
        _state.update { it.copy(isStatusDismissed = true) }
    }

    fun clearUploadHistory() {
        UploadHistoryStore.clear(getApplication())
        _state.update { it.copy(uploadHistory = emptyList()) }
    }

    fun dismissCellularWarning() {
        pendingRetryFailedOnly = false
        _state.update { it.copy(showCellularWarning = false) }
    }

    fun confirmCellularUpload(context: Context) {
        val isRetry = pendingRetryFailedOnly
        _state.update { it.copy(showCellularWarning = false) }
        if (isRetry) {
            retryFailedPhotos(context, allowCellular = true)
        } else {
            startUploadProcess(context, allowCellular = true)
        }
    }

    fun logoutAdmin() {
        if (GaleriBearUploadStateHolder.isRunning()) {
            _state.update { it.copy(statusLog = "Hentikan unggahan terlebih dahulu sebelum keluar.") }
            return
        }
        tokenStore.clearAdminToken()
        clearCachedDriveToken()
        pendingRetryFailedOnly = false
        _state.update {
            it.copy(
                adminToken = "",
                isAdminLoggedIn = false,
                adminPasswordInput = "",
                adminError = null,
                sessionExpired = false,
                isConfirmed = false,
                isBusy = false
            )
        }
    }

    fun onPhotosPicked(uris: List<Uri>, context: Context) {
        viewModelScope.launch {
            val cr = context.contentResolver
            for (uri in uris) {
                try {
                    cr.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                } catch (_: Exception) {
                }
            }
            val picked = withContext(Dispatchers.IO) {
                GaleriBearImageEngine.inspectPickedUris(cr, uris)
            }
            applyPickedPhotos(picked)
        }
    }

    fun onFolderPicked(treeUri: Uri, context: Context) {
        viewModelScope.launch {
            val cr = context.contentResolver
            try {
                cr.takePersistableUriPermission(treeUri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            } catch (_: Exception) {
            }
            val picked = withContext(Dispatchers.IO) {
                GaleriBearImageEngine.scanFolderTreeForJpgs(cr, treeUri)
            }
            applyPickedPhotos(picked)
        }
    }

    private fun applyPickedPhotos(picked: List<GaleriBearImageEngine.PickedPhoto>) {
        val seen = HashMap<String, String>()
        val dupNames = LinkedHashSet<String>()
        var dupCount = 0
        for (p in picked) {
            val key = p.name.trim().lowercase(Locale.ROOT)
            if (seen.containsKey(key)) {
                dupCount++
                dupNames.add(seen[key] ?: p.name)
            } else {
                seen[key] = p.name
            }
        }
        val warning = if (dupCount > 0) {
            val sample = dupNames.take(3).joinToString(", ")
            val extra = if (dupNames.size > 3) " +${dupNames.size - 3} lainnya" else ""
            "Perhatian: $dupCount nama file kembar ditemukan ($sample$extra). Karena nama file mengikuti galeri, salah satunya akan dilewati saat unggah."
        } else {
            null
        }
        _state.update {
            it.copy(
                pickedPhotosCount = picked.size,
                pickedPhotoUris = picked.map { p -> p.uri },
                pickedPhotoNames = picked.map { p -> p.name },
                pickedPhotoLastModified = picked.map { p -> p.lastModifiedMs },
                isConfirmed = false,
                duplicateNamesWarning = warning,
                recentBatchWarning = null,
                isStatusDismissed = false,
                statusLog = if (picked.isNotEmpty()) "${picked.size} foto dipilih." else "Belum ada foto dipilih."
            )
        }
    }

    fun clearPickedPhotos() {
        _state.update {
            it.copy(
                pickedPhotosCount = 0,
                pickedPhotoUris = emptyList(),
                pickedPhotoNames = emptyList(),
                pickedPhotoLastModified = emptyList(),
                isConfirmed = false,
                duplicateNamesWarning = null,
                recentBatchWarning = null,
                isStatusDismissed = false,
                statusLog = "Belum ada foto dipilih."
            )
        }
    }

    private fun checkPendingSync() {
        val jsonStr = prefs.getString("gb_up_sync", null)
        if (jsonStr != null) {
            try {
                val obj = JSONObject(jsonStr)
                val date = obj.optString("folderDate", "").split("-").reversed().joinToString("/")
                val lok = obj.optString("lokasi", "")
                val autoWm = obj.optBoolean("autoWm", true)
                _state.update { it.copy(pendingSyncInfo = "Ulangi sinkronisasi ($date, $lok${if (!autoWm) ", sync saja" else ""})") }
            } catch (_: Exception) {
                _state.update { it.copy(pendingSyncInfo = null) }
            }
        } else {
            _state.update { it.copy(pendingSyncInfo = null) }
        }
    }

    fun runPendingSync(context: Context) {
        if (GaleriBearUploadStateHolder.isRunning()) return
        val jsonStr = prefs.getString("gb_up_sync", null) ?: return
        viewModelScope.launch {
            _state.update { it.copy(isBusy = true, statusLog = "Menjalankan sinkronisasi...") }
            try {
                val obj = JSONObject(jsonStr)
                val res = driveClient.callFoldersAdd(
                    adminToken = _state.value.adminToken,
                    folderLink = obj.optString("folderLink"),
                    folderDate = obj.optString("folderDate"),
                    lokasi = obj.optString("lokasi"),
                    autoWm = obj.optBoolean("autoWm", true),
                    autoAi = obj.optBoolean("autoAi", true)
                )
                prefs.edit().remove("gb_up_sync").apply()
                _state.update { it.copy(pendingSyncInfo = null, isBusy = false, statusLog = "Sinkronisasi terkirim. ${res.optString("message", "Sukses")}\nBrowser/App boleh ditutup.") }
            } catch (e: Exception) {
                _state.update { it.copy(isBusy = false, statusLog = "Sinkronisasi gagal: ${e.localizedMessage}\nMasuk lagi di panel admin, lalu tekan ulangi sinkronisasi.") }
            }
        }
    }

    private fun isoDate(): String {
        val m = Regex("^(\\d{2})/(\\d{2})/(20\\d{2})$").find(_state.value.dateInput) ?: return ""
        val (d, mo, y) = m.destructured
        return "$y-$mo-$d"
    }

    fun startUploadProcess(context: Context, allowCellular: Boolean = false) {
        if (GaleriBearUploadStateHolder.isRunning()) return
        val state = _state.value
        val dateIso = isoDate()
        if (dateIso.isBlank() || state.selectedLocation.isBlank() || state.pickedPhotosCount == 0 || state.serviceAccountEmail.isBlank()) {
            _state.update { it.copy(isStatusDismissed = false, statusLog = "Lengkapi tanggal, lokasi, dan pilih foto.") }
            return
        }

        if (!state.isConfirmed) {
            val modeLabel = when (state.selectedMode) {
                "full" -> "SYNC + WM + SCAN AI"
                "upload_only" -> "UPLOAD SAJA"
                else -> "SYNC"
            }
            val sig = UploadHistoryStore.buildBatchSignature(dateIso, state.selectedLocation, state.pickedPhotoNames)
            val isSameAsLastOk = sig == UploadHistoryStore.getLastOkBatchSignature(context)
            val warning = if (isSameAsLastOk) {
                "Perhatian: Foto, tanggal, dan lokasi ini baru saja selesai diunggah. Pastikan Anda tidak salah pilih event."
            } else {
                null
            }
            _state.update {
                it.copy(
                    isConfirmed = true,
                    recentBatchWarning = warning,
                    isStatusDismissed = false,
                    statusLog = "Periksa dulu:\nJumlah foto: ${state.pickedPhotosCount}\nTanggal: ${state.dayOfWeekLabel}\nLokasi: ${state.selectedLocation}\nProses: $modeLabel"
                )
            }
            return
        }

        if (!allowCellular && GaleriBearNetworkMonitor.isOnMeteredCellular(context)) {
            pendingRetryFailedOnly = false
            _state.update { it.copy(showCellularWarning = true) }
            return
        }

        pendingRetryFailedOnly = false
        authResolutionCount = 0
        val validToken = getValidCachedDriveToken()
        if (validToken != null) {
            Log.d(TAG, "Reusing cached valid Drive access token.")
            runUploadWithToken(context, validToken, failedOnly = false)
        } else {
            requestDriveAuthorization(context)
        }
    }

    fun stopActiveUpload(context: Context) {
        if (!GaleriBearUploadStateHolder.isRunning()) return
        _state.update { it.copy(isStatusDismissed = false, statusLog = "Menghentikan unggahan...") }
        GaleriBearUploadService.stopUpload(context)
    }

    fun retryFailedPhotos(context: Context, allowCellular: Boolean = false) {
        if (GaleriBearUploadStateHolder.isRunning()) return
        val failed = GaleriBearUploadStateHolder.state.value.failedPhotos
        if (failed.isEmpty()) {
            _state.update { it.copy(failedPhotosCount = 0, isStatusDismissed = false, statusLog = "Tidak ada foto gagal untuk diulang.") }
            return
        }
        val state = _state.value
        val dateIso = isoDate()
        if (dateIso.isBlank() || state.selectedLocation.isBlank() || state.serviceAccountEmail.isBlank()) {
            _state.update { it.copy(isStatusDismissed = false, statusLog = "Lengkapi tanggal dan lokasi terlebih dahulu.") }
            return
        }
        if (!allowCellular && GaleriBearNetworkMonitor.isOnMeteredCellular(context)) {
            pendingRetryFailedOnly = true
            _state.update { it.copy(showCellularWarning = true) }
            return
        }
        pendingRetryFailedOnly = true
        authResolutionCount = 0
        val validToken = getValidCachedDriveToken()
        if (validToken != null) {
            runUploadWithToken(context, validToken, failedOnly = true)
        } else {
            requestDriveAuthorization(context)
        }
    }

    private fun getValidCachedDriveToken(): String? {
        val token = cachedDriveToken
        return if (!token.isNullOrBlank() && System.currentTimeMillis() < cachedDriveTokenExpiresAtMs) {
            token
        } else {
            null
        }
    }

    private fun cacheDriveToken(token: String) {
        cachedDriveToken = token
        cachedDriveTokenExpiresAtMs = System.currentTimeMillis() + DRIVE_TOKEN_TTL_MS
    }

    private fun clearCachedDriveToken() {
        cachedDriveToken = null
        cachedDriveTokenExpiresAtMs = 0L
    }

    private fun requestDriveAuthorization(context: Context) {
        _state.update { it.copy(isBusy = true, statusLog = "Meminta izin Google Drive...") }
        val request = AuthorizationRequest.builder()
            .setRequestedScopes(listOf(Scope(DRIVE_FILE_SCOPE)))
            .build()

        Identity.getAuthorizationClient(context)
            .authorize(request)
            .addOnSuccessListener { authResult ->
                if (authResult.hasResolution()) {
                    val pendingIntent = authResult.pendingIntent
                    if (pendingIntent != null && authResolutionCount < MAX_AUTH_RESOLUTIONS) {
                        authResolutionCount++
                        Log.d(TAG, "Drive authorization requires consent resolution (attempt $authResolutionCount).")
                        val senderRequest = IntentSenderRequest.Builder(pendingIntent.intentSender).build()
                        val emitted = _authRequest.tryEmit(senderRequest)
                        if (!emitted) {
                            val msg = "Gagal membuka layar izin Google Drive."
                            Log.e(TAG, msg)
                            _state.update { it.copy(isBusy = false, statusLog = msg) }
                        } else {
                            _state.update { it.copy(statusLog = "Silakan pilih akun & izinkan akses Google Drive...") }
                        }
                    } else {
                        val msg = "Izin Google Drive membutuhkan tindakan ulang tetapi tidak dapat dibuka (hasResolution=${authResult.hasResolution()}, pendingIntent=${pendingIntent != null}, attempt=$authResolutionCount)."
                        Log.e(TAG, msg)
                        _state.update { it.copy(isBusy = false, statusLog = msg) }
                    }
                } else {
                    val token = authResult.accessToken
                    if (!token.isNullOrBlank()) {
                        Log.i(TAG, "Drive authorization succeeded without interactive prompt.")
                        cacheDriveToken(token)
                        authResolutionCount = 0
                        runUploadWithToken(context, token, failedOnly = pendingRetryFailedOnly)
                    } else {
                        val msg = "Token akses Google Drive kosong. Silakan coba lagi."
                        Log.e(TAG, msg)
                        _state.update { it.copy(isBusy = false, statusLog = msg) }
                    }
                }
            }
            .addOnFailureListener { e ->
                val msg = formatAuthError("Otorisasi Google Drive gagal", e)
                Log.e(TAG, msg, e)
                _state.update { it.copy(isBusy = false, statusLog = msg) }
            }
    }

    fun onDriveAuthorizationResult(context: Context, resultCode: Int, data: Intent?) {
        Log.d(TAG, "onDriveAuthorizationResult: resultCode=$resultCode, hasData=${data != null}")
        if (data != null) {
            try {
                val authResult = Identity.getAuthorizationClient(context)
                    .getAuthorizationResultFromIntent(data)
                if (resultCode == Activity.RESULT_OK) {
                    val token = authResult.accessToken
                    if (!token.isNullOrBlank()) {
                        Log.i(TAG, "Drive consent succeeded; resuming upload automatically.")
                        cacheDriveToken(token)
                        authResolutionCount = 0
                        runUploadWithToken(context, token, failedOnly = pendingRetryFailedOnly)
                        return
                    }
                    if (authResult.hasResolution() && authResult.pendingIntent != null && authResolutionCount < MAX_AUTH_RESOLUTIONS) {
                        authResolutionCount++
                        Log.d(TAG, "Drive consent returned another resolution (attempt $authResolutionCount).")
                        val senderRequest = IntentSenderRequest.Builder(authResult.pendingIntent!!.intentSender).build()
                        if (_authRequest.tryEmit(senderRequest)) {
                            _state.update { it.copy(isBusy = true, statusLog = "Melanjutkan izin akses Google Drive...") }
                            return
                        }
                    }
                    val msg = "Token Google Drive kosong setelah izin diberikan."
                    Log.e(TAG, msg)
                    _state.update { it.copy(isBusy = false, statusLog = msg) }
                    return
                }
            } catch (e: ApiException) {
                val msg = formatAuthError("Izin Google Drive gagal", e)
                Log.e(TAG, msg, e)
                _state.update { it.copy(isBusy = false, statusLog = msg) }
                return
            } catch (e: Exception) {
                val msg = formatAuthError("Izin Google Drive gagal", e)
                Log.e(TAG, msg, e)
                _state.update { it.copy(isBusy = false, statusLog = msg) }
                return
            }
        }

        val msg = if (resultCode == Activity.RESULT_OK) {
            "Hasil izin Google Drive kosong (data=null)."
        } else {
            "Izin Google Drive dibatalkan atau gagal (resultCode=$resultCode)."
        }
        Log.w(TAG, msg)
        _state.update { it.copy(isBusy = false, statusLog = msg) }
    }

    fun onDriveAuthorizationLaunchFailed(error: Throwable) {
        val msg = formatAuthError("Gagal menampilkan dialog izin Google Drive", error)
        Log.e(TAG, msg, error)
        _state.update { it.copy(isBusy = false, statusLog = msg) }
    }

    private fun formatAuthError(prefix: String, error: Throwable): String {
        return if (error is ApiException) {
            val codeName = GoogleSignInStatusCodes.getStatusCodeString(error.statusCode)
            val detail = error.message?.takeIf { it.isNotBlank() }?.let { " - $it" }.orEmpty()
            "$prefix (kode ${error.statusCode}: $codeName)$detail"
        } else {
            "$prefix: ${error.javaClass.simpleName}: ${error.localizedMessage ?: "tanpa pesan"}"
        }
    }

    private fun runUploadWithToken(context: Context, token: String, failedOnly: Boolean = false) {
        pendingRetryFailedOnly = false
        if (GaleriBearUploadStateHolder.isRunning()) {
            Log.d(TAG, "Upload service already running; skipping duplicate start.")
            return
        }
        val state = _state.value
        val dateIso = isoDate()
        val photos = if (failedOnly) {
            GaleriBearUploadStateHolder.state.value.failedPhotos
        } else {
            state.pickedPhotoUris.indices.map { i ->
                GaleriBearUploadJobManifest.ManifestPhoto(
                    uriString = state.pickedPhotoUris[i].toString(),
                    name = state.pickedPhotoNames[i],
                    lastModifiedMs = state.pickedPhotoLastModified.getOrElse(i) { 0L }
                )
            }
        }
        if (dateIso.isBlank() || state.selectedLocation.isBlank() || photos.isEmpty() || state.serviceAccountEmail.isBlank()) {
            _state.update {
                it.copy(
                    isBusy = false,
                    statusLog = if (failedOnly) "Tidak ada foto gagal untuk diulang." else "Lengkapi tanggal, lokasi, dan pilih foto."
                )
            }
            return
        }

        val manifest = GaleriBearUploadJobManifest(
            dateIso = dateIso,
            lokasi = state.selectedLocation,
            fullMode = state.selectedMode == "full",
            skipSync = state.selectedMode == "upload_only",
            serviceAccountEmail = state.serviceAccountEmail.trim(),
            photos = photos
        )

        _state.update {
            it.copy(
                isBusy = true,
                isConfirmed = false,
                isStatusDismissed = false,
                recentBatchWarning = null,
                progressValue = 0f,
                progressMax = photos.size.toFloat().coerceAtLeast(1f),
                statusLog = if (failedOnly) "Mengulangi ${photos.size} foto gagal..." else "Menyiapkan folder..."
            )
        }
        try {
            GaleriBearUploadService.startUpload(context, manifest, token)
        } catch (e: Exception) {
            val msg = "Gagal memulai layanan unggah: ${e.javaClass.simpleName}: ${e.localizedMessage ?: "tanpa pesan"}"
            Log.e(TAG, msg, e)
            _state.update { it.copy(isBusy = false, statusLog = msg) }
        }
    }
}
