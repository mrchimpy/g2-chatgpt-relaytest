import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')

test('Exit is the first relay menu entry', () => {
  assert.match(source, /const EXIT_MENU_ITEM = \{ name: 'Exit', run: \(\) => void closeHudImmediately\(\) \}/)
  assert.match(source, /const MENU: ListPage = \{\s*title: 'Menu',\s*items: \[\s*EXIT_MENU_ITEM,/)
})

test('Exit returns before the conversation rebuild', () => {
  const close = source.slice(source.indexOf('async function closeList('), source.indexOf('const CHATS_PER_PAGE'))
  assert.match(close, /if \(selected === EXIT_MENU_ITEM\) \{\s*selected\.run\(\)\s*return\s*\}[\s\S]*bridge\.rebuildPageContainer/)
})

test('Exit requests immediate shutdown and does not request confirmation', () => {
  assert.match(source, /await bridge\.shutDownPageContainer\(0\)/)
  assert.doesNotMatch(source, /shutDownPageContainer\(1\)/)
})

test('The first list item is the fallback when SDK omits selected index', () => {
  assert.match(source, /closeList\(event\.listEvent\.currentSelectItemIndex \?\? 0\)/)
})

test('The relay leaves long presses and releases to the host', () => {
  assert.doesNotMatch(source, /TapHoldExit|tapHoldExit|OsEventTypeList\.LONG_PRESS(_RELEASE)?_EVENT/)
})
