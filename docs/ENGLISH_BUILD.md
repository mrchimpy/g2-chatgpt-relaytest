# English fork: build and install

This fork localizes the glasses-side UI and native Android companion, including connection status and notifications. ChatGPT page selectors remain bilingual. The Android application ID stays the same. Version 0.6.0 adds a separate local Bluetooth check to the loopback protocol.

Use Even Hub plugin 0.6.0 with **G2 Relay BT Test 0.6.0.1** (versionCode 22). Keep Android 0.5.3 for regular chat. If you already have plugin 0.6.0, no Even Hub update is needed.

## Bluetooth check in 0.6.0.1

Only the separate test app can wait for a missing Android recording configuration. The 500 ms deadline starts when `startRecording()` returns. The meter checks again every 25 ms while the selected Bluetooth output, actual input route and all active microphones match. It reads no samples until the configuration also confirms the input and the client is unsilenced. An unknown or conflicting route stops the check immediately. Once verified, any missing configuration stops it too.

If replacing a test APK signed with a different certificate, uninstall only **G2 Relay BT Test** (`com.g2codeterminal.relay.btcheck`). Then install the new test APK. For a retest, repeat the live check first and disconnect the headset on a second run only after the first run succeeds.

### Keep the working companion installed

Use the **g2-relay-bt-test** artifact to install **G2 Relay BT Test** alongside the signed-in app. Its application ID ends in `.btcheck`. It opens no browser and has no foreground service. Each app needs the same loopback port, so run one at a time.

1. Update the private glasses beta to 0.6.0 and install the separate test APK. Keep the existing companion installed.
2. Exit the plugin on the glasses. In the original Android companion, tap **Exit**. Open **G2 Relay BT Test**. If it reports a port conflict, exit both apps, then reopen only the test app.
3. **Detection without recording** — With the test app visible, launch My Relay directly. The phone reports whether it sees a single eligible headset. The glasses display `Ready`. No microphone permission is needed. Double-tap and choose Exit, change the headset connection, then relaunch to compare.
4. For the optional live check, follow the steps below, using **BT test** in the test app. Keep the test app visible. It needs no ChatGPT login.
5. Exit the plugin and the test app. Reopen the original Android companion and launch the plugin normally. Its G2 recording label works with companion 0.5.3.

The separate **g2-relay-android-en** artifact is the full companion. Use that build only for a clean installation or a matching signing key. Uninstalling a signed-in build to work around a debug certificate mismatch erases its local session.

### Regular chat and the optional live check

**Normal chat still uses the G2.** Each new plugin instance identifies itself to the companion. On Android 12 or later, the 0.6.0 companion checks for a compatible headset once at launch. A reconnect retains the same launch ID. Opening a normal chat never starts an Android recorder, even if earbuds are connected. Leave the companion microphone permission denied to use discovery and G2 chat alone. Look for `Recording over G2` on automatic and held turns. The six-second countdown takes precedence during silence.

**The active check is optional.** Android only reports the [actual input route](https://developer.android.com/reference/android/media/AudioRecord#getRoutedDevice()) after capture starts. The OS could briefly activate an internal microphone at startup or on route loss. If any internal mic activation is unacceptable, skip the active check. The companion never selects a built-in microphone. A requested or preferred device alone cannot pass verification.

1. Exit My Relay on the glasses, leave the test app visible and connect one headset with call audio enabled.
2. On the phone, tap **BT test**, read the warning and continue. Allow microphone access for the test only. Keep the companion visible and the phone unlocked.
3. When prompted, launch My Relay from the glasses within 45 seconds. A fresh test session has no ChatGPT connection. Confirm the correct headset on the phone and tap **Start**. If the name is unfamiliar, cancel.
4. Expect `Recording over BT` with the usual timer once the input is verified. Speak and pause. The level in dBFS appears only on the phone. The check ends after 15 seconds. Tap to stop, double-tap to cancel, or close the phone dialog. No test audio is saved or sent to the browser.
5. Repeat once and disconnect the earbuds during the check. Expect cancellation without switching microphones. Leaving the phone activity or losing the plugin connection also stops the check. If there is no usable mic, more than one candidate, or incomplete routing evidence, the check closes without starting a chat.
6. Double-tap for the menu and tap Exit. Close the test app and open the normal companion to resume G2 chat. The phone must authorize every new test.

For targeted logs in Termux, choose the device serial from the first column of `adb devices -l` and run the following.

```sh
adb -s "YOUR_DEVICE_SERIAL" logcat -v time -T 1 G2RelayMic:I '*:S' | tee /sdcard/Download/G2Relay-mic-0.6.0.1.txt
```

The dedicated tag contains route types, eligibility, timing and stop reasons. Avoid sharing unfiltered relay logs because those can include conversation history. The companion uses the selected SCO or LE headset for the local meter only. It checks the communication device, actual input routes, recording configuration and active microphones before and after each read. Unknown or changing routes abort the check. A launch ID distinguishes retries and grants no recording permissions. Only the phone's Start button can start the check. A test socket can only end its own check.

Run `npm test` and `npm run build` under `plugin/`. Run `./gradlew testDebugUnitTest testBtCheckUnitTest assembleDebug assembleBtCheck` under `android/`. Simulated routes, gesture tests and successful builds cannot establish how a particular handset routes Bluetooth or how well the earbuds reject competing voices.

## GitHub Actions

Use the **Build G2 Relay** workflow from the Actions tab. A push to main or a manual run builds the debug ARM64 APK and, if configured, the Even Hub package in separate jobs. For the plugin, enter your existing Even Hub package ID and optional display name in the workflow dispatch form, or configure repository variables `EVEN_PACKAGE_ID` and `EVEN_APP_NAME`. Do not upload using the original author's package ID. If no personal package ID is configured, the plugin job skips packaging. For a plugin-only manual run, uncheck `build_android` to skip the unchanged APK. The workflow never logs into Even Hub, uploads to Even, publishes a release, or uses ChatGPT credentials.

Download the ZIP artifacts from the successful workflow run and extract the APK or EHPK. The APK is debug-signed. GitHub-hosted runner debug certificates are ephemeral unless you configure your own persistent debug keystore using the repository Actions secret `G2_DEBUG_KEYSTORE_B64` (base64 of a standard Android debug keystore, alias androiddebugkey, standard debug passwords). Keep that key private. An existing APK signed with a different certificate must be uninstalled before installing this APK; uninstalling deletes its local browser session. APKs signed with the same certificate and a higher version code can be installed in place.

## Install the Even Hub package

Use the package ID of your existing private beta. With the Even CLI authenticated locally, upload the downloaded EHPK and promote version 0.6.0 to beta. Do not run a public publication command. Your tester membership is unchanged. If you already uploaded this version, bump the plugin manifest and package versions before rebuilding.

## Local build

Follow upstream README requirements (Node.js 24, JDK 21, Android SDK platform 37.2). To build the APK from repository root:

```sh
cd android
./gradlew assembleDebug
```

The APK is at android/app/build/outputs/apk/debug/app-debug.apk. On Windows use gradlew.bat.

For the Even plugin, set your own package ID in plugin/app.json before packaging. Then run npm ci and npm run pack inside plugin/. The manifest must match the existing beta. The original MIT license and upstream attribution remain intact.

## Quick exit from the relay menu (0.5.4)

Double-tap to open the relay menu, then single-tap the first item, Exit. The plugin requests immediate shutdown (mode 0), without a confirmation dialog or rebuilding the conversation page. The Android companion and any already submitted ChatGPT response remain running. If the SDK rejects the exit request, the conversation view reopens with an error hint. The experimental 0.5.3 tap-then-hold recognizer is removed; the native Even contextual menu is left to the firmware. The normal hold-to-talk and other gestures are unchanged. Verify the default list selection and immediate exit on actual G2 hardware.

`npm test` in `plugin/` checks the menu and gesture source wiring; CI then type-checks and bundles the plugin.

## Android history intermediate build (0.5.3)

This Android-only update fixes automatic opening of ChatGPT's sidebar for the glasses Chat history menu. It recognizes fixed-position mobile controls and explicit sidebar labels on buttons or role buttons, waits for sidebar content, and distinguishes opening/loading failures from an empty result. A sidebar opened by the request is closed afterward; a sidebar already open is left open. Requests do not open the sidebar during dictation, and delayed requests stop if dictation or navigation begins.

Install `g2-relay-0.5.3-en.apk` from the `g2-relay-android-en` GitHub Actions artifact. Keep the installed Even Hub plugin 0.5.4; no EHPK upload is required for this fix. The notification, microphone flow, broker, security settings, and glasses menu are unchanged.

For the device check, close ChatGPT's sidebar inside the Android relay, open Chat history on the glasses, and select a conversation. Repeat with the sidebar already open, then verify a new voice turn and New chat. If detection still fails, record the exact glasses error. Browser-fixture tests verify DOM interaction but do not substitute for this GeckoView/G2 check.

Before building the APK, CI runs `android/tests/sidebar.test.cjs` against its host Chrome browser using Playwright. These are local DOM fixtures with stubbed microphone/reply hooks; they never access a ChatGPT account. Playwright is installed in the runner's temporary directory and is not an Android dependency. To run the same tests locally, make Playwright available to Node, set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` if using a system browser, and run `node --test android/tests/sidebar.test.cjs`.

## Automatic first recording (plugin 0.5.5)

Opening the plugin now starts one recording after the HUD is created, the Android page connects, and the current conversation has synchronized. Wait for the Listening indicator before speaking. The initial hint is `Tap: send · 2 taps: cancel`. A single tap finishes dictation and submits through the existing browser flow; a double tap cancels. After that first recording, use the existing hold-to-talk/release-to-submit controls for additional turns.

An automatic recording ignores the press/release that can arrive from the custom plugin-launch shortcut. Cached conversation data cannot trigger it. Cancel, menu navigation, errors, or a lost connection consume the launch opportunity; reconnecting or refreshing history does not restart recording. Native contextual-menu foreground events do not trigger it either. Opening a new plugin instance enables a new first recording.

The automatic recording cancels after 60 seconds if it has not been submitted. Normal held recordings retain their existing 60-second submission limit. Silence detection is not included. To browse history instead of dictating, double-tap to cancel, then double-tap again for the menu.

This update requires only the 0.5.5 EHPK; keep Android companion 0.5.3. Tests execute the plugin with a fake Even bridge and WebSocket to verify readiness, one-time launch behavior, gestures, and reconnection. Validate launch from the customized hold shortcut, tap submission, double-tap cancellation, and reopening after Exit on actual G2 hardware.

## Fresh conversation on launch (plugin 0.5.6)

Each new plugin instance waits for live history before starting its initial recording. If the browser is already on a blank new-chat page, it starts directly; otherwise the plugin sends the existing new-chat command and waits for a history response specifically acknowledging an empty new chat. Unrelated history responses cannot start recording while navigation is pending. On error, cancellation, lost connection, or a 20-second navigation timeout, it does not automatically fall back to recording in the previous conversation. An already requested browser navigation may still complete after cancellation.

Hold-to-talk follow-ups stay in the current chat. Chat history can be used to intentionally resume older chats. Exit still leaves the Android service and ChatGPT account signed in. Reopen after Exit to start another fresh conversation. Silence detection and Android companion changes are not included.

Install the 0.5.6 EHPK with Android companion 0.5.3. Tests exercise the exit/relaunch flow, fresh versus existing conversations, acknowledgement gating, errors, timeout, cancel, and follow-up recording; verify the actual new-chat navigation on G2/GeckoView.

## Automatic submission after silence (plugin 0.5.7)

The first recording on a fresh plugin launch now submits after six consecutive seconds of quiet audio, following at least 200 ms of detected voice-like activity. The HUD displays an auto-send countdown; louder activity resets it. Single tap still submits immediately, and double tap cancels. Later hold/release turns do not use the detector. Launch recordings still cancel at the 60-second limit instead of submitting unattended.

The plugin examines its existing 16 kHz signed little-endian PCM using 20 ms RMS-energy windows, DC-offset removal, an adaptive background floor and separate onset/quiet thresholds. It does not perform transcription or store a second copy of audio. The estimator measures audio samples as well as elapsed time, resets on an audio gap over 500 ms, and ignores malformed or oversized packets for detection. Missing audio is not counted as silence. Processing starts only after the browser reports Listening. The detector is an energy heuristic, not a model that can reliably distinguish voices from music or nearby speech; sustained background noise may prevent auto-send and loud background sounds can look like speech. Test in quiet rooms and noisy conditions before relying on it.

Install plugin 0.5.7 with Android companion 0.5.3. No extra dependencies, protocol changes, or Android rebuild are needed. Automated tests use synthetic PCM to cover the silence boundary, resumed speech, initial quiet, impulses, moderate noise, frame gaps, manual overrides, disconnects, and unchanged follow-ups. Real G2 microphones and firmware event cadence still require hardware validation.

## Breath-resistant silence countdown (plugin 0.5.8)

Resumed activity now needs 200 ms of consecutive 20 ms audio windows at or above the stronger speech threshold (the greater of -44 dBFS and the adaptive background floor plus 12 dB). Short loud events pause the six-second countdown without discarding already observed quiet audio; weaker events below the speech threshold do not reset it. While a possible speech onset is being evaluated, automatic submission is suppressed. Confirmed resumed speech resets the entire countdown. Missing audio still resets the quiet interval and pending onset evidence.

This is a tuning change to the existing energy detector, not voice classification: a breath that is loud enough and lasts at least 200 ms may still reset the timer, and very quiet or intermittent speech may not qualify. Test normal and deep breathing, short words, and resumed speech near the deadline on actual hardware. All launch, manual override, timeout and held follow-up behaviors remain unchanged. Install only the 0.5.8 EHPK with the existing Android 0.5.3 companion.

## Restore resumed-speech sensitivity (plugin 0.5.9)

Restore the v0.5.7 adaptive reset threshold (greater of -48 dBFS and noise floor plus 8 dB) while retaining the v0.5.8 requirement for 200 ms of consecutive qualifying windows. Initial speech detection stays at the greater of -44 dBFS and noise floor plus 12 dB. This isolates reset-threshold sensitivity after device testing showed the v0.5.8 threshold could show a countdown during speech.

The six-second silence window, countdown presentation, audio forwarding, brief-noise handling, and manual controls are unchanged. Synthetic PCM tests cover softer sustained speech, brief softer sounds, the unchanged initial gate, and below-threshold background audio. Install the 0.5.9 EHPK with Android companion 0.5.3. Validate conversational speech and breathing on G2 hardware before further tuning.

## Intermediate resume threshold (plugin 0.5.10)

Raise only the minimum resumed-speech threshold from -48 to -46 dBFS after device testing showed walking noise could interrupt automatic submission. The effective reset threshold is now the greater of -46 dBFS and the adaptive noise floor plus 8 dB. Initial speech detection, 200 ms consecutive activity requirement, six-second quiet duration, HUD presentation, audio forwarding and manual gestures remain unchanged. Regression tests verify sustained activity between the old and new thresholds no longer resets the countdown, while activity above the new threshold still resets after 200 ms.

Install the 0.5.10 EHPK with the unchanged Android 0.5.3 companion. Real-world walking and conversational speech still require validation; the energy detector cannot reliably distinguish speech from mechanical noise.

## Validation

Check the HUD menu, gestures, history, errors, Android status, notification, and screen-off operation on your own device. Native build success is not a hardware or security certification. The upstream relay's local unauthenticated broker and browser automation risks remain unchanged.

