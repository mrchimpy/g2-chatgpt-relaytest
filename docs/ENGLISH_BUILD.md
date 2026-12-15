# English fork: build and install

This fork localizes the glasses-side UI and native Android companion, including connection status and notifications. ChatGPT page selectors remain bilingual. The Android application ID and loopback protocol are unchanged.

Versions: Even Hub plugin 0.5.3; Android companion 0.5.2 (versionCode 19).

## GitHub Actions

Use the **Build G2 Relay** workflow from the Actions tab. A push to main or a manual run builds the debug ARM64 APK and, if configured, the Even Hub package in separate jobs. For the plugin, enter your existing Even Hub package ID and optional display name in the workflow dispatch form, or configure repository variables `EVEN_PACKAGE_ID` and `EVEN_APP_NAME`. Do not upload using the original author's package ID. If no personal package ID is configured, the plugin job skips packaging. For a plugin-only manual run, uncheck `build_android` to skip the unchanged APK. The workflow never logs into Even Hub, uploads to Even, publishes a release, or uses ChatGPT credentials.

Download the ZIP artifacts from the successful workflow run and extract the APK or EHPK. The APK is debug-signed. GitHub-hosted runner debug certificates are ephemeral unless you configure your own persistent debug keystore using the repository Actions secret `G2_DEBUG_KEYSTORE_B64` (base64 of a standard Android debug keystore, alias androiddebugkey, standard debug passwords). Keep that key private. An existing APK signed with a different certificate must be uninstalled before installing this APK; uninstalling deletes its local browser session. APKs signed with the same certificate and a higher version code can be installed in place.

## Install the Even Hub package

Use the package ID of your existing private beta. With the Even CLI authenticated locally, upload the downloaded EHPK and promote version 0.5.3 to beta. Do not run a public publication command. Your tester membership is unchanged. If you already uploaded this version, bump the plugin manifest and package versions before rebuilding.

## Local build

Follow upstream README requirements (Node.js 24, JDK 21, Android SDK platform 37.2). To build the APK from repository root:

```sh
cd android
./gradlew assembleDebug
```

The APK is at android/app/build/outputs/apk/debug/app-debug.apk. On Windows use gradlew.bat.

For the Even plugin, set your own package ID in plugin/app.json before packaging. Then run npm ci and npm run pack inside plugin/. The manifest must match the existing beta. The original MIT license and upstream attribution remain intact.

## Tap-then-hold to close the HUD (0.5.3)

From the main conversation view, tap once and immediately hold. If the SDK reports a long-press event within 750 ms of the tap event, the plugin requests immediate shutdown (mode 0). This is a private-beta convenience; the existing confirmed menu Exit is unchanged. The shortcut also works during a reply, without cancelling the request on the companion. It does not arm while recording or in a list menu. A normal hold, double tap, swipe, and release retain their previous meanings. The companion APK is unchanged. Actual gesture-event timing and immediate close support must be verified on the G2 hardware; if they do not work, use the menu Exit or adjust the gesture window after testing.

`npm test` in `plugin/` runs the timing recognizer regression tests. CI runs these before type-checking and bundling.

## Validation

Check the HUD menu, gestures, history, errors, Android status, notification, and screen-off operation on your own device. Native build success is not a hardware or security certification. The upstream relay's local unauthenticated broker and browser automation risks remain unchanged.
