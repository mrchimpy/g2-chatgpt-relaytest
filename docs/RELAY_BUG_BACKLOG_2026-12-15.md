# G2 ChatGPT Relay — Bug backlog

Reported: 2026-12-15

All five reports remain open. The Android 0.6.3 trial targets **1, 4 and 5** with plugin 0.6.2. Local browser fixtures reproduced failure modes described below. The exact triggers on the glasses still need field confirmation. Scrolling and reading position (2 and 3) are unchanged.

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

## Cross-cutting investigation

Bugs 1 and 4 may share a response-lifecycle defect; this is a hypothesis, not a verified root cause. Bugs 2 and 3 concern rendering and navigation state. Bug 5 concerns the recording-to-transcription lifecycle; its relationship to other busy-state defects is unverified. Keep all five reports distinct until evidence supports consolidation.

For intermittent reports, capture sanitized timestamps, state transitions, relevant version identifiers, and whether response completion and history refresh were observed. Avoid logging conversation text or credentials. Record successful as well as failing attempts; exact reproduction steps and frequency remain to be established.
