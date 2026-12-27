# English fork build and install

## FaceClaw trial · Plugin 0.6.14 with Android 0.6.7

For an existing installation, keep FaceClaw, G2 Relay Trial and your pairing. In My Relay 0.6.13, tap once, hold the second tap and select **Exit**. In 0.6.12, double-tap to reach **Exit**. Extract the new EHPK to Download, then use **FaceClaw → Files → Internal storage → Download** to install it over the same package. Open My Relay again. Skip the pairing steps below if already paired.

### Controls on FaceClaw

| Gesture | Action |
| --- | --- |
| Tap in the chat | Start recording. Wait for **Recording over BT** or **Recording over G2**, speak, then tap again to send. |
| Double-tap during preparation or recording | Discard the prompt and stay in the chat. |
| Double-tap in the chat outside recording | Focus the app switcher. Return to the same chat and reading position. Submitted replies can finish while you are away. |
| Tap once, then press and hold on the second tap | Open the FaceClaw window menu. **Exit** is first. **Show phone UI** follows the relay commands. |
| Double-tap in a menu or list | Go back one level. |
| Swipe | Page through the conversation with a brief bounce, or move the menu selection. |

A hold by itself belongs to FaceClaw. The stock Even host keeps its double-tap menu when idle.

### Display

Choose **Display** in the menu. Standard keeps eight conversation lines and its footer. Compact A remains the default with nine lines. **Compact A Extended (15 lines)** uses the extra height in FaceClaw Full Screen. It keeps Compact A’s font, line spacing, wrapping, horizontal margins and status line. The plugin saves the selection and preserves your reading position.

The body moves briefly on each swipe, including when you reach the first or last page. The header and footer stay in place. See [display verification](display-density-enhancement.md) for the movement and paging checks.

If FaceClaw declines the taller layout, My Relay falls back to Compact A. If the last line is cut off in a smaller view, choose Compact A. The nine-line layout returns immediately. FaceClaw 0.9.1 reserves the taller window until you choose **Exit** and reopen My Relay. Switching apps keeps the window open.

### Install and pair on Android

1. Exit My Relay and stop any running relay companion with its Exit button. Install `g2-relay-trial-0.6.7.apk` from the **g2-relay-trial** Actions artifact. If Android rejects the signing key, uninstall only the previous Trial, then install again. Uninstalling clears its local login and pairing.
2. Open G2 Relay Trial, sign in if needed, and tap the ChatGPT page once. Wait for the page to connect.
3. Extract the EHPK into Download on the phone. In the FaceClaw launcher, open Files → Internal storage → Download, select the EHPK and choose Install. Allow the glasses microphone and local network access if prompted. For a local package, [FaceClaw supports direct EHPK installation](https://github.com/jimrandomh/faceclaw#evenhub-app-notes). Close My Relay again if it launched during installation.
4. Connect one headset with a voice input. If the companion still says **BT on** from the Even app, tap it to forget that pairing. Choose **BT off** then **Enable** and grant microphone access. Within 90 seconds open only My Relay in FaceClaw. The companion should show **BT on**. The HUD indicates which microphone the current turn uses.
5. To switch back to the Even app, exit My Relay, turn BT off, then enable and pair again in the other host. To use just the glasses, leave BT off.

**BT on** indicates a paired plugin. The FaceClaw trial now checks for a compatible voice input on each recording tap. Without one, that turn uses G2. Connect the earbuds and tap again for the next turn. If two eligible headsets are present, Android must indicate the active one. Losing a selected input while speaking cancels that turn. The companion checks the selected route before forwarding headset audio. The stock app uses a variable loopback port. [FaceClaw's Android WebView](https://github.com/jimrandomh/faceclaw/blob/0.9.1/app/apps/evenhub/webview.ts) uses an HTTPS origin for each package. Pairing stores that origin and the verified plugin public key on the phone. The existing signature check, manual pairing window and Bluetooth route checks still apply. The standalone BT Test diagnostic retains its loopback-only requirement.

### Switcher and device checks

- Test both the R1 and a glasses touchpad. Double-tap while idle, return from the switcher, and tap once. Confirm recording starts in the same chat. Double-tap while preparing and again during a separate recording. Both should discard the unsent prompt and leave the next tap ready.
- In Full Screen, tap once and hold the second tap. Check that one menu opens without starting a recording. Choose **Display → Compact A Extended**. Scroll through a numbered reply with at least 31 lines. Swipe in both directions, then try to move past each end. Watch for a short bounce without a right-edge flash, check the bottom row and verify the saved setting after exiting and reopening. Switch to Compact A while partway through the reply and verify the first visible line stays in place.
- Switch away just after sending, then while reading a long streaming reply. Return and confirm the answer and scroll position are preserved. Ask a follow-up in the same chat.
- Returning to the relay checks the connection in the background. Normally the check times out in two seconds. Tapping while it is pending starts the microphone immediately and gives the phone three seconds from the tap to respond. A response clears this timeout. The separate 15-second dictation preparation limit still applies.
- If the phone stays silent, My Relay cancels any unsent recording and tries a second connection in a Web Worker when supported. Both connections use the same launch ID. The second proves pairing again. The first stays open until the broker admits the second. If the backup fails, the first can still recover using a late reply or a phone resume event. Bring FaceClaw to the foreground on the phone if recovery stalls. Wait for the chat or tap to retry when prompted. A new recording always requires another tap.
- With earbuds connected, tap once and wait for **Recording over BT**. Pause for several seconds, then tap again. Confirm one prompt arrives in ChatGPT. Double-tap during the next recording and verify that the prompt is discarded and the menu stays closed.
- Disconnect the headset between turns and repeat with **Recording over G2**. Reconnect the headset and check for **Recording over BT** in the same chat. Check a follow-up and scroll through a long reply as it finishes. While idle, tap once, hold the second tap and choose **Exit**.
- A recording under 0.8 seconds or one left open for 60 seconds is cancelled. Silence never submits a message. A host notification that the plugin left the foreground cancels an unsent recording. A reply already submitted continues normally.

### Isolating a phone background stall

Keep the phone unlocked and the earbuds connected. Start each run by closing and reopening My Relay. Use a short prompt and follow-up with an easily recognizable answer.

1. Leave FaceClaw visible on the phone. Switch to another glasses app for about a minute, return to My Relay, and ask a third question in the same chat.
2. Keep My Relay selected on the glasses. Put another app in front of FaceClaw on the phone for 80 seconds. Try a third question. If it stalls, bring FaceClaw back without closing My Relay. Check both earlier turns and, if the question was never sent, tap to record it again.

This trial samples the connection once about 70 seconds after the first connection when idle. It compares a local browser message with a round trip to the companion. The sample neither records audio nor triggers recovery. The phone console includes timing and visibility under `[G2Focus]`. No extra diagnostics appear on the glasses.

Run this before opening My Relay. It works in Termux with ADB connected to the phone on port 5555. Substitute the device listed by `adb devices` if different. Stop with Ctrl+C.

```sh
adb -s 127.0.0.1:5555 logcat -T 1 -v time G2RelayMic:I G2RelayTurn:I FaceclawEvenHubConsole:I "*:S"
```

## Plugin 0.6.8 with Android 0.6.5

Plugin 0.6.8 keeps your place when a reply finishes and the phone refreshes the same conversation. If you already have Android 0.6.5, update only the glasses plugin. Your display preference, Bluetooth setup and hold-to-talk controls stay the same.

To check the fix, swipe to page three while a long answer is still arriving. Remember the first visible line. Wait for the answer to finish, then swipe forward to the end and compare the last line with the phone. Repeat on a follow-up. **Jump to latest turn** should still take you to the question.

Android 0.6.5 separately addresses interrupted replies and missing dictation controls. Both fixes await device verification.

## Android 0.6.5 trial with plugin 0.6.7

This companion trial addresses bug 8. Keep the existing My Relay plugin and display settings. The companion keeps reading an open response even if the page briefly marks an intermediate message complete. It also checks for the Dictate button while waiting for an earlier dictation to close. If the control stays missing, the hold ends with a retry prompt. The app never resends that recording.

1. Exit My Relay and stop the running Android relay. Install `g2-relay-trial-0.6.5.apk` from the **g2-relay-trial** artifact. A different signing key requires uninstalling the existing Trial first, which clears its local browser session and Bluetooth pairing. Live can stay installed.
2. On a fresh install, sign in to ChatGPT, tap the page once and reconnect Bluetooth input if needed. Keep hold-to-talk and release-to-send as usual.
3. Ask for a long, multi-part answer with a distinctive last line. Compare the ending on the glasses and the phone. Try a hold during a pause. It should leave the answer intact. Once the reply finishes, hold again and verify one follow-up in the same chat.
4. Check a quick answer and a cancelled hold, then exit and reopen. The existing five-second new-chat preparation still applies. If dictation fails, note whether the phone has the last line and whether it shows Stop, Dictate or neither. No conversation text or audio is needed.

## Android 0.6.4 with plugin 0.6.7

The companion prepares a blank ChatGPT conversation while My Relay is closed. Keep plugin 0.6.7 and your saved display preference. If you already use Android 0.6.4, no reinstall is needed. Hold to talk, release to submit, double-tap to cancel and the Bluetooth controls are unchanged.

### Installing the Android trial

1. Close My Relay on the glasses. Tap **Exit** in any running Android relay so only one companion uses port 8777.
2. Download **g2-relay-trial** from the GitHub Actions run. Extract the ZIP and install `g2-relay-trial-0.6.4.apk` on an arm64 phone. This is **G2 Relay Trial** (`com.g2codeterminal.relay.bttrial`). If the certificate differs from your installed Trial, Android will reject an in-place update. Uninstalling Trial clears its browser session and pairing. Live has separate storage and can stay installed.
3. On a fresh install, open Trial, sign in to ChatGPT, tap the page once to enable browser audio and wait for the page connection. To use earbuds, choose **BT off**, then **Enable**, grant microphone access and open My Relay within 90 seconds. Confirm **BT on**.

### What to expect

- After the last chat plugin disconnects, the companion waits five seconds before opening a new conversation. A reconnect from the same launch during that interval keeps the existing conversation. A different launch can start preparation immediately and share any navigation already underway.
- Submitted turns finish first. A disconnected hold without a release is canceled. A long connection outage can look like an exit. Earlier conversations remain in Chat history.
- A blank page needs no click. The background operation leaves a new phone-side draft or a different conversation alone. If the companion restarted or preparation failed, the existing plugin uses its usual history response to request a fresh chat when needed. There is no extra readiness request. Cached text on the glasses can briefly appear before synchronization.

### Device checks

1. Ask a question, wait for the answer, then exit only the glasses plugin. Watch the phone for a blank chat after about five seconds plus navigation time. Reopen and confirm the HUD is ready for a hold. Confirm the previous thread remains in Chat history.
2. Repeat and relaunch immediately. Expect a single fresh chat with no second reset after five seconds. Ask a follow-up while staying in the plugin and confirm the thread stays open.
3. Exit during a longer answer. Confirm it finishes in the original chat before the companion returns to a blank one. Repeat the normal exit with the phone locked to check background behavior.

## Plugin 0.6.7 private trial · Directional bounce and full-page swipes

Update the glasses plugin only. Keep Android 0.6.4, your signed-in session, Bluetooth pairing and saved display preference. The text moves briefly in response to each swipe. The native font, horizontal margins and line wrapping stay the same as in 0.6.6. The first row sits 4 px closer to the header.

Compact A advances nine rows and Standard advances eight. A short final page leaves the remaining space empty. The page indicator counts the actual pages, and swiping back restores the previous page. **Jump to latest turn** places the latest question at the top. **Go to beginning** restarts paging at the first line of the conversation.

Try a long answer with the ring and temple control. Watch for the directional bounce, check the right edge, then swipe back from a short final page. See [display verification](display-density-enhancement.md) for the exact checks.

## Plugin 0.6.6 private trial · Matching line breaks and smoother swipes

Update only the glasses plugin. Keep Android 0.6.4, the signed-in session, Bluetooth pairing and the saved display preference. Both layouts use the native font. Standard shows eight rows and a footer. Compact A shows nine rows and keeps notices in the header.

This version uses the G2 font measurements in `@evenrealities/pretext` 0.1.4. Both layouts have 4 px of padding and wrap the conversation at 560 px. A separate empty text container receives gestures to keep the native scroll animation off the reply. The display menu, hold to talk, release to send and double-tap to cancel are unchanged.

Open a familiar long reply in **Chat history**, choose **Go to beginning**, and switch between layouts through **Display**. Compare the words at the ends of the first eight rows. Swipe down once and back up, then swipe up at the top. Check the right edge and the ninth row. See [the simulator results and hardware checks](display-density-enhancement.md).

## Plugin 0.6.5 private trial · Compact A

Update the Even Hub plugin only. Keep the installed Android companion, browser session and Bluetooth pairing. Compact A is the default on first use. The conversation has nine rows under the status line, with brief notices in that line. The native font and 48-unit wrapping budget are unchanged.

Double-tap while idle, open **Display**, and tap **Standard (8 lines)** to restore the footer or **Compact A (9 lines)** to reclaim the space. The dot marks the active layout. Back returns to the main menu. The plugin saves the selection locally under `chatrelay.display`. Changing layouts keeps the current conversation open and sends no history or new-chat request. Exit stays first.

To check the build, compare the same long reply in both modes. Verify the last row, swipe overlap, a mid-reply switch and the saved selection after relaunch. Check hold, release and double-tap cancellation on each available audio route. See [display density results](display-density-enhancement.md) for the simulator comparison and remaining device checks.

## Android 0.6.3 trial with plugin 0.6.2

This test build covers reply completion, busy recovery and transcription after silence (backlog items 1, 4 and 5). The glasses package, microphone selection, hold-to-talk, history menu and scrolling are unchanged.

1. Keep the signed-in Live installation. Exit My Relay, tap **Exit** in the active Android companion and close BT Test. Only one companion can own port 8777.
2. Extract the **g2-relay-trial** artifact and install `g2-relay-trial-0.6.3.apk`. **G2 Relay Trial** uses `com.g2codeterminal.relay.bttrial` and separate storage so a rotating debug certificate cannot overwrite Live.
3. Open Trial, sign in to the desired ChatGPT account and tap the page once to enable browser audio. Wait for the page connection. With the plugin closed, use **BT off** then **Enable**, grant microphone permission and open My Relay within 90 seconds to pair. Without BT enabled the plugin uses the G2.
4. For rollback, exit the plugin and Trial, then reopen Live. No Even Hub update is required in either direction.

### Suggested checks on each microphone

- Ask a short question, open Chat history, then ask a follow-up in the same chat. Repeat a few times. Expect one response per release and normal access to history after completion.
- Ask for a long answer. A genuine reply can pause without freeing the composer. Try Refresh while it streams, then wait for completion and ask a follow-up. The relay should neither abandon the chat nor send a duplicate.
- Hold for two seconds without speaking and release. Expect a retry hint if the audio is empty. Immediately dictate a real prompt. Try a pause of one to two seconds and another over six seconds between phrases. Release only after finishing. Both phrases should reach one message.
- Only actual zero samples can be rejected locally. Ordinary room noise goes to the normal transcription service. An explicit empty result ends the wait early. A missing response still has a 20-second deadline. The relay does not infer speech from a volume threshold.

For an intermittent failure, record the Android and plugin versions and the input source. In PowerShell, replace the serial from `adb devices -l` and run `adb -s "SERIAL" logcat -v time -T 1 G2RelayTurn:I G2RelayMic:I "*:S" > G2Relay-0.6.3.txt`. Stop with Ctrl+C. The turn tag records states and counts without conversation text. Use a narrow tag filter when sharing logs.

The browser tests use local Playwright fixtures. Run `node --test android/tests/*.test.cjs` with Playwright and Chromium available. Android builds include `assembleBtTrial` alongside the existing APK targets.

## Hold to talk with plugin 0.6.2 and Android 0.6.1

If you already use G2 Relay Live 0.6.1, update only the Even Hub plugin. Keep your Android installation, signed-in browser session and Bluetooth pairing. The Android 0.6.1 pairing prompt describes the old automatic start. With plugin 0.6.2, opening My Relay prepares a fresh chat and leaves both microphones off.

The standard companion and the separate **G2 Relay Live** build support Bluetooth input for My Relay on Android 12 and later. The wake phrase and app launch stay with Even. The relay only asks Android for a communication route after the plugin has opened and a dictation turn starts. It clears its request and exits communication mode when the turn ends. Other audio, especially music, can be interrupted or change quality during a headset turn.

### First setup

1. Keep the signed-in G2 Relay installed. Exit the glasses plugin, tap **Exit** in the normal companion and close G2 Relay BT Test. Only one app can use the loopback port 8777.
2. Install the **g2-relay-live** APK from Actions. Its package ends in `.btlive` and has separate browser storage. Sign in to ChatGPT in this app, tap the page once to enable Web Audio and wait for the page connection. Allow notifications to see the service status.
3. Update your existing Even Hub beta to plugin 0.6.2. No changes to system voice commands or Even's audio settings are needed.
4. With the glasses plugin closed, tap **BT off** on the phone, choose **Enable** and allow microphone access while using the app. Open My Relay within 90 seconds. This pairs the next compatible local plugin without starting a dictation. Check for **BT on** on the phone. Tap that button to disable Bluetooth and forget the pairing.
5. The companion remembers the paired public key and can enable its microphone service while visible. The service can then support turns with the phone locked. Reopen the phone app after a system restart or process kill and confirm **BT on**. If pairing fails or the plugin storage is cleared, disable and pair again. Only pair when you control the phone and the next local launch.

### Recording behavior

- The plugin signs a fresh challenge with a per-install key from its own storage. The companion checks the signature against the pinned public key. An unpaired client cannot start Android recording. This protects the new microphone path. The existing general chat and debug endpoints still use the original local protocol.
- With one eligible SCO or LE headset at launch, the paired plugin uses that input on the first and subsequent turns. Without an eligible headset, with BT disabled or with a legacy companion, it uses the G2. Exit and relaunch to reconsider the source.
- On each launch the plugin waits for live history, reuses a blank chat or requests a new one. Wait for **Hold: talk** before pressing. If the new chat cannot be confirmed, choose **New chat** from the menu to retry. Follow-ups stay in the current conversation. Choose **Chat history** to resume an older one.
- Hold until **Recording over BT** or **Recording over G2** appears, speak and release to submit. A pause of any length within the hold limit leaves the recording running. The previous six-second countdown and automatic submission are disabled. The detector is preserved in `plugin/src/silence-detector.ts` for offline tests and excluded from the live bundle.
- Double-tap while recording to cancel. When idle, double-tap for the menu and tap to select. A single tap in the chat does nothing. **Exit** stays first and closes immediately.
- Releasing before the input is ready or below the 800 ms minimum cancels the turn. At 60 seconds from the start of the hold the plugin cancels the recording, even if the release event is lost. A Bluetooth setup failure or lost connection also cancels the turn. Reopen My Relay to select the source again.
- Verified 16 kHz mono PCM streams into the existing browser dictation session. Cancelling requests cancellation at the page and skips the send command. Audio already delivered to the browser cannot be recalled. Android can briefly switch to an internal mic before route loss is detected.
- After pairing, confirm an idle launch. Hold, speak, pause for eight seconds and continue before releasing. Check for one reply. Test a follow-up, a cancellation, a headset disconnect and a locked-screen launch. Then relaunch without earbuds to verify G2 fallback. Use the targeted log command below with filename `G2Relay-mic-0.6.2.txt`. A live submission log records the stop command to the browser. Confirm the actual transcript and reply on the HUD.
- To return to the old setup, tap **Exit** in Live, then start the original companion. The updated plugin retains G2 dictation with 0.5.3.

## Bluetooth check in 0.6.0.1

Only the separate test app can wait for a missing Android recording configuration. The 500 ms deadline starts when `startRecording()` returns. The meter checks again every 25 ms while the selected Bluetooth output, actual input route and all active microphones match. It reads no samples until the configuration also confirms the input and the client is unsilenced. An unknown or conflicting route stops the check immediately. Once verified, any missing configuration stops it too.

If replacing a test APK signed with a different certificate, uninstall only **G2 Relay BT Test** (`com.g2codeterminal.relay.btcheck`). Then install the new test APK. For a retest, repeat the live check first and disconnect the headset on a second run only after the first run succeeds.

### Keep the working companion installed

Use the **g2-relay-bt-test** artifact to install **G2 Relay BT Test** alongside the signed-in app. Its application ID ends in `.btcheck`. It opens no browser and has no foreground service. Each app needs the same loopback port, so run one at a time.

1. Use plugin 0.6.0, 0.6.1 or 0.6.2 and install the separate test APK. Keep the existing companion installed.
2. Exit the plugin on the glasses. In the original Android companion, tap **Exit**. Open **G2 Relay BT Test**. If it reports a port conflict, exit both apps, then reopen only the test app.
3. **Detection without recording** — With the test app visible, launch My Relay directly. The phone reports whether it sees a single eligible headset. The glasses display `Ready`. No microphone permission is needed. Double-tap and choose Exit, change the headset connection, then relaunch to compare.
4. For the optional live check, follow the steps below, using **BT test** in the test app. Keep the test app visible. It needs no ChatGPT login.
5. Exit the plugin and the test app. Reopen the original Android companion and launch the plugin normally. Its G2 recording label works with companion 0.5.3.

The separate **g2-relay-android-en** artifact is the full companion. Use that build only for a clean installation or a matching signing key. Uninstalling a signed-in build to work around a debug certificate mismatch erases its local session.

### Regular chat and the optional live check

**Normal chat still uses the G2.** This section describes the original 0.6.0 check flow. On Android 12 or later, the 0.6.0 companion checks for a compatible headset once at launch. A reconnect retains the same launch ID. Opening a normal chat never starts an Android recorder, even if earbuds are connected. Leave the companion microphone permission denied to use discovery and G2 chat alone. Look for `Recording over G2` on automatic and held turns. The six-second countdown takes precedence during silence.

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

Run `npm test` and `npm run build` under `plugin/`. Run `./gradlew testDebugUnitTest assembleDebug assembleBtCheck assembleBtLive` under `android/`. Simulated routes, gesture tests and successful builds cannot establish how a particular handset routes Bluetooth or how well the earbuds reject competing voices.

## GitHub Actions

Use the **Build G2 Relay** workflow from the Actions tab. A push to main or a manual run builds the debug ARM64 APK and, if configured, the Even Hub package in separate jobs. For the plugin, enter your existing Even Hub package ID and optional display name in the workflow dispatch form, or configure repository variables `EVEN_PACKAGE_ID` and `EVEN_APP_NAME`. Do not upload using the original author's package ID. If no personal package ID is configured, the plugin job skips packaging. For a plugin-only manual run, uncheck `build_android` to skip the unchanged APK. The workflow never logs into Even Hub, uploads to Even, publishes a release, or uses ChatGPT credentials.

Download the ZIP artifacts from the successful workflow run and extract the APK or EHPK. The APK is debug-signed. GitHub-hosted runner debug certificates are ephemeral unless you configure your own persistent debug keystore using the repository Actions secret `G2_DEBUG_KEYSTORE_B64` (base64 of a standard Android debug keystore, alias androiddebugkey, standard debug passwords). Keep that key private. An existing APK signed with a different certificate must be uninstalled before installing this APK; uninstalling deletes its local browser session. APKs signed with the same certificate and a higher version code can be installed in place.

## Install the Even Hub package

Use the package ID of your existing private beta. With the Even CLI authenticated locally, upload the downloaded EHPK and promote its matching version to beta. Your tester membership is unchanged. If the same build is already uploaded, check it in Even Hub before promoting it. A different build needs a new version.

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

**Version history.** The 0.5.5 through 0.5.10 notes below describe earlier builds. Plugin 0.6.2 preserves fresh conversations and replaces automatic recording and silence submission with hold-to-talk.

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

