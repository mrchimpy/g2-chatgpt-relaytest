package com.g2codeterminal.relay

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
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
    private val checkOnly get() = packageName.endsWith(".btcheck")
    private var localServer: Broker? = null
    private lateinit var testButton: Button
    private lateinit var inputButton: Button
    private val onStatus: () -> Unit = { render() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (checkOnly) {
            buildCheckScreen()
            return
        }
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
            if (Build.VERSION.SDK_INT >= 31) {
                inputButton = button("BT off") { configureBluetooth() }
                addView(inputButton)
            }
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
        if (checkOnly) {
            if (Build.VERSION.SDK_INT < 31) {
                statusText.text = "This check requires Android 12 or later."
                return
            }
            statusText.text = "Connecting…"
            testButton.isEnabled = false
            lateinit var server: Broker
            server = Broker(BROKER_PORT, getSystemService(AudioManager::class.java)) { ready, headset ->
                runOnUiThread {
                    if (localServer !== server) return@runOnUiThread
                    testButton.isEnabled = ready
                    statusText.text = when {
                        !ready -> "Port 8777 unavailable. Tap Exit in the original G2 Relay, then reopen this app."
                        headset == true -> "One Bluetooth headset input found. No recording started."
                        headset == false -> "No unique headset input found. No recording started."
                        else -> "Ready for a local check"
                    }
                }
            }
            localServer = server
            server.start()
            return
        }
        command(RelayService.VISIBLE)
        Relay.listeners += onStatus
        render()
    }

    private fun command(action: String) {
        startForegroundService(Intent(this, RelayService::class.java).setAction(action))
    }

    private fun configureBluetooth() {
        if (Relay.status.bluetooth != "off") {
            command(RelayService.DISABLE)
            return
        }
        if (Relay.status.glasses || !Relay.status.page) {
            Toast.makeText(this, "Exit My Relay and wait for the ChatGPT page to connect first.", Toast.LENGTH_LONG).show()
            return
        }
        AlertDialog.Builder(this)
            .setTitle("Use earbuds for My Relay?")
            .setMessage("Allow microphone access, then open only My Relay in FaceClaw or Even within 90 seconds. " +
                "To switch hosts, turn BT off and pair again. With plugin 0.6.10, tap to record, tap again to send " +
                "or double-tap to cancel. BT on means paired. FaceClaw checks for a headset on each recording tap. " +
                "Verified headset audio goes to your " +
                "ChatGPT session. Without a headset the glasses record. Android may briefly switch to the phone mic if " +
                "the route changes. Tap BT on to disable and forget this pairing.")
            .setNegativeButton("Cancel", null)
            .setPositiveButton("Enable") { _, _ ->
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    command(RelayService.PAIR)
                } else requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 3)
            }.show()
    }

    // The side-by-side build deliberately opens no Gecko session, does not
    // start a service and only owns the loopback port while visible.
    private fun buildCheckScreen() {
        val pad = (24 * resources.displayMetrics.density).toInt()
        statusText = TextView(this).apply { textSize = 16f }
        testButton = button("BT test") { offerCheck() }
        setContentView(LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(pad, pad, pad, pad)
            addView(TextView(this@MainActivity).apply {
                text = "Bluetooth microphone"
                textSize = 24f
                setTextColor(0xff18271f.toInt())
            })
            addView(TextView(this@MainActivity).apply {
                text = "For detection only, open My Relay on the glasses. No microphone permission is needed.\n\n" +
                    "For a live check, exit My Relay, tap BT test, then reopen My Relay when prompted. " +
                    "Keep this screen visible.\n\nExit here before reopening your usual companion."
                textSize = 16f
                setPadding(0, pad, 0, pad)
            })
            addView(statusText)
            addView(LinearLayout(this@MainActivity).apply {
                setPadding(0, pad, 0, 0)
                addView(testButton)
                addView(button("Exit") { finishAndRemoveTask() })
            })
        })
    }

    private fun offerCheck() {
        if (Build.VERSION.SDK_INT < 31) return
        if (!checkOnly && Relay.status.glasses) {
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
            check = PhoneCheck(this, allowStartupWait = checkOnly).also { it.arm() }
        }
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, permissions, results)
        if (code == 3 && !checkOnly && !isFinishing && !isDestroyed) {
            if (results.singleOrNull() == PackageManager.PERMISSION_GRANTED) command(RelayService.PAIR)
            else Toast.makeText(this, "Bluetooth disabled. G2 dictation is still available.", Toast.LENGTH_LONG).show()
        }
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
        if (checkOnly) {
            val server = localServer
            localServer = null
            if (server != null) Thread { runCatching { server.stop(500) } }.start()
            return
        }
        Relay.listeners -= onStatus
        // The page must keep dictating with the Even app in front or the screen
        // locked; reassert after GeckoView has handled losing its window.
        Relay.keepActive()
        view.postDelayed({ Relay.keepActive() }, 500)
    }

    override fun onDestroy() {
        if (::view.isInitialized) view.releaseSession()
        super.onDestroy()
    }

    @Deprecated("Back on API < 33")
    override fun onBackPressed() = back()

    private fun back() {
        if (Relay.canGoBack) Relay.session?.goBack() else moveTaskToBack(true)
    }

    private fun render() {
        statusText.text = statusLine(Relay.status)
        if (::inputButton.isInitialized) inputButton.text = when (Relay.status.bluetooth) {
            "pairing" -> "Pairing…"
            "on" -> "BT on"
            else -> "BT off"
        }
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
