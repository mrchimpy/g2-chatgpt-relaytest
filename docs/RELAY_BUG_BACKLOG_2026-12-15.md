# G2 ChatGPT Relay — Bug backlog

Reported: 2026-12-15

All six reports remain open. The Android 0.6.3 trial targets **1, 4 and 5** with plugin 0.6.2. Local browser fixtures reproduced failure modes described below. The exact triggers on the glasses still need field confirmation. Scrolling and reading position (2 and 3) are unchanged. Bug 6 is a newly reported thread synchronization issue; applicability of the trial to it is unverified.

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

- Priority: Medium
- Frequency: Intermittent; does not occur consistently. Trigger and reproduction rate unknown.
- Observed: When ChatGPT finishes generating, the response display sometimes jumps to the first page even if the user has already scrolled several pages down.
- Expected: Preserve the user's reading position across streaming updates and final rendering, including when pagination changes.
- Investigation: Check completion-triggered rerendering and page-index or reading-anchor resets.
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

## Cross-cutting investigation

Bugs 1 and 4 may share a response-lifecycle defect; this is a hypothesis, not a verified root cause. Bugs 2 and 3 concern rendering and navigation state. Bug 5 concerns the recording-to-transcription lifecycle; its relationship to other busy-state defects is unverified. Bug 6 concerns missing follow-on messages and may intersect with history delivery and the response lifecycle, but no shared cause with bugs 1 or 4 has been verified. Keep all six reports distinct until evidence supports consolidation.

For intermittent reports, capture sanitized timestamps, state transitions, relevant version identifiers, and whether response completion and history refresh were observed. Avoid logging conversation text or credentials. Record successful as well as failing attempts; exact reproduction steps and frequency remain to be established.
