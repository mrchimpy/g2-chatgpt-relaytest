# G2 Relay display density enhancement

Status: proposed / not implemented (2026-12-16).

## Intent
Explore increasing the usable conversation canvas and reducing text size by roughly one point if supported. Preserve legibility and existing relay behavior.

## Baseline (source review)
`plugin/src/main.ts` lines 49–99: native 576×288 HUD; 28 px status, 228 px body (8 lines, 27.4 px measured line pitch, 4 px padding), 32 px hint footer. LINE_UNITS defaults to 48; CJK/full-width characters count as two, other characters as one. Existing calibration estimates ~50 digits or 24 CJK glyphs per line. The firmware-native font is not exposed as a size setting by the existing container implementation; confirm current SDK capabilities before assuming resizing is possible.

## Proposed sequence
1. Compact native mode: retain status and reclaim the persistent footer for a 260 px body; target 9 visible lines, 0–2 px padding. Move notices into contextual status or an explicitly temporary layout; preserve error/recording/connection indications. Keep the current mode as fallback.
2. Pixel-accurate wrapping: investigate firmware-aligned glyph metrics (verify SDK/reference availability and matching version); compare actual width against the available inner width. Avoid native auto-wrap/scroll, lost text or broken Unicode; preserve one-line paging overlap and bottom-follow behavior.
3. Optional immersive reading: 288 px body, target 10 lines; restore status/hints during active operations. Ensure predictable reflow and scroll position when switching profiles.
4. Optional smaller-font experiment: only if native controls are unavailable, investigate phone-side raster text and tiled image containers. Confirm SDK image limits, compare BLE throughput and latency, and reject if readability or live-streaming responsiveness suffers. Do not replace native rendering by default.

| Profile | Body height | Target lines | Illustrative wrap units | Budget vs baseline |
|---|---:|---:|---:|---:|
| Standard | 228 px | 8 | 48 | 384 |
| Compact | 260 px | 9 | 50 | 450 (+17.2%) |
| Immersive | 288 px | 10 | 50 | 500 (+30.2%) |

These are proposed unit budgets, not guaranteed character counts or measured gains. Physical resolution stays 576×288. A smaller native font is not established.

## Validation gates
- [ ] Simulator and physical G2: calibration card, mixed English/CJK, wide and narrow glyphs, punctuation, long words and last-line visibility.
- [ ] Verify paging overlap, no double wrapping or hidden lines, bottom-follow and historical scroll stability; test profile switching.
- [ ] Verify status, recording source/timer, error/notice visibility, menus, hold/release, and cancellation.
- [ ] Compare streaming cadence, BLE update size/latency, clipping and perceived legibility with baseline. Respect existing approximately 2 KB native text update limit and lower create/rebuild limits documented in the repository.
- [ ] If raster path is explored, validate tile boundaries, update bandwidth, flicker and readability on-device before adopting.
- [ ] Keep Android companion, audio routing, conversation synchronization and transport out of scope unless evidence warrants a separate change.

Source: [current layout and pagination](../plugin/src/main.ts), [original UI experiments](界面改造方案.md). No implementation or hardware acceptance claimed.
