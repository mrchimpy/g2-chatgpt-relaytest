# G2 ChatGPT Relay — Bug backlog

Bugs 1–7 were reported on 2026-12-15. Bug 8 was reported on 2026-12-17.

All eight reports remain open. The Android 0.6.3 trial targets **1, 4 and 5** with plugin 0.6.2. Local browser fixtures reproduced failure modes described below. The exact triggers on the glasses still need field confirmation. The 0.6.8 plugin trial targets **3** while retaining the 0.6.7 page boundaries. Bug 6 concerns thread synchronization. Bug 7 concerns a possible Bluetooth input conflict. Android 0.6.5 targets **8**, a missing Dictate button after a reply cut off. Both new fixes await device verification. The effect of the Android 0.6.3 trial on bugs 6–8 is unknown.

## 1. Response completion state desynchronization

**Candidate in 0.6.3.** The relay now observes a new visible answer even if generation starts and ends between polls. The completion event belongs to that send and releases deferred history. Verify several quick replies, sidebar refresh and a long answer on the device.

- Priority: High
- Frequency: Intermittent; does not occur consistently. Trigger and reproduction rate unknown.
- Observed: All ChatGPT response text has arrived, but the relay still indicates that ChatGPT is replying. This appears to interfere with refreshing the sidebar conversation history. The issue concerns response completion, not microphone recording state.
- Expected: Recognize the end of a response and transition to idle reliably; conversation history refresh should remain available.
- Investigation: Correlate page-side completion detection, relay messages and plugin busy-state transitions. Compare successful and failed turns.
- Acceptance: Completed turns release the busy state and allow normal subsequent turns and history refresh; verify across repeated turns.

## 2. Unintuitive paginated scrolling

- Priority: Medium
- Frequency: General usability issue; not reported as intermittent.
- Observed: Page breaks are not clean, making reading across pages confusing.
- Expected: Smooth, progressive scrolling resembling native Even G2 modules, with clear continuity between pages.
- Investigation: Review text wrapping, page boundaries, navigation increments and rendering during streaming.
- Acceptance: Forward and backward navigation preserves reading continuity without skipped or unnecessarily repeated content; evaluate long and short responses, including streaming text.

## 3. Reading position resets upon response completion

**Open for device verification in plugin 0.6.8.** Reproduced on December 22, 2026 with the compiled 0.6.7 plugin, SDK 0.0.16 and simulated bridge events. The final reply left page three selected. The subsequent history snapshot called `showLatestTurn()` and returned both profiles to page one. The trial keeps the reader's position when the snapshot describes the same completed turn. It also accounts for a newly assigned chat ID, changes to the visible text and the companion's rolling history window.

- Priority: Medium
- Frequency: Intermittent; does not occur consistently. Trigger and reproduction rate unknown.
- Observed: When ChatGPT finishes generating, the response display sometimes jumps to the first page even if the user has already scrolled several pages down.
- Expected: Preserve the user's reading position across streaming updates and final rendering, including when pagination changes.
- Device check — In a fresh chat, swipe twice during a long answer. Remember the first line, wait through completion and the history update, then page forward and back. Repeat on a follow-up. Verify that **Jump to latest turn** still returns to the question and that selecting another chat opens its own latest turn.
- Acceptance: A user reading a later page stays at the same logical reading position when generation completes, subject to valid content bounds; verify repeatedly.

## 4. Persistent busy-state lockout

**Candidate in 0.6.3.** The observer and the next-turn check share one test for visible generation controls. Refresh acknowledges a live reply without restarting the page. Check recovery in the same thread after genuine completion or failure. No automatic retry is performed.

- Priority: High
- Frequency: Intermittent; does not occur consistently. Trigger and reproduction rate unknown.
- Observed: The relay displays `ChatGPT is still replying, hold to try again.` In the reported instance, refreshing the view and starting a new chat were necessary to clear the issue.
- Expected: Detect and recover from stale busy states without requiring abandonment of the current conversation. Do not prematurely interrupt legitimate in-progress responses or resend messages automatically.
- Investigation: Trace response lifecycle and stale-state recovery across page, companion and glasses plugin.
- Acceptance: A genuinely finished or failed turn can release a stale busy state and allow a new turn in the existing conversation without duplicate sends; verify across repeated turns and recovery scenarios.

## 5. Silence causes transcription to stall

**Candidate in 0.6.3.** Fully zero PCM cancels on release. Empty responses, failed requests and timeouts return a retryable error. Late results cannot authorize another recording. Test normal speech, quiet-only input and natural pauses on both sources. There is no silence countdown.

- Priority: High
- Frequency: Not yet established; reported trigger is recording more than approximately one second of silence.
- Observed: After recording more than approximately one second of silence, RelayGPT gets stuck in the `Transcribing` state and does not progress normally.
- Expected: Silent recordings should terminate cleanly with a no-speech indication or return to idle. Recordings containing speech and natural pauses should transcribe normally. A failed transcription should release the busy state and allow another attempt.
- Investigation: Check silence detection, audio finalization, empty transcription results, timeout handling and state transitions between recording, transcription and idle. Test both the G2 microphone and Bluetooth audio input; affected input sources and root cause are unverified.
- Acceptance: Test silence-only recordings and speech with pauses around and above one second. The relay must either produce a valid transcript or recover to idle with actionable feedback, without an indefinite transcription state or unintended empty submissions.

## 6. Intermittently missing follow-on messages in active thread

- Status: Open; user-reported, not independently reproduced. Reported 2026-12-15.
- Priority: High (proposed because conversation completeness is affected).
- Frequency: Intermittent; no reliable reproduction sequence or measured rate.
- Observed: The reporter sometimes finds that follow-on messages are not present in the thread. It is not yet established whether the missing content is a user message, an assistant reply, or both; whether whole turns or portions are absent; or whether the messages are present in the companion browser's ChatGPT thread. Do not infer that a message was never sent or was lost server-side.
- Suspected workaround: Initiating a refresh and closing out the plugin appears to resolve the issue, according to the reporter. The exact order, whether reopening is necessary, and whether either action alone suffices are unconfirmed.
- Expected: The active thread reliably displays all subsequent messages in order, subject to the intentional history window, without requiring refresh or plugin exit. If synchronization is incomplete, recovery must reconcile the correct thread without duplicating or resending messages, silently dropping newer content, or interrupting an active response.
- Version/environment: Reported during use of the G2 ChatGPT Relay. Exact installed Android and plugin versions, microphone source, connection state, and applicability to the Android 0.6.3 trial are unknown. No claim of a regression or a fix in that build is made.

### Investigation context

- Potential relationship to bugs 1 and 4: response completion/busy-state errors could delay conversation history delivery. This is a hypothesis only; the reporter did not report a stale busy indicator or error message in conjunction with bug 6. Keep this report separate.
- Code reference (reviewed at main, commit `312bfb6e1077a276de1a1b110667f28fa46b854f`): `android/app/src/main/assets/relay/relay-main.js` contains `readHistory()`, which extracts visible message nodes, groups turns, and returns a bounded recent-turn window. Check whether relevant nodes are available, correctly grouped, and included before a snapshot is emitted. The history window is not itself evidence of a bug.
- The same file's `sendHistory()` defers ordinary snapshots during non-idle/non-error phases; `payHistory()` triggers deferred delivery, and `settledHistory()` waits for message-list stabilization using a turn-count/text-length signature. Investigate whether pending work is delivered after completion, whether delayed DOM rendering can produce an incomplete snapshot, and whether an older snapshot can replace newer state. None of these mechanisms has been shown to cause this report.
- `refresh()` can send an immediate snapshot while generation remains active and defer a subsequent history update. The `peer` handler requests settled history when glasses transition to connected. These are relevant to the suspected workaround; they do not establish what occurred in the reported incident.
- Trace the corresponding history and incremental reply events from the page through the companion broker to the plugin's active-thread state. Verify thread identity and message ordering; distinguish a missing send, incomplete DOM extraction, deferred or undelivered history, and a plugin-side reconciliation/rendering problem.

### Proposed reproduction and acceptance

- Exercise multiple successive turns in one conversation, including quick and long responses. Compare the G2 thread with the actual ChatGPT conversation in the companion browser after each turn. Also test a conversation switch, plugin close/reopen, and reconnect as separate scenarios; these are test cases, not reported triggers.
- If the issue occurs, record whether the missing item is the prompt, response, or both; whether the browser shows it; whether the relay is busy or idle; and whether a later message appears. Test refresh alone and plugin close/reopen alone before the combined workaround where practical.
- Collect sanitized timestamps, build versions, turn counts, phase transitions, anonymized correlation identifiers, history request/reason and snapshot delivery order. Do not log conversation text, credentials, or raw audio.
- Extend browser regression fixtures (existing history/navigation coverage in `android/tests/sidebar.test.cjs` and turn lifecycle coverage in `android/tests/turns.test.cjs`) for consecutive turns, delayed message rendering, deferred history, and refresh/reconnect reconciliation as appropriate. Validate the plugin-side result in field testing; browser fixtures alone cannot establish HUD behavior.
- Acceptance: Within the intended history window, repeated follow-on turns appear in the correct thread in order and match browser-visible messages after completion. Refresh/reconnect converges to the current thread without duplicate turns, stale snapshot rollback, unintended resends, or premature interruption of generation. Confirm on-device across repeated attempts before closing the report.

## 7. Dictation failure following possible Bluetooth audio input conflict

- Status: Open; user-reported 2026-12-15, not independently reproduced.
- Priority: High (proposed because dictation is a primary input method).
- Frequency: Unknown; no reliable reproduction sequence or measured rate.
- Observed: Dictation on ChatGPT Relay stopped working. The reporter suspects that two Bluetooth audio input devices had been connected simultaneously at one point. The exact failure stage, error message (if any), device identities, active microphone route, and whether both devices were connected at the time of failure are not established.
- Expected: Dictation works with a supported selected input and recovers gracefully from audio device connection, disconnection, or route changes. If audio capture or transcription fails, return to a retryable state with actionable feedback rather than remaining stuck or submitting an empty prompt.
- Version/environment: Exact installed companion/plugin versions and audio configuration are unconfirmed. No claim that Android 0.6.3 fixes or causes this report.
- Suspected cause: Android audio routing or a stale recording session after a Bluetooth input change is a hypothesis, not a confirmed cause. Simultaneous connection alone does not establish a conflict. No recovery workaround has been verified.

### Investigation and proposed validation

- Determine which input source was selected and whether the failure occurs during capture initialization, PCM delivery, recording finalization, transcription, or transcript submission. Compare the selected input with the actual routed recording device where observable.
- Test G2 microphone, each Bluetooth input individually, and both Bluetooth devices connected. Test switching or disconnecting the active input before, during, and between recordings; repeat after a relay restart. These are proposed test cases, not observed reproduction steps.
- Check handling of audio route changes, input initialization failures, missing/zero PCM, recording cleanup, microphone reacquisition, and bounded transcription timeouts. Avoid changing input routes unexpectedly during a valid recording; prevent duplicate sends.
- Capture sanitized build versions, device types, route transitions, capture byte counts, error codes, and lifecycle timestamps. Avoid recording raw audio, transcript content, credentials, or unique device identifiers.
- Potential relationship to bug 5: both may involve audio capture or transcription lifecycle recovery, but no shared cause has been demonstrated. In particular, the reporter did not state that this incident displayed the `Transcribing` state or followed silence.
- Acceptance: Normal speech transcribes with each supported source; a route change either preserves a valid recording or fails cleanly and permits another attempt. With two devices connected, the selected input remains usable or the user receives a clear recoverable error. Confirm on-device before closing.

## 8. Intermittent “Dictation button not found” after a truncated reply

- **Status** Open. Reported 2026-12-17. Android 0.6.5 is a candidate fix pending device confirmation.
- **Local reproduction** With the original 0.6.4 scripts, a simulated page marked an intermediate answer complete and temporarily hid Stop and Dictate while the response stream remained open. The relay finalized the partial text, then the next hold failed to find Dictate. The same simulation with the trial scripts delivered the full reply once and accepted the next hold. The cause on the original device remains unconfirmed.
- **Priority** High (proposed because the failure blocks voice input).
- **Observed** Dictation fails intermittently. In one reported occurrence, an assistant reply cut off prematurely. When the user tried to dictate again, the glasses displayed `dictation button not found. Check login or page changes.`
- **Unknowns** It is unclear whether the reply also ended early in the companion browser, whether the cutoff precedes other failures, or how the user recovered. The sequence alone does not establish a shared cause.
- **Expected** The user can page through the full reply on the glasses. If generation is still active, the relay indicates that it is busy. Once the composer is ready, the next hold starts dictation in the same conversation.
- **Reference builds** Android companion 0.6.4 and plugin 0.6.7 on `main` at `f9ff7c64c69d`. The installed versions and microphone route at the time of failure are unconfirmed.

### Investigation and validation

- In [0.6.4 dictation startup](https://github.com/mrchimpy/g2-chatgpt-relaytest/blob/f9ff7c64c69dfd73a50846445a0767396bac8122/android/app/src/main/assets/relay/relay-main.js#L150-L204), a detected live reply takes a separate busy path. The reported error occurs when the final lookup for the Dictate button times out before the relay can click it. [The plugin adds the login and page-change suggestion](../plugin/src/main.ts#L788). This message alone does not establish a login failure, a page change or an audio routing problem.
- Compare a normal reply with one that pauses or ends early. At the next hold, check whether the browser has more reply text than the glasses, whether Stop generating or Dictate is visible, and when the relay marked the prior turn complete. Capture only timings, text lengths and control states.
- **Acceptance** Verify on the G2 that completed replies match the browser, an active response survives a follow-up hold, and dictation works once the button returns. A temporarily missing control should allow a clean retry without restarting the plugin, abandoning the thread or sending twice.

## Cross-cutting investigation

Bugs 1 and 4 may share a response-lifecycle defect; this is a hypothesis, not a verified root cause. Bugs 2 and 3 concern rendering and navigation state. Bug 5 concerns the recording-to-transcription lifecycle; its relationship to other busy-state defects is unverified. Bug 6 concerns missing follow-on messages and may intersect with history delivery and the response lifecycle, but no shared cause with bugs 1 or 4 has been verified. Bug 7 may intersect with bug 5 at the audio capture/transcription lifecycle, but the relationship is unverified. For bug 8, compare reply completion (1 and 4) and missing content (6) with the availability of the Dictate button. No Bluetooth conflict was reported for bug 8. Keep all eight reports distinct until evidence supports consolidation.

For intermittent reports, capture sanitized timestamps, state transitions, relevant version identifiers, and whether response completion and history refresh were observed. Avoid logging conversation text or credentials. Record successful as well as failing attempts; exact reproduction steps and frequency remain to be established.
