import test from 'node:test'
import assert from 'node:assert/strict'
import { getTextWidth, measureTextWrap } from '@evenrealities/pretext'
import { BODY_MARGIN, INNER_WIDTH, LINE_WIDTH, pageRanges, wrap } from '../src/text-layout.ts'

for (const rows of [8, 9, 15]) {
  test(`${rows}-row pages cover each line once at every question boundary`, () => {
    for (let length = 1; length <= 90; length++) {
      const lines = Array.from({ length }, (_, i) => String(i + 1))
      for (let anchor = 0; anchor < length; anchor++) {
        const pages = pageRanges(lines, rows, anchor)
        assert.equal(pages.length, Math.ceil(anchor / rows) + Math.ceil((length - anchor) / rows))
        assert.ok(pages.some(p => p.start === anchor))
        assert.deepEqual(pages.flatMap(({ start, end }) => lines.slice(start, end)), lines)
        for (const { start, end } of pages) {
          assert.ok(end > start && end - start <= rows)
          if (start >= anchor && end < length) assert.equal(end - start, rows)
        }
      }
    }
  })

  test(`${rows}-row pages avoid empty screens for separators, trailing newlines and cancelled turns`, () => {
    const full = Array(rows).fill('text')
    const first = { start: 0, end: rows }
    assert.deepEqual(pageRanges([], rows, 0), [{ start: 0, end: 0 }])
    assert.deepEqual(pageRanges([...full, ''], rows, 0), [first])
    assert.deepEqual(pageRanges(full, rows, rows + 1), [first])
    assert.deepEqual(pageRanges([...full, '', '› Question'], rows, rows + 1),
      [first, { start: rows + 1, end: rows + 2 }])
  })
}

function checkWidths(text) {
  const rows = wrap(text)
  for (const row of rows) {
    if (!row) continue
    assert.ok(getTextWidth(row) <= LINE_WIDTH, JSON.stringify(row))
    assert.equal(measureTextWrap(row, INNER_WIDTH).lineCount, 1, JSON.stringify(row))
    assert.ok(Buffer.byteLength(row) <= 208)
  }
  assert.equal(rows.join('').replace(/\s/g, ''), text.replace(/\s/g, ''))
  return rows
}

test('all profiles avoid the 569 px line that fitted only the old Compact A', () => {
  const wide = 'W'.repeat(30)
  const input = wide + ' computer'
  assert.equal(BODY_MARGIN, 4)
  assert.equal(INNER_WIDTH, 568)
  assert.equal(LINE_WIDTH, 560)
  assert.equal(getTextWidth(input), 569)
  assert.equal(measureTextWrap(input, 572).lineCount, 1)
  assert.equal(measureTextWrap(input, 568).lineCount, 2)
  assert.deepEqual(checkWidths(input), [wide, 'computer'])
})

test('narrow letters and ordinary prose can use more than 48 characters', () => {
  const sentence = 'The glasses can display this sentence comfortably on two lines.'
  assert.equal(getTextWidth(sentence), 552)
  assert.deepEqual(checkWidths(sentence), [sentence])
  assert.equal(getTextWidth('i'.repeat(112)), 559)
  assert.deepEqual(checkWidths('i'.repeat(113)), ['i'.repeat(112), 'i'])
})

test('wide runs, digits and overlong paths break without dropping a character', () => {
  assert.deepEqual(checkWidths('0'.repeat(48)), ['0'.repeat(46), '00'])
  assert.deepEqual(checkWidths('W'.repeat(48)), ['W'.repeat(35), 'W'.repeat(13)])
  const path = 'https://example.org/very-long-path/notes/' + 'f'.repeat(200) + '?q=page-1'
  assert.equal(checkWidths(path).join(''), path)
})

test('word boundaries, newlines, paragraph spacing and tabs are preserved', () => {
  const prefix = 'word '.repeat(11)
  const long = 'extraordinary'
  assert.deepEqual(checkWidths(prefix + long), [prefix.trimEnd(), long])
  assert.deepEqual(wrap('A\r\nB\r\n\r\n\r\nC\tD'), ['A', 'B', '', 'C    D'])
  assert.deepEqual(wrap(' \n\n '), [])
})

test('CJK punctuation travels with its text and Korean rows fit 31 glyphs', () => {
  assert.deepEqual(checkWidths('中'.repeat(28) + '。'), ['中'.repeat(27), '中。'])
  assert.deepEqual(checkWidths('한'.repeat(32)), ['한'.repeat(31), '한'])
  checkWidths('日本語 한글 테스트 水金地火木土天海, English. '.repeat(25))
})

test('combining marks, joined emoji, flags and skin tones stay together', () => {
  for (const cluster of ['e\u0301', '👩‍💻', '🇺🇸', '👍🏻', '☕️']) {
    const rows = checkWidths(cluster.repeat(110))
    assert.ok(rows.length > 1)
    for (const row of rows) assert.equal(row.split(cluster).join(''), '')
  }
})

test('an oversized combining sequence makes progress without losing code points', () => {
  const source = 'e' + '\u0301'.repeat(500) + '🌙'
  const rows = checkWidths(source)
  assert.ok(rows.length > 1)
  assert.equal(rows.join(''), source)
})

test('a full page of narrow multibyte glyphs stays below the update limit', () => {
  const rows = checkWidths('’'.repeat(1100))
  assert.ok(rows.length >= 9)
  assert.ok(Buffer.byteLength(rows.slice(0, 9).join('\n')) < 2000)
})

test('mixed-width stress cases agree with the font renderer on every emitted row', () => {
  const parts = ['A', 'V', 'fi', 'i', 'W', 'mmm', '9', ' ', ' ', ' — ', '…', '/', '-', 'á', 'λ', 'Щ', '（', '）', '한', '月', '。', '🇫🇷', 'ü']
  let seed = 66
  for (let i = 0; i < 100; i++) {
    let text = ''
    for (let j = 0; j < 200; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      text += parts[seed % parts.length]
    }
    checkWidths(text)
  }
})
