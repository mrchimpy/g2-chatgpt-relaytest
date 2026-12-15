package com.g2codeterminal.relay

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedDispatcher
import org.mozilla.geckoview.GeckoView

/**
 * chatgpt.com plus a status bar. The page itself lives in Relay and
 * keeps running after this activity stops; this only shows it.
 */
class MainActivity : Activity() {
    private lateinit var view: GeckoView
    private lateinit var statusText: TextView
    private lateinit var battery: Button
    private var check: PhoneCheck? = null
    private val onStatus: () -> Unit = { render() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startForegroundService(Intent(this, RelayService::class.java))
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }

        statusText = TextView(this).apply {
            textSize = 13f
            setPadding(24, 0, 8, 0)
        }
        battery = button("Background") { askBatteryExemption() }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.END or Gravity.CENTER_VERTICAL
            if (Build.VERSION.SDK_INT >= 31) addView(button("BT test") { offerCheck() })
            addView(battery)
            addView(button("Reload") { Relay.session?.reload() })
            addView(button("Exit") {
                stopService(Intent(this@MainActivity, RelayService::class.java))
                finishAndRemoveTask()
            })
        }
        view = GeckoView(this)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(statusText, LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
            addView(bar, LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
            addView(view, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        }
        if (Build.VERSION.SDK_INT >= 30) {
            root.setOnApplyWindowInsetsListener { v, insets ->
                val b = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
                v.setPadding(b.left, b.top, b.right, b.bottom)
                WindowInsets.CONSUMED
            }
        }
        setContentView(root)
        view.setSession(Relay.session(this))

        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { back() }
        }
    }

    override fun onStart() {
        super.onStart()
        Relay.listeners += onStatus
        render()
    }

    private fun offerCheck() {
        if (Build.VERSION.SDK_INT < 31) return
        if (Relay.status.glasses) {
            Toast.makeText(this, "Exit My Relay on the glasses before starting a check.", Toast.LENGTH_LONG).show()
            return
        }
        AlertDialog.Builder(this)
            .setTitle("One local Bluetooth check")
            .setMessage("Exit My Relay on the glasses first. Connect one headset with call audio, then keep this app visible. " +
                "You will confirm the device before recording. Android cannot restrict mic permission to Bluetooth alone.")
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Continue") { _, _ ->
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    armCheck()
                } else requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 2)
            }.show()
    }

    private fun armCheck() {
        if (Build.VERSION.SDK_INT >= 31 && !isFinishing && !isDestroyed) {
            check = PhoneCheck(this).also { it.arm() }
        }
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, permissions, results)
        if (code != 2) return
        if (results.singleOrNull() == PackageManager.PERMISSION_GRANTED) armCheck()
        else Toast.makeText(this, "Bluetooth check cancelled. G2 chat needs no phone mic permission.", Toast.LENGTH_LONG).show()
    }

    override fun onPause() {
        if (Build.VERSION.SDK_INT >= 31) check?.dismiss()
        check = null
        super.onPause()
    }

    override fun onStop() {
        super.onStop()
        Relay.listeners -= onStatus
        // The page must keep dictating with the Even app in front or the screen
        // locked; reassert after GeckoView has handled losing its window.
        Relay.keepActive()
        view.postDelayed({ Relay.keepActive() }, 500)
    }

    override fun onDestroy() {
        view.releaseSession()
        super.onDestroy()
    }

    @Deprecated("Back on API < 33")
    override fun onBackPressed() = back()

    private fun back() {
        if (Relay.canGoBack) Relay.session?.goBack() else moveTaskToBack(true)
    }

    private fun render() {
        statusText.text = statusLine(Relay.status)
        val exempt = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)
        battery.visibility = if (exempt) View.GONE else View.VISIBLE
        val current = Relay.session
        if (current != null && view.session !== current) {
            view.releaseSession()
            view.setSession(current)
        }
    }

    // Opens the system dialog; the user decides.
    private fun askBatteryExemption() {
        @Suppress("BatteryLife")
        startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
    }

    private fun button(label: String, onClick: () -> Unit) = Button(this).apply {
        text = label
        minWidth = 0
        minimumWidth = 0
        setPadding((8 * resources.displayMetrics.density).toInt(), paddingTop,
            (8 * resources.displayMetrics.density).toInt(), paddingBottom)
        isAllCaps = false
        setOnClickListener { onClick() }
    }
}
