package com.g2codeterminal.relay

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.widget.Toast

/**
 * Keeps the relay alive while the activity is not visible: runs the broker,
 * holds the browser session open, and keeps the CPU and Wi-Fi awake with the
 * screen off. Started by MainActivity, stopped by its Exit button.
 */
class RelayService : Service() {
    private lateinit var broker: Broker
    private val access by lazy { BtAccess(getSharedPreferences("btInput", MODE_PRIVATE)) }
    private val main = Handler(Looper.getMainLooper())
    private val expirePairing = Runnable {
        if (access.enabled && !access.paired && !access.pairing) disableInput(false)
    }
    private var wake: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null
    private val onStatus: () -> Unit = { refresh() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        getSystemService(NotificationManager::class.java)
            .createNotificationChannel(NotificationChannel(CHANNEL, "Relay", NotificationManager.IMPORTANCE_LOW))
        foreground(false)
        wake = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "G2Relay:relay")
            .apply {
                setReferenceCounted(false)
                acquire()
            }
        @Suppress("DEPRECATION")
        val wifiMode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
        wifi = applicationContext.getSystemService(WifiManager::class.java)
            .createWifiLock(wifiMode, "G2Relay:relay")
            .apply {
                setReferenceCounted(false)
                acquire()
            }
        broker = Broker(BROKER_PORT, getSystemService(AudioManager::class.java), access).also { it.start() }
        Relay.session(this)
        Relay.listeners += onStatus
    }

    private fun foreground(microphone: Boolean) {
        if (Build.VERSION.SDK_INT >= 31) {
            val base = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
            val mic = if (microphone) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
            startForeground(NOTIFICATION_ID, notification(), base or mic)
        } else {
            startForeground(NOTIFICATION_ID, notification())
        }
    }

    // Only the visible, same-app activity sends these commands. A sticky restart
    // or a WebSocket connection never promotes a service to microphone access.
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (Build.VERSION.SDK_INT < 31 || intent == null) return START_STICKY
        val pair = intent.action == PAIR
        if (intent.action == DISABLE || checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            if (access.enabled || access.paired) disableInput(true)
        } else if (!access.enabled && (pair || (intent.action == VISIBLE && access.paired))) {
            try {
                foreground(true)
                access.enable(pair)
                if (pair) main.postDelayed(expirePairing, 90_100)
            } catch (e: RuntimeException) {
                Log.w(MIC_TAG, "microphone service unavailable ${e.javaClass.simpleName}")
                Toast.makeText(this, "Bluetooth unavailable. Reopen the companion to enable it.", Toast.LENGTH_LONG).show()
            }
        }
        return START_STICKY
    }

    private fun disableInput(forget: Boolean) {
        main.removeCallbacks(expirePairing)
        access.disable(forget)
        broker.disableBluetooth()
        foreground(false)
    }

    override fun onDestroy() {
        Relay.listeners -= onStatus
        main.removeCallbacks(expirePairing)
        access.disable(false)
        broker.disableBluetooth()
        broker.stop(500)
        wake?.release()
        wifi?.release()
        super.onDestroy()
    }

    private fun notification(): Notification {
        val s = Relay.status
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(applicationInfo.loadLabel(packageManager))
            .setContentText(statusLine(s))
            .setContentIntent(open)
            .setOngoing(true)
            .build()
    }

    private fun refresh() = getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification())

    companion object {
        const val PAIR = "pair"
        const val DISABLE = "disable"
        const val VISIBLE = "visible"
        private const val CHANNEL = "relay"
        private const val NOTIFICATION_ID = 1
    }
}

fun statusLine(s: Relay.Status): String {
    val audio = when {
        s.recordingBt -> " · BT recording"
        s.bluetooth == "pairing" -> " · Open My Relay within 90s to pair"
        s.bluetooth == "on" -> " · BT ready"
        else -> ""
    }
    return "Glasses ${if (s.glasses) "✓" else "✗"}  Page ${if (s.page) "✓" else "✗"}  ${s.phase}$audio"
}
