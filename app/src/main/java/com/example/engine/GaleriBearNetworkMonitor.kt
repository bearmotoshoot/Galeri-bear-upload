package com.example.engine

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import kotlinx.coroutines.delay

/**
 * Lightweight connectivity checks for cellular data warning and automatic pause/wait
 * when Wi-Fi or mobile internet drops mid-batch.
 */
object GaleriBearNetworkMonitor {

    const val DEFAULT_MAX_WAIT_MS = 5L * 60L * 1000L
    const val DEFAULT_POLL_INTERVAL_MS = 2_000L

    fun isOnline(context: Context): Boolean {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return true
        val network = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(network) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    fun isOnMeteredCellular(context: Context): Boolean {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            ?: return false
        val network = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(network) ?: return false
        val hasCellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
        val hasUnmeteredTransport = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
        return hasCellular && !hasUnmeteredTransport
    }

    suspend fun awaitInternetConnection(
        isOnlineFn: () -> Boolean,
        maxWaitMs: Long = DEFAULT_MAX_WAIT_MS,
        pollIntervalMs: Long = DEFAULT_POLL_INTERVAL_MS,
        sleepFn: suspend (Long) -> Unit = { ms -> delay(ms) },
        onWaitingChange: (Boolean) -> Unit = {}
    ): Boolean {
        if (isOnlineFn()) return true
        var waitedMs = 0L
        onWaitingChange(true)
        return try {
            while (waitedMs < maxWaitMs) {
                sleepFn(pollIntervalMs)
                waitedMs += pollIntervalMs
                if (isOnlineFn()) {
                    return true
                }
            }
            false
        } finally {
            onWaitingChange(false)
        }
    }
}
