package com.example.engine

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.util.concurrent.atomic.AtomicBoolean

data class UploadServiceUiState(
    val isRunning: Boolean = false,
    val hasActiveSession: Boolean = false,
    val jobId: String = "",
    val progressValue: Float = 0f,
    val progressMax: Float = 1f,
    val uploaded: Int = 0,
    val skipped: Int = 0,
    val failed: Int = 0,
    val total: Int = 0,
    val statusLog: String = "",
    val failedPhotos: List<GaleriBearUploadJobManifest.ManifestPhoto> = emptyList(),
    val syncChangedCounter: Long = 0L,
    val historyChangedCounter: Long = 0L,
    val isWaitingForNetwork: Boolean = false,
    val authExpiredCounter: Long = 0L,
    val lastAuthExpiredMessage: String = ""
)

/**
 * In-memory bridge between [GaleriBearUploadService] and [com.example.ui.GaleriBearUploadViewModel].
 * Allows the UI to close/recreate and seamlessly re-attach to live upload progress.
 * Holds the ephemeral Google Drive access token strictly in RAM (never written to disk or Intents).
 */
object GaleriBearUploadStateHolder {
    private val runningGuard = AtomicBoolean(false)

    @Volatile
    private var pendingDriveToken: String? = null

    private val _state = MutableStateFlow(UploadServiceUiState())
    val state: StateFlow<UploadServiceUiState> = _state.asStateFlow()

    fun isRunning(): Boolean = runningGuard.get()

    fun tryMarkRunning(): Boolean = runningGuard.compareAndSet(false, true)

    fun markStopped() {
        runningGuard.set(false)
    }

    fun setPendingDriveToken(token: String) {
        pendingDriveToken = token
    }

    fun peekDriveToken(): String? = pendingDriveToken

    fun clearDriveToken() {
        pendingDriveToken = null
    }

    fun update(transform: (UploadServiceUiState) -> UploadServiceUiState) {
        _state.update(transform)
    }

    fun notifySyncChanged() {
        _state.update { it.copy(syncChangedCounter = it.syncChangedCounter + 1L) }
    }

    fun notifyHistoryChanged() {
        _state.update { it.copy(historyChangedCounter = it.historyChangedCounter + 1L) }
    }

    fun notifyAuthExpired(message: String) {
        pendingDriveToken = null
        _state.update {
            it.copy(
                authExpiredCounter = it.authExpiredCounter + 1L,
                lastAuthExpiredMessage = message
            )
        }
    }

    fun resetForTest() {
        runningGuard.set(false)
        pendingDriveToken = null
        _state.value = UploadServiceUiState()
    }
}
