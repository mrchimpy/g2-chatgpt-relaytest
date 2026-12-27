// All profiles send explicit line breaks. A second wrap by the native
// container can turn a page swipe into an internal scroll.
import { getAdvW, getTextWidth } from '@evenrealities/pretext'

export const HUD_WIDTH = 576
export const BODY_MARGIN = 4
export const INNER_WIDTH = HUD_WIDTH - BODY_MARGIN * 2
export const LINE_WIDTH = INNER_WIDTH - 8 // small allowance for renderer differences
// 9 rows plus newlines fit the stock update limit. FaceClaw renders
// the taller page locally and can accept larger updates. Keep the same
// row budget so every preset shares one wrapped transcript.
const ROW_BYTES = 208
const encoder = new TextEncoder()

function bytes(s: string) {
  if (s.length > 1) return encoder.encode(s).length
  const cp = s.charCodeAt(0)
  return cp < 128 ? 1 : cp < 2048 ? 2 : 3
}

// Pretext applies pair kerning and rounds each advance separately. Adding a
// glyph changes only the previous glyph's advance. Cache common pairs so a
// streaming reply needs one linear scan instead of measuring every prefix.
const ascii = new Uint16Array(128 * 128)
function advance(prev: string, ch: string): number {
  const first = ch.charCodeAt(0)
  const last = prev.charCodeAt(0) || 0
  const simple = first < 128 && last < 128 && ch.length === 1 && prev.length <= 1
  const slot = last * 128 + first
  if (simple && ascii[slot]) return ascii[slot] - 1

  let pixels = getTextWidth(prev + ch) - getTextWidth(prev)
  // Pretext models an unknown printable glyph as a 4 px placeholder.
  // Reserve a full 24 px cell if the device has a glyph the table lacks.
  for (const c of ch) {
    const cp = c.codePointAt(0)!
    if (cp >= 32 && !getAdvW(cp)) pixels += 20
  }
  if (simple) ascii[slot] = pixels + 1
  return pixels
}

const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null
const complex = /[\p{M}\u200d\p{Emoji_Modifier}\p{Regional_Indicator}\u1100-\u11ff]/u
function fallbackClusters(text: string): string[] {
  // Older WebViews still keep combining marks, flags and joined emoji together.
  const out: string[] = []
  for (const c of text) {
    const prev = out[out.length - 1]
    if (prev && (/[\p{M}\u200d\p{Emoji_Modifier}]/u.test(c) || prev.endsWith('\u200d')
      || (/^\p{Regional_Indicator}$/u.test(prev) && /\p{Regional_Indicator}/u.test(c)))) out[out.length - 1] += c
    else out.push(c)
  }
  return out
}

function characters(text: string): string[] {
  if (!complex.test(text)) return Array.from(text)
  const clusters = segmenter ? Array.from(segmenter.segment(text), part => part.segment) : fallbackClusters(text)
  // Keep graphemes together unless a single one (e.g. hundreds of marks)
  // would exceed a whole row. Then split at code points, never surrogates.
  return clusters.flatMap(ch => ch.length > 1 && (bytes(ch) > ROW_BYTES || advance('', ch) > LINE_WIDTH)
    ? Array.from(ch) : ch)
}

const eastAsian = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦　-〿]/u
const noStart = /^[，。、；：！？）》」』”’,.;:!?)\]}]/u
const noEnd = /^[（《「『“‘(\[{]/u

function wrapParagraph(text: string, lines: string[]) {
  const chars = characters(text)
  let start = 0
  while (start < chars.length) {
    let pixels = 0
    let size = 0
    let split = start
    let end = start
    while (end < chars.length) {
      const ch = chars[end]
      const prev = end === start ? '' : chars[end - 1]
      if (prev && !noStart.test(ch) && !noEnd.test(prev) &&
          (ch === ' ' || prev === '-' || prev === '/' || eastAsian.test(prev) || eastAsian.test(ch))) split = end
      pixels += advance(prev, ch)
      size += bytes(ch)
      if (pixels > LINE_WIDTH || size > ROW_BYTES) break
      end++
    }
    if (end < chars.length) {
      if (split > start) end = split
      else if (end > start + 1 && (noStart.test(chars[end]) || noEnd.test(chars[end - 1]))) end--
    }
    const line = chars.slice(start, end).join('').trimEnd()
    if (line) lines.push(line)
    start = end
    while (chars[start] === ' ') start++
  }
}

export function wrap(text: string): string[] {
  const lines: string[] = []
  for (const paragraph of text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n')) {
    if (paragraph.trim()) wrapParagraph(paragraph, lines)
    else if (lines.length && lines[lines.length - 1] !== '') lines.push('')
  }
  return lines
}

// A new question starts its own page. Count backwards from that boundary
// for older text and forwards for the reply. Keep the boundary fixed while
// swiping so both directions use exactly the same half-open ranges.
export function pageRanges(lines: readonly string[], rows: 8 | 9 | 15, anchor: number) {
  const pages: { start: number; end: number }[] = []
  // A cancelled live turn can disappear before the next render.
  const origin = anchor >= 0 && anchor < lines.length ? anchor : 0
  function add(start: number, end: number) {
    while (end > start && !lines[end - 1]) end--
    if (end > start) pages.push({ start, end })
  }
  // The blank separator before the question needn't occupy a row on
  // the preceding page. Avoid pushing an entire full page off by one.
  let before = origin
  while (before > 0 && !lines[before - 1]) before--
  for (let end = before; end > 0; end -= rows) add(Math.max(0, end - rows), end)
  pages.reverse()
  for (let start = origin; start < lines.length; start += rows) add(start, Math.min(start + rows, lines.length))
  if (!pages.length) pages.push({ start: 0, end: 0 })
  return pages
}
