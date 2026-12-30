# G2 ChatGPT Relay feature backlog

## Voice selection of reasoning effort

**Deferred proposal · 2026-12-30** · No implementation or device validation yet.

Choose the reasoning level for a single request from the glasses without reaching for the phone. For example, “High effort. Review the architecture” would send only “Review the architecture” after confirming High in the ChatGPT picker. Ordinary dictation should keep working as it does today.

### Where to start when resumed

First check whether the signed-in Android WebView exposes the active model, reasoning level and available choices. Use a read-only diagnostic with no message submission. The [existing send path](https://github.com/mrchimpy/g2-chatgpt-relaytest/blob/6ec583eaea516f90a26294a67568552c93c72c6b/android/app/src/main/assets/relay/relay-main.js#L267-L309) checks the transcript before pressing Send. Whether the picker can be changed while preserving the draft and conversation remains unknown.

### Proposed checks

- [ ] Recognize an explicit spoken prefix only at the start. Preserve ordinary mentions of reasoning levels in the prompt.
- [ ] Verify the requested level and unchanged model before sending. Show the confirmed level on the G2. If unavailable or ambiguous, stop and explain without sending.
- [ ] Confirm that the cleaned request goes out once in the intended conversation and that a follow-up without an override uses the previous default.
- [ ] Keep the existing cancellation and changed-draft safeguards intact.

Consider configurable defaults, session overrides and model selection separately after the single-request flow is proven.
