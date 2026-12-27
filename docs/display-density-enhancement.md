# G2 Relay display density enhancement

## Plugin 0.6.14 · FaceClaw swipe feedback

In FaceClaw 0.9.1 the EvenHub text renderer reports a swipe on a fitting page without moving that page. My Relay supplies the missing bounce on FaceClaw. The Even app continues to use its own animation.

The plugin changes the reading position once per swipe and moves only the body. At the first and last pages, an outward swipe moves the text and returns to the same page. The 160 ms motion uses the current text on each frame, so an incoming reply can grow during a swipe. The text travels up to 6 px toward the status line or 10 px toward the spare space below. The 8-, 9- and 15-line presets keep the same resting positions and horizontal margins. The two shorter presets use the original page API to avoid requesting a tall window.

### Renderer check

A Chromium test loaded both versions against the FaceClaw 0.9.1 session and compositor with simulated ring and temple input. Across 152 swipes, 0.6.13 gave no movement at either boundary. Version 0.6.14 moved in both directions and settled at the original position on all three presets. The check covered 130, 180 and 250 ms swipe intervals, including quick reversals. It inspected text draw positions and checked for scrollbar pixels.

### Hardware acceptance

On December 27, 2026, the wearer confirmed that the swipe bounce in [My Relay 0.6.14](https://github.com/mrchimpy/g2-chatgpt-relaytest/commit/973e4da10ac334a38f604e7895d5bf40e5a8eec8) worked on the G2 across all three presets — Standard (8 lines), Compact A (9 lines) and Compact A Extended (15 lines).

### Regression check

1. Read a reply with at least 31 numbered lines. Try the ring and a temple touchpad. At the first page, swipe toward the beginning. Look for movement and a return to the same first line.
2. Page forward, swipe beyond the last line, and reverse direction quickly. Each page should settle without a blank frame, an extra scroll step, a repeated row or a bar on the right.
3. Repeat in Compact A, Compact A Extended and Standard. Switch apps during a bounce and return. The text should be back at its normal height on the same page.

## Plugin 0.6.7 · Compact A accepted

On December 17, 2026, the tester reported that all G2 and R1 acceptance checks passed. This concludes the display work at Compact A. Keep the nine-row layout as the default and Standard as the eight-row option with a footer. The ten-row and smaller-font experiments remain deferred.

The 0.6.6 input container suppressed the native bounce that helped the wearer confirm swipe direction. The other usability issue was repeated text. Each full page repeated a line, and a short last page pulled even more previously read text into view.

### Directional feedback

The body receives swipes directly again. Both profiles use a 568 px text box positioned at x = 4 with zero internal padding. This keeps the 4 px horizontal margins, the 560 px wrapping target and the native font. Moving the text 4 px closer to the header and using a 28 px Standard footer gives the native bounce room to move. The simulator showed up to 16 px of movement on an upward swipe. Menus still use native list selection.

| Layout | Body height | Text rows | Vertical space for motion | Footer |
|---|---:|---:|---:|---:|
| Compact A | 260 px | 9 | 17 px | None |
| Standard | 232 px | 8 | 16 px | 28 px |

### Page boundaries

Page numbers, displayed text and both swipe directions share the same sequence of rows. The example below starts at row 1 of a 20-row screen transcript, including any visible question.

| Layout | Page 1 | Page 2 | Page 3 |
|---|---|---|---|
| Compact A | 1–9 | 10–18 | 19–20 |
| Standard | 1–8 | 9–16 | 17–20 |

The final page leaves unused space blank. A new question or **Jump to latest turn** starts a page at that question. Earlier pages count backwards from there, so the earliest one can be short. **Go to beginning** starts full pages from line 1. These commands can change the number of pages. Switching layouts preserves the first visible line while reading and keeps the end visible on a scrolled final page. A shrinking reply returns the reader to the last available page.

### Checks completed

- All 111 automated tests passed, including paging in both directions, changes during streaming, layout switches, menu capture and both microphone routes through the mock bridge.
- Even Hub Simulator 0.9.5 ran the production bundle and SDK 0.0.16 against a local relay. The body received 128 test swipes. The tests included both directions, first and last pages and rapid swipes at 130, 180 and 250 ms intervals. The native bounce appeared in both directions. No right-edge scrollbar appeared in 1,671 sampled frames.
- Both layouts returned to identical pages after swiping back. For 16 sample replies, the rendered first-page text matched 0.6.6 pixel for pixel after accounting for the 4 px vertical shift. The first eight rows matched between profiles. The Display menu and hold, release and cancellation worked with synthetic audio.

### Hardware acceptance

The wearer confirmed directional feedback without the distracting right-edge flash, full-page reading without repeated lines, and navigation back to a follow-up question. The measurements above come from the simulator.

## Plugin 0.6.6 trial history

The 0.6.5 device trial exposed two problems. Switching layouts changed which words ended a line in the same answer. Swiping up briefly showed a green bar on the right. We reproduced both effects in Even Hub Simulator 0.9.5 with synthetic replies. The 0.6.6 trial removed the directional bounce along with the bar, which led to the 0.6.7 revision.

### Wrapping

The old 48-unit estimate treated narrow and wide Latin letters alike. Standard allowed 568 px inside its padding and Compact A allowed 572 px. A row of 30 capital W characters followed by a space and the word “computer” measured 569 px. The old plugin sent it as one row, leaving only Standard to wrap it a second time. A row of 48 zeros measured 576 px and overflowed both layouts.

Both profiles now have 4 px of padding, a 568 px inner width and a shared 560 px target. [Even Realities’ font metrics](https://www.npmjs.com/package/@evenrealities/pretext) provide glyph advances and pair kerning. The 8 px allowance accommodates small differences in rendering. The plugin prefers word breaks, splits very long tokens and keeps ordinary grapheme clusters together. The 208-byte ceiling per row keeps even nine rows with line breaks under 2 KB. Completed turns reuse their measured rows while a reply streams.

| Profile | Conversation rows | Body height | Normal swipe | Footer |
|---|---:|---:|---:|---|
| Standard | 8 | 228 px | 7 rows | Visible |
| Compact A | 9 | 260 px | 8 rows | Hidden |

The same paragraph breaks at the same words. A page may start on a different row because the swipe steps differ or because a short final page stays aligned to the end. Long words can still leave a gap on the right. Missing glyphs may look different on hardware.

### Upward swipes

Even a page that fitted completely showed the native scroll animation when the body received the swipe. Moving capture to the status line made the bar shorter. A very short input container consumed some swipes. The accepted design puts an empty full-height text container behind the visible text. It receives gestures without updating or moving the reply itself. The list still handles its own selection. If the SDK rejects both layouts at launch, the plugin retries Standard with the original body capture. That compatibility path may still show the native animation.

### Verification

- The Linux simulator ran the production bundle with SDK 0.0.16 and a local test relay. Across 16 sample replies, both profiles displayed identical pixels for the first eight rows. The samples included wide and narrow text, digits, a long link, English, Korean, Chinese, emoji, blank lines and a deliberately overwide ninth row.
- All 64 down and up gestures reached the plugin. Every first page returned after one down and one up. A scan of 1,016 frames during swipes found no vertical scrollbar in the rightmost 11 pixels of the body. Five of five up gestures showed a bar in the earlier body-capture control.
- The Display menu switched from Compact A to Standard and back on the same reply. With synthetic microphone input, holding and releasing sent one start and one stop. Double-tapping on the second hold sent one cancel. Bluetooth controls were exercised in automated bridge tests.
- The 101 plugin tests include the 569 px boundary, a ninth-row continuation, switching layouts, a changing transcript and streamed reply, rejected input containers, fallback, Unicode and payload size.

### G2 check

1. Open the original problem reply and choose **Go to beginning**. Compare the first eight rows via **Display**. Check the ninth row for clipped descenders.
2. Swipe down and up once, then swipe up again at the top. Watch the right edge. Verify the reply stays still between page changes, with no swallowed swipes.
3. Try the R1 and temple controls. Hold and release one prompt, cancel another with a double-tap, then verify the selected layout after a relaunch. Check responsiveness as a longer answer streams.

## Plugin 0.6.5 trial history

Both profiles use the same native font, 28 px status line and 48-unit wrapping budget. Double-tap while idle, then choose **Display**. A dot marks the active choice. Standard restores the original footer. Compact A moves temporary notices to the status line and retains navigation hints on lists. The preference is local to the plugin.

| Profile | Body | Padding | Rows | Theoretical units | Swipe step |
|---|---:|---:|---:|---:|---:|
| Standard | 228 px | 4 px | 8 | 384 | 7 rows |
| Compact A (default) | 260 px | 2 px | 9 | 432 | 8 rows |

The row budget increases by 12.5%. Actual character counts depend on the text. A short final page is filled from the end, so it can overlap by more than a line. A layout switch keeps the first visible row where possible and keeps a reader at the end of a scrolled answer.

### Checks completed

- Even Hub simulator 0.9.5 running the production bundle with a local test relay, SDK 0.0.16. The same 17 numbered rows appeared as 1–9 and 9–17 in Compact A and 1–8, 8–15 and 10–17 in Standard. Swiping back up restored the first Compact screen. Selecting Standard and then Compact A at the end retained row 17.
- The ninth row showed the bottom of g, y, p, q and j. A separate test fit rows of 48 digits, 24 Korean characters and 24 Chinese characters. A temporary notice replaced the header and cleared without moving the text.
- A stress row of 48 capital W characters wrapped in the native renderer in both modes. The simulator consumed an extra swipe inside the text container. Keep the existing wrapping heuristic for this trial. Revisit pixel widths if the same problem occurs often in real answers.
- The Linux simulator lost its SDK storage on a process restart. The plugin also saves the single display choice in WebView local storage. Selecting Standard, restarting the simulator, selecting Compact A and restarting again restored the correct layout both times. No chat or audio data is copied to that additional store.
- Automated bridge tests cover both layouts, selection persistence, layout fallback, a delayed BLE write, active streaming, G2 and Bluetooth gestures and recording status. The companion, microphone routing and chat protocol are unchanged.

### Checks on the glasses

Use the same answer for both profiles. Check the bottom row, comfortable reading, swipe count, streaming responsiveness, menu selection after a relaunch, and hold/release and cancel with each available input. If the extra row is comfortable and navigation is reliable, stop here. Keep Standard available for comparison.

## Intent
Explore increasing the usable conversation canvas and reducing text size by roughly one point if supported. Preserve legibility and existing relay behavior.

## Baseline (source review)
Standard follows the original 576×288 HUD with a 28 px status line, a 228 px body (8 lines, 27.4 px measured line pitch, 4 px padding) and a 32 px hint footer. LINE_UNITS defaults to 48. CJK and full-width characters count as two, other characters as one. Existing calibration estimates about 50 digits or 24 CJK glyphs per line. The current text container implementation has no font-size setting.

## Original proposals and deferred experiments

These are the original design notes. The accepted 0.6.7 layout and paging rules appear at the top of this document.

1. Compact native mode: retain status and reclaim the persistent footer for a 260 px body; target 9 visible lines, 0–2 px padding. Move notices into contextual status or an explicitly temporary layout; preserve error/recording/connection indications. Keep the current mode as fallback.
2. Pixel-accurate wrapping: investigate firmware-aligned glyph metrics (verify SDK/reference availability and matching version); compare actual width against the available inner width. Avoid native auto-wrap/scroll, lost text or broken Unicode; preserve one-line paging overlap and bottom-follow behavior.
3. Optional immersive reading: 288 px body, target 10 lines; restore status/hints during active operations. Ensure predictable reflow and scroll position when switching profiles.
4. Optional smaller-font experiment: only if native controls are unavailable, investigate phone-side raster text and tiled image containers. Confirm SDK image limits, compare BLE throughput and latency, and reject if readability or live-streaming responsiveness suffers. Do not replace native rendering by default.

| Profile | Body height | Target lines | Illustrative wrap units | Budget vs baseline |
|---|---:|---:|---:|---:|
| Standard | 228 px | 8 | 48 | 384 |
| Compact with wider wrapping (deferred) | 260 px | 9 | 50 | 450 (+17.2%) |
| Immersive | 288 px | 10 | 50 | 500 (+30.2%) |

These are proposed unit budgets, not guaranteed character counts or measured gains. Physical resolution stays 576×288. A smaller native font is not established.

## Original validation plan

- [ ] Simulator and physical G2: calibration card, mixed English/CJK, wide and narrow glyphs, punctuation, long words and last-line visibility.
- [ ] Verify paging overlap, no double wrapping or hidden lines, bottom-follow and historical scroll stability; test profile switching.
- [ ] Verify status, recording source/timer, error/notice visibility, menus, hold/release, and cancellation.
- [ ] Compare streaming cadence, BLE update size/latency, clipping and perceived legibility with baseline. Respect existing approximately 2 KB native text update limit and lower create/rebuild limits documented in the repository.
- [ ] If raster path is explored, validate tile boundaries, update bandwidth, flicker and readability on-device before adopting.
- [ ] Keep Android companion, audio routing, conversation synchronization and transport out of scope unless evidence warrants a separate change.

See [current layout and pagination](../plugin/src/main.ts) and the [original UI experiments](界面改造方案.md).
