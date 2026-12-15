import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { createContext, Script } from 'node:vm'

// Run the actual plugin against an in-memory Even bridge and WebSocket. Only
// the SDK import is substituted; startup, message handling, and gestures are
// the production implementation. Node 24 supplies the TypeScript transform.
const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
const sdkImport = /import\s*\{([\s\S]*?)\}\s*from\s*['"]@evenrealities\/even_hub_sdk['"]\s*;?/
if (!sdkImport.test(source)) throw new Error('Test harness could not locate the Even SDK import')
const executable = stripTypeScriptTypes(source.replace(sdkImport, 'const {$1} = sdk\n'), { mode: 'transform' })

const GESTURE = {
  tap: 0,
  up: 1,
  down: 2,
  double: 3,
  foregroundEnter: 4,
  foregroundExit: 5,
  hold: 9,
  release: 10,
}
const HISTORY = { t: 'history', why: 'asked', chat: 'live-chat', title: 'Live chat', turns: [] }
const FRESH_HISTORY = { t: 'history', why: 'new-chat', chat: null, title: 'ChatGPT', turns: [] }

async function fixture(t, { cache = null, startupResult = 0, microphoneResult = true, storage = new Map() } = {}) {
  let now = 1000
  let nextTimer = 1
  let eventHandler
  let currentPage
  let deferNextStop = false
  let releaseStop = null
  let releaseStart = null
  let deferNextStart = false
  const timers = new Map()
  const events = []
  const microphones = []
  const messages = []
  const frames = []
  const sockets = []
  const shutdowns = []
  const display = new Map()

  const flush = async () => {
    // Bridge methods resolve asynchronously; drain their short continuation
    // chains without sleeping or advancing the recording's elapsed time.
    for (let i = 0; i < 30; i++) await Promise.resolve()
  }
  const schedule = (fn, delay = 0, repeat = false, args = []) => {
    const id = nextTimer++
    timers.set(id, { fn, due: now + Math.max(0, delay), period: repeat ? Math.max(1, delay) : 0, args })
    return id
  }
  const advance = async ms => {
    const end = now + ms
    await flush()
    for (let executed = 0; ; executed++) {
      assert.ok(executed < 20000, 'plugin timers must make progress')
      const next = [...timers.entries()].filter(([, timer]) => timer.due <= end)
        .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0]
      if (!next) break
      const [id, timer] = next
      now = timer.due
      if (timer.period) timer.due += timer.period
      else timers.delete(id)
      timer.fn(...timer.args)
      await flush()
    }
    now = end
    await flush()
  }
  t.after(() => timers.clear())

  class Container {
    constructor(properties) { Object.assign(this, properties) }
  }
  const bridge = {
    async createStartUpPageContainer(page) {
      currentPage = page
      events.push('startup-page')
      return startupResult
    },
    async rebuildPageContainer(page) {
      currentPage = page
      events.push('rebuild-page')
      return true
    },
    async textContainerUpgrade(update) {
      display.set(update.containerName, update.content)
      return true
    },
    onEvenHubEvent(callback) {
      eventHandler = callback
      return () => { eventHandler = null }
    },
    async getLocalStorage(key) {
      if (key === 'chatrelay.history') return cache === null ? null : JSON.stringify(cache)
      return storage.get(key) ?? null
    },
    async setLocalStorage(key, value) { storage.set(key, value); return true },
    async audioControl(enabled, source) {
      events.push(enabled ? 'microphone-on' : 'microphone-off')
      microphones.push({ enabled, source })
      if (enabled && deferNextStart) {
        deferNextStart = false
        return new Promise(resolve => { releaseStart = resolve })
      }
      if (!enabled && deferNextStop) {
        deferNextStop = false
        return new Promise(resolve => { releaseStop = resolve })
      }
      return enabled ? microphoneResult : true
    },
    async shutDownPageContainer(mode) {
      events.push('shutdown')
      shutdowns.push(mode)
      return true
    },
  }
  class Socket {
    static OPEN = 1
    static CONNECTING = 0
    static CLOSED = 3
    readyState = Socket.CONNECTING
    constructor(url) {
      this.url = url
      sockets.push(this)
    }
    send(data) {
      assert.equal(this.readyState, Socket.OPEN, 'commands require an open connection')
      if (typeof data === 'string') messages.push(JSON.parse(data))
      else frames.push(Array.from(data))
    }
    open() {
      this.readyState = Socket.OPEN
      this.onopen?.({})
    }
    receive(message) { this.onmessage?.({ data: JSON.stringify(message) }) }
    close() {
      this.readyState = Socket.CLOSED
      this.onclose?.({ code: 1006 })
    }
  }
  const sdk = {
    waitForEvenAppBridge: async () => bridge,
    TextContainerProperty: Container,
    ListContainerProperty: Container,
    ListItemContainerProperty: Container,
    CreateStartUpPageContainer: Container,
    RebuildPageContainer: Container,
    TextContainerUpgrade: Container,
    AudioInputSource: { Glasses: 0, Phone: 1 },
    OsEventTypeList: {
      CLICK_EVENT: GESTURE.tap,
      DOUBLE_CLICK_EVENT: GESTURE.double,
      LONG_PRESS_EVENT: GESTURE.hold,
      LONG_PRESS_RELEASE_EVENT: GESTURE.release,
      SCROLL_TOP_EVENT: GESTURE.up,
      SCROLL_BOTTOM_EVENT: GESTURE.down,
      FOREGROUND_ENTER_EVENT: GESTURE.foregroundEnter,
      FOREGROUND_EXIT_EVENT: GESTURE.foregroundExit,
    },
  }
  const context = createContext({
    sdk,
    crypto: globalThis.crypto,
    TextEncoder,
    URL,
    location: { href: 'http://plugin.test/' },
    performance: { now: () => now },
    WebSocket: Socket,
    console: { debug() {}, log() {}, warn() {}, error() {} },
    setTimeout: (fn, delay, ...args) => schedule(fn, delay, false, args),
    setInterval: (fn, delay, ...args) => schedule(fn, delay, true, args),
    clearTimeout: id => timers.delete(id),
    clearInterval: id => timers.delete(id),
  })
  await new Script(`(async () => {\n${executable}\n})()`, { filename: 'plugin-main.js' }).runInContext(context)
  await flush()

  const currentSocket = () => sockets.at(-1)
  const open = async () => { currentSocket().open(); await flush() }
  const receive = async message => { currentSocket().receive(message); await flush() }
  const gesture = async type => { eventHandler({ sysEvent: { eventType: type } }); await flush() }
  const select = async index => { eventHandler({ listEvent: { currentSelectItemIndex: index } }); await flush() }
  const ready = async ({ listening = true, history = HISTORY } = {}) => {
    await open()
    await receive({ t: 'peer', page: true, glasses: true })
    const previousNewChats = messages.filter(message => message.t === 'new-chat').length
    await receive(history)
    if (messages.filter(message => message.t === 'new-chat').length > previousNewChats) await receive(FRESH_HISTORY)
    if (listening) await receive({ t: 'status', s: 'listening' })
  }
  return {
    events, microphones, frames, shutdowns, sockets, display,
    sent: type => messages.filter(message => message.t === type),
    open, receive, gesture, select, ready, advance,
    deferMicrophoneStart() { deferNextStart = true },
    async releaseMicrophoneStart() { releaseStart(true); await flush() },
    async disconnect() { currentSocket().close(); await flush() },
    deferMicrophoneStop() { deferNextStop = true },
    async releaseMicrophoneStop() {
      assert.ok(releaseStop, 'the microphone stop must be waiting')
      releaseStop(true)
      releaseStop = null
      await flush()
    },
    async audio(bytes = [1, 0, 2, 0]) {
      eventHandler({ audioEvent: { audioPcm: new Uint8Array(bytes) } })
      await flush()
    },
    menuOpen: () => !!currentPage?.listObject?.length,
  }
}

test('launch waits for the live conversation instead of recording against cached history', async t => {
  const f = await fixture(t, { cache: { chat: 'stale-chat', title: 'Cached chat', turns: [{ user: 'Cached question', reply: 'Cached answer', done: true }] } })
  assert.deepEqual(f.events, ['startup-page'])
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.advance(500)
  assert.equal(f.sent('start').length, 0)
  assert.equal(f.microphones.length, 0)
  assert.equal(f.sent('get-history').length, 1)

  await f.receive(HISTORY)
  assert.deepEqual(f.sent('new-chat'), [{ t: 'new-chat' }])
  assert.equal(f.sent('start').length, 0)
  assert.equal(f.microphones.length, 0)
  // Duplicate synchronization and unacknowledged blank histories must not
  // start recording while navigation is still settling.
  await f.receive(HISTORY)
  await f.receive({ ...FRESH_HISTORY, why: 'asked' })
  assert.equal(f.sent('new-chat').length, 1)
  assert.equal(f.sent('start').length, 0)
  await f.receive(FRESH_HISTORY)
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: null }])
  assert.deepEqual(f.microphones, [{ enabled: true, source: 0 }])
  assert.ok(f.events.indexOf('startup-page') < f.events.indexOf('microphone-on'))
  await f.advance(250)
  assert.equal(f.display.get('hint'), 'Tap: send · 2 taps: cancel')
})

test('live history arriving before the page peer still starts once, including a new chat', async t => {
  const f = await fixture(t)
  await f.open()
  await f.receive({ ...HISTORY, chat: null })
  assert.equal(f.sent('start').length, 0)
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.receive({ ...HISTORY, chat: null })
  await f.receive({ t: 'peer', page: true, glasses: true })
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: null }])
  assert.equal(f.microphones.filter(call => call.enabled).length, 1)
})

test('a failed startup-page creation cannot trigger automatic microphone capture', async t => {
  const f = await fixture(t, { startupResult: 1 })
  await f.ready()
  assert.equal(f.sent('start').length, 0)
  assert.equal(f.microphones.length, 0)
})

test('launch hold and release cannot steal or terminate the initial recording', async t => {
  const f = await fixture(t)
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.gesture(GESTURE.hold)
  await f.advance(1000)
  await f.gesture(GESTURE.release)
  assert.equal(f.sent('start').length, 0)
  assert.equal(f.sent('stop').length, 0)

  await f.receive(HISTORY)
  await f.gesture(GESTURE.hold)
  await f.gesture(GESTURE.release)
  assert.equal(f.sent('start').length, 0)
  await f.receive(FRESH_HISTORY)
  await f.gesture(GESTURE.hold)
  await f.gesture(GESTURE.release)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(1000)
  await f.gesture(GESTURE.hold)
  await f.gesture(GESTURE.release)
  assert.equal(f.sent('start').length, 1)
  assert.equal(f.sent('stop').length, 0)
  assert.equal(f.sent('cancel').length, 0)
  assert.equal(f.microphones.filter(call => !call.enabled).length, 0)
})

for (const listening of [false, true]) {
  test(`single tap submits the automatic turn while ${listening ? 'listening' : 'preparing dictation'}`, async t => {
    const f = await fixture(t)
    await f.ready({ listening })
    await f.audio()
    await f.advance(1000)
    await f.gesture(GESTURE.tap)
    assert.equal(f.sent('stop').length, 1)
    assert.equal(f.sent('stop')[0].frames, 1)
    assert.equal(f.sent('stop')[0].talkMs, 1000)
    assert.deepEqual(f.frames, [[1, 0, 2, 0]])
    assert.equal(f.sent('cancel').length, 0)
    assert.equal(f.microphones.filter(call => !call.enabled).length, 1)
    await f.gesture(GESTURE.release)
    assert.equal(f.sent('stop').length, 1, 'a later release must not send a second stop')
  })
}

test('double tap cancels automatic recording without submitting or rearming on history updates', async t => {
  const f = await fixture(t)
  await f.ready()
  await f.advance(1000)
  await f.gesture(GESTURE.double)
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('stop').length, 0)
  assert.equal(f.microphones.filter(call => !call.enabled).length, 1)
  assert.equal(f.menuOpen(), false)
  await f.receive(HISTORY)
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.gesture(GESTURE.foregroundEnter)
  await f.gesture(GESTURE.foregroundExit)
  assert.equal(f.sent('start').length, 1)
})

for (const finish of ['cancel', 'reply']) {
  test(`subsequent hold/release works after the initial ${finish === 'cancel' ? 'cancellation' : 'reply'}`, async t => {
    const f = await fixture(t)
    await f.ready()
    await f.advance(1000)
    if (finish === 'cancel') await f.gesture(GESTURE.double)
    else {
      await f.gesture(GESTURE.tap)
      await f.receive({ t: 'transcript', text: 'Fixture question' })
      await f.receive({ t: 'reply', n: 1, text: 'Fixture answer', done: true, chat: 'live-chat' })
    }
    await f.receive(finish === 'cancel' ? FRESH_HISTORY : HISTORY)
    const earlierStops = f.sent('stop').length
    await f.gesture(GESTURE.hold)
    await f.receive({ t: 'status', s: 'listening' })
    await f.advance(1000)
    assert.equal(f.display.get('hint'), 'Release: send · 2 taps: cancel')
    await f.gesture(GESTURE.release)
    assert.deepEqual(f.sent('start'), [{ t: 'start', chat: null }, { t: 'start', chat: finish === 'cancel' ? null : 'live-chat' }])
    assert.equal(f.sent('new-chat').length, 1, 'follow-up must not navigate')
    assert.equal(f.sent('stop').length, earlierStops + 1)
    assert.equal(f.microphones.filter(call => call.enabled).length, 2)
  })
}

test('cancel, menu, and Exit during launch prevent a late automatic recording', async t => {
  const f = await fixture(t)
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.gesture(GESTURE.double) // cancel the pending launch recording
  await f.receive(HISTORY)
  assert.equal(f.sent('start').length, 0)
  await f.gesture(GESTURE.double) // open the ordinary menu
  assert.equal(f.menuOpen(), true)
  await f.receive(HISTORY)
  await f.select(0) // Exit remains the first/default item
  assert.deepEqual(f.shutdowns, [0])
  await f.receive(HISTORY)
  await f.receive({ t: 'peer', page: true, glasses: true })
  assert.equal(f.sent('start').length, 0)
  assert.equal(f.microphones.length, 0)
})

test('browsing the conversation before readiness cancels the pending launch recording', async t => {
  const f = await fixture(t)
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.gesture(GESTURE.up)
  await f.receive(HISTORY)
  assert.equal(f.sent('start').length, 0)
  assert.equal(f.microphones.length, 0)
})

test('a reconnect does not turn a pending launch into an unexpected recording', async t => {
  const f = await fixture(t)
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.disconnect()
  await f.advance(1000)
  assert.equal(f.sockets.length, 2)
  await f.ready()
  assert.equal(f.sent('start').length, 0)
  assert.equal(f.microphones.length, 0)
})

test('losing the browser during automatic recording stops capture and does not restart it', async t => {
  const f = await fixture(t)
  await f.ready()
  await f.receive({ t: 'peer', page: false, glasses: true })
  assert.equal(f.microphones.filter(call => !call.enabled).length, 1)
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.receive(HISTORY)
  assert.equal(f.sent('start').length, 1)
  assert.equal(f.microphones.filter(call => call.enabled).length, 1)
})

test('a browser error before initial sync disarms automatic recording', async t => {
  const f = await fixture(t)
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.receive({ t: 'status', s: 'error', error: 'reply still in progress' })
  await f.receive(HISTORY)
  assert.equal(f.sent('start').length, 0)
  assert.equal(f.microphones.filter(call => call.enabled).length, 0)
})

test('a refused automatic turn is not retried when the browser resynchronizes', async t => {
  const f = await fixture(t)
  await f.ready({ listening: false })
  await f.receive({ t: 'status', s: 'error', error: 'page shows another chat' })
  await f.receive({ ...HISTORY, why: 'resync', chat: 'other-chat' })
  await f.receive({ t: 'peer', page: true, glasses: true })
  assert.equal(f.sent('start').length, 1)
  assert.equal(f.microphones.filter(call => call.enabled).length, 1)
})

test('a rejected microphone start is not retried by later history messages', async t => {
  const f = await fixture(t, { microphoneResult: false })
  await f.ready({ listening: false })
  assert.equal(f.sent('cancel').length, 1)
  await f.receive(HISTORY)
  assert.equal(f.sent('start').length, 1)
  assert.equal(f.microphones.filter(call => call.enabled).length, 1)
})

test('the time limit cancels an unattended launch but still submits a later held turn', async t => {
  const f = await fixture(t)
  await f.ready()
  await f.advance(60_600)
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('stop').length, 0)
  assert.equal(f.microphones.filter(call => !call.enabled).length, 1)

  await f.gesture(GESTURE.hold)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(60_600)
  assert.equal(f.sent('start').length, 2)
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('stop').length, 1)
})

for (const interruption of ['browser error', 'page disconnect', 'socket disconnect']) {
  test(`${interruption} during microphone shutdown cannot submit a stale turn or prevent resync`, async t => {
    const f = await fixture(t)
    await f.ready()
    await f.advance(1000)
    f.deferMicrophoneStop()
    await f.gesture(GESTURE.tap)
    assert.equal(f.sent('stop').length, 0, 'submission waits for microphone shutdown')

    if (interruption === 'browser error') {
      await f.receive({ t: 'status', s: 'error', error: 'page shows another chat' })
    } else if (interruption === 'page disconnect') {
      await f.receive({ t: 'peer', page: false, glasses: true })
    } else await f.disconnect()
    await f.releaseMicrophoneStop()
    assert.equal(f.sent('stop').length, 0)

    if (interruption === 'socket disconnect') {
      await f.advance(1000)
      await f.open()
    }
    await f.receive({ t: 'peer', page: true, glasses: true })
    await f.receive({ ...HISTORY, why: 'resync', chat: 'resynced-chat' })
    await f.advance(250)
    assert.equal(f.sent('start').length, 1, 'recovery must not rearm auto-recording')
    assert.doesNotMatch(f.display.get('status'), /Finishing dictation|Processing|Preparing dictation/)
    // A fresh sync must restore an idle, manually usable conversation.
    await f.gesture(GESTURE.hold)
    assert.deepEqual(f.sent('start').at(-1), { t: 'start', chat: 'resynced-chat' })
    assert.equal(f.sent('start').length, 2)
  })
}

test('reopening the HUD after a submitted turn requests a fresh conversation, not the prior thread', async t => {
  const first = await fixture(t)
  await first.ready({ history: { ...FRESH_HISTORY, why: 'asked' } })
  assert.equal(first.sent('new-chat').length, 0)
  await first.advance(1000)
  await first.gesture(GESTURE.tap)
  await first.receive({ t: 'transcript', text: 'First launch' })
  await first.receive({ t: 'reply', text: 'First response', done: true, chat: 'prior-thread' })
  await first.gesture(GESTURE.double)
  await first.select(0)
  assert.deepEqual(first.shutdowns, [0])

  const reopened = await fixture(t, { cache: { chat: 'prior-thread', title: 'Previous thread', turns: [{ user: 'First launch', reply: 'First response', done: true }] } })
  await reopened.open()
  await reopened.receive({ t: 'peer', page: true, glasses: true })
  await reopened.receive({ ...HISTORY, chat: 'prior-thread', turns: [{ user: 'First launch', reply: 'First response', done: true }] })
  assert.equal(reopened.sent('new-chat').length, 1)
  assert.equal(reopened.sent('start').length, 0)
  await reopened.receive(FRESH_HISTORY)
  assert.deepEqual(reopened.sent('start'), [{ t: 'start', chat: null }])
  await reopened.receive(FRESH_HISTORY)
  assert.equal(reopened.sent('start').length, 1)
})

test('a blank live new-chat page starts recording without an unnecessary sidebar navigation', async t => {
  const f = await fixture(t)
  await f.ready({ history: { ...FRESH_HISTORY, why: 'asked' } })
  assert.equal(f.sent('new-chat').length, 0)
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: null }])
})

for (const failure of ['timeout', 'browser error', 'invalid acknowledgement', 'cancel', 'disconnect']) {
  test(`new-chat ${failure} never automatically falls back to the previous thread`, async t => {
    const f = await fixture(t)
    await f.open()
    await f.receive({ t: 'peer', page: true, glasses: true })
    await f.receive(HISTORY)
    assert.equal(f.sent('new-chat').length, 1)
    if (failure === 'timeout') await f.advance(20_100)
    else if (failure === 'browser error') await f.receive({ t: 'status', s: 'error', error: 'new chat button not found' })
    else if (failure === 'invalid acknowledgement') await f.receive({ ...HISTORY, why: 'new-chat' })
    else if (failure === 'cancel') await f.gesture(GESTURE.double)
    else {
      await f.disconnect()
      await f.advance(1000)
      await f.open()
      await f.receive({ t: 'peer', page: true, glasses: true })
    }
    await f.receive(HISTORY)
    await f.receive(FRESH_HISTORY)
    await f.advance(250)
    assert.equal(f.sent('new-chat').length, 1)
    assert.equal(f.sent('start').length, 0)
    assert.equal(f.microphones.filter(call => call.enabled).length, 0)
  })
}

 
// Synthetic, deterministic PCM only; no microphone, account or network access.
// A sinusoid exercises the actual signed little-endian sample decoder.
function pcmWindow(amplitude, ms = 100, dc = 0) {
  const samples = 16 * ms
  const data = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(dc + amplitude * Math.sin(2 * Math.PI * i / 40)), i * 2)
  return data
}

async function feed(f, amplitude, ms, dc = 0) {
  for (let left = ms; left > 0;) {
    const chunk = Math.min(left, 100)
    await f.advance(chunk)
    await f.audio(pcmWindow(amplitude, chunk, dc))
    left -= chunk
  }
}

test('continuous quiet before speech, including microphone DC offset, never auto-submits', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 0, 6500, 1200)
  await feed(f, 50, 6500)
  assert.equal(f.sent('stop').length, 0)
  assert.equal(f.sent('cancel').length, 0)
  assert.doesNotMatch(f.display.get('status'), /Auto-send/)
})

test('launch auto-submits once after six seconds of actual quiet PCM, not five', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 50, 500)
  await feed(f, 3500, 400)
  await feed(f, 50, 5000)
  assert.equal(f.sent('stop').length, 0)
  assert.match(f.display.get('status'), /Auto-send in [12]s/)
  await feed(f, 50, 980)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 20)
  assert.equal(f.sent('stop').length, 1)
  assert.equal(f.microphones.filter(call => !call.enabled).length, 1)
  await feed(f, 50, 1000)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('stop').length, 1)
})

test('speaking again resets the full six-second interval', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3000, 400)
  await feed(f, 50, 5000)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 3000, 300)
  await feed(f, 50, 5900)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 100)
  assert.equal(f.sent('stop').length, 1)
})

test('a short isolated impulse does not arm submission', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 5000, 60)
  await feed(f, 0, 6500)
  assert.equal(f.sent('stop').length, 0)
})

test('adaptive quiet floor handles steady modest background audio', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 150, 2500)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 4500, 400)
  await feed(f, 150, 6000)
  assert.equal(f.sent('stop').length, 1)
})

test('a frame gap cannot substitute for quiet audio and resets the countdown', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 300)
  await feed(f, 50, 3000)
  await f.advance(7000)
  assert.equal(f.sent('stop').length, 0)
  assert.match(f.display.get('status'), /Audio interrupted/)
  await feed(f, 50, 5900)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 100)
  assert.equal(f.sent('stop').length, 1)
})

test('malformed and oversized PCM events cannot count as quiet', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5000)
  await f.audio([0])
  await f.audio(pcmWindow(0, 6000))
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 5900)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 100)
  assert.equal(f.sent('stop').length, 1)
})

test('a burst of quiet PCM callbacks cannot advance the elapsed silence clock', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  for (let i = 0; i < 60; i++) await f.audio(pcmWindow(50))
  assert.equal(f.sent('stop').length, 0)
  await f.advance(6000)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 6000)
  assert.equal(f.sent('stop').length, 1)
})

test('speech while preparing dictation does not arm auto-send before Listening', async t => {
  const f = await fixture(t)
  await f.ready({ listening: false })
  await feed(f, 4000, 400)
  await f.receive({ t: 'status', s: 'listening' })
  await feed(f, 0, 6500)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 4000, 400)
  await feed(f, 0, 6000)
  assert.equal(f.sent('stop').length, 1)
})

for (const cancel of [false, true]) {
  test(`manual ${cancel ? 'double-tap cancellation' : 'single-tap submission'} overrides a running countdown`, async t => {
    const f = await fixture(t)
    await f.ready()
    await feed(f, 3500, 400)
    await feed(f, 50, 3000)
    await f.gesture(cancel ? GESTURE.double : GESTURE.tap)
    await feed(f, 50, 7000)
    assert.equal(f.sent('stop').length, cancel ? 0 : 1)
    assert.equal(f.sent('cancel').length, cancel ? 1 : 0)
    assert.equal(f.microphones.filter(call => !call.enabled).length, 1)
  })
}

test('double tap can cancel an automatic stop while microphone shutdown is pending', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5900)
  f.deferMicrophoneStop()
  await feed(f, 50, 100)
  assert.equal(f.sent('stop').length, 0)
  await f.gesture(GESTURE.double)
  await f.releaseMicrophoneStop()
  assert.equal(f.sent('stop').length, 0)
  assert.equal(f.sent('cancel').length, 1)
})

test('disconnect during automatic stop does not submit a stale recording', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5900)
  f.deferMicrophoneStop()
  await feed(f, 50, 100)
  await f.disconnect()
  await f.releaseMicrophoneStop()
  assert.equal(f.sent('stop').length, 0)
})

test('subsequent held follow-up ignores six seconds of quiet and submits only on release', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 6000)
  assert.equal(f.sent('stop').length, 1)
  await f.receive({ t: 'transcript', text: 'First prompt' })
  await f.receive({ t: 'reply', text: 'First answer', done: true, chat: 'live-chat' })
  await f.gesture(GESTURE.hold)
  await f.receive({ t: 'status', s: 'listening' })
  await feed(f, 3500, 400)
  await feed(f, 50, 7500)
  assert.equal(f.sent('stop').length, 1)
  assert.doesNotMatch(f.display.get('status'), /Auto-send/)
  await f.gesture(GESTURE.release)
  assert.equal(f.sent('stop').length, 2)
})

test('a brief loud breath pauses but does not reset the six-second countdown', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5000)
  await feed(f, 4500, 180)
  assert.equal(f.sent('stop').length, 0)
  await f.advance(250)
  assert.match(f.display.get('status'), /Auto-send in [12]s/)
  await feed(f, 50, 900)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 100)
  assert.equal(f.sent('stop').length, 1)
})

test('resumed speech between -46 and -44 dBFS resets after 200 ms', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5500)
  // Sine amplitude 260 corresponds to approximately -45 dBFS RMS.
  await feed(f, 260, 200)
  await feed(f, 50, 5900)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 100)
  assert.equal(f.sent('stop').length, 1)
})

test('exactly 200 ms of continuous above-threshold activity resets the full countdown', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5500)
  await feed(f, 3500, 200)
  await feed(f, 50, 5900)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 100)
  assert.equal(f.sent('stop').length, 1)
})

test('two separate short bursts do not combine to meet the 200 ms resumption threshold', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5000)
  await feed(f, 4500, 100)
  await feed(f, 50, 20)
  await feed(f, 4500, 100)
  await feed(f, 50, 980)
  assert.equal(f.sent('stop').length, 1)
})

test('possible speech onset at the deadline defers submission and then resets after confirmation', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5800)
  // The first part of this packet completes six seconds of quiet. The
  // louder tail must keep the microphone open while onset is evaluated.
  await f.advance(300)
  await f.audio(Buffer.concat([pcmWindow(50, 200), pcmWindow(3500, 100)]))
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 3500, 100)
  await feed(f, 50, 5900)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 100)
  assert.equal(f.sent('stop').length, 1)
})

test('an unconfirmed short burst at the deadline resumes the existing countdown', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5900)
  await feed(f, 3500, 100)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 100)
  assert.equal(f.sent('stop').length, 1)
})

test('a transport gap clears tentative speech resumption evidence', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 4000)
  await feed(f, 3500, 100)
  await f.advance(700)
  await feed(f, 3500, 100)
  await feed(f, 50, 5900)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 100)
  assert.equal(f.sent('stop').length, 1)
})

test('a brief softer sound above -46 dBFS still cannot reset the countdown', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5500)
  await feed(f, 260, 180)
  await feed(f, 50, 480)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 50, 20)
  assert.equal(f.sent('stop').length, 1)
})

test('the initial speech gate remains at -44 dBFS', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 230, 500)
  await feed(f, 50, 6500)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 3500, 400)
  await feed(f, 50, 6000)
  assert.equal(f.sent('stop').length, 1)
})

test('activity below -48 dBFS does not reset an armed countdown', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5500)
  // Amplitude 150 is about -49.8 dBFS RMS.
  await feed(f, 150, 500)
  assert.equal(f.sent('stop').length, 1)
})

test('sustained noise between -48 and -46 dBFS no longer resets the countdown', async t => {
  const f = await fixture(t)
  await f.ready()
  await feed(f, 3500, 400)
  await feed(f, 50, 5500)
  // Amplitude 210 is approximately -46.9 dBFS RMS: above the old floor,
  // below the new one. It must count toward quiet despite lasting 500 ms.
  await feed(f, 210, 480)
  assert.equal(f.sent('stop').length, 0)
  await feed(f, 210, 20)
  assert.equal(f.sent('stop').length, 1)
})

const launch = f => new URL(f.sockets.at(-1).url).searchParams.get('launch')
const bt = (f, event) => f.receive({ t: 'bt-check', launch: launch(f), event })

test('passive headset discovery cannot open either microphone or become a chat', async t => {
  const f = await fixture(t)
  await f.open()
  await bt(f, 'standby')
  await bt(f, 'active')
  await f.receive({ t: 'peer', page: true })
  await f.receive(FRESH_HISTORY)
  await f.gesture(GESTURE.hold)
  await f.audio()
  await f.advance(1000)
  assert.equal(f.display.get('status'), '○ Ready')
  assert.equal(f.sent('start').length + f.frames.length + f.microphones.length, 0)
  await f.gesture(GESTURE.double)
  await f.select(undefined)
  assert.deepEqual(f.shutdowns, [0])
})

test('one launch identity per plugin instance, retained only on socket retry', async t => {
  const f = await fixture(t)
  await f.ready()
  const id = launch(f)
  assert.match(id, /^[a-f0-9]{32}$/)
  assert.match(f.sockets[0].url, /resume=0$/)
  await f.disconnect()
  await f.advance(1000)
  assert.equal(launch(f), id)
  assert.match(f.sockets[1].url, /resume=1$/)
  assert.notEqual(launch(await fixture(t)), id)
})

test('normal and held turns name G2 only after both capture and dictation are ready', async t => {
  const f = await fixture(t)
  f.deferMicrophoneStart()
  await f.ready()
  await f.advance(240) // allow the throttled BLE status update to arrive
  assert.match(f.display.get('status'), /Preparing/)
  await f.releaseMicrophoneStart()
  await f.advance(1000)
  assert.equal(f.display.get('status'), '● Recording over G2 · 1.2s')
  await bt(f, 'pending')
  await bt(f, 'active')
  assert.match(f.display.get('status'), /Recording over G2/)
  await f.gesture(GESTURE.double)
  await f.gesture(GESTURE.hold)
  await f.advance(240)
  assert.match(f.display.get('status'), /Preparing/)
  await f.receive({ t: 'status', s: 'listening', source: 'BT' })
  await f.advance(240)
  assert.match(f.display.get('status'), /Recording over G2/)
  assert.match(f.display.get('hint'), /Release: send/)
  assert.ok(f.microphones.filter(x => x.enabled).every(x => x.source === 0))
})

test('local check cannot send browser commands or audio, including stale SDK events', async t => {
  const f = await fixture(t, { cache: { turns: [{ user: 'cached', reply: 'old' }] } })
  await f.open()
  await bt(f, 'pending')
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.receive(FRESH_HISTORY)
  await f.receive({ t: 'status', s: 'listening' })
  await f.receive({ t: 'bt-check', launch: 'wrong', event: 'active' })
  await f.advance(240)
  assert.doesNotMatch(f.display.get('status'), /Recording/)
  assert.doesNotMatch(f.display.get('body'), /cached/)
  await bt(f, 'active')
  await f.audio()
  await f.gesture(GESTURE.hold)
  await f.gesture(GESTURE.release)
  await f.advance(1500)
  assert.equal(f.display.get('status'), '● Recording over BT · 1.5s')
  assert.doesNotMatch(f.display.get('hint'), /send/)
  await f.gesture(GESTURE.tap)
  await f.gesture(GESTURE.hold)
  await bt(f, 'active')
  await f.advance(240)
  assert.equal(f.sent('bt-end').length, 1)
  assert.doesNotMatch(f.display.get('status'), /Recording over/)
  assert.equal(f.frames.length, 0)
  assert.equal(f.microphones.length, 0)
  for (const type of ['get-history', 'start', 'stop', 'cancel', 'new-chat']) assert.equal(f.sent(type).length, 0)
  await f.gesture(GESTURE.double)
  await f.select(undefined)
  assert.deepEqual(f.shutdowns, [0])
})

for (const event of ['blocked', 'lost', 'ended', 'disconnect', 'cancel', 'timeout']) {
  test('BT check stays closed on ' + event + ' with no fallthrough to G2', async t => {
    const f = await fixture(t)
    await f.open()
    await bt(f, 'pending')
    if (!['blocked', 'cancel', 'timeout'].includes(event)) await bt(f, 'active')
    if (event === 'disconnect') await f.disconnect()
    else if (event === 'cancel') await f.gesture(GESTURE.double)
    else if (event === 'timeout') await f.advance(75_000)
    else await bt(f, event)
    await bt(f, 'active')
    await f.receive({ t: 'peer', page: true })
    await f.receive(FRESH_HISTORY)
    await f.gesture(GESTURE.hold)
    await f.advance(2000)
    if (event === 'lost' || event === 'disconnect') assert.equal(f.display.get('status'), '× BT mic lost · Cancelled')
    assert.doesNotMatch(f.display.get('status'), /Recording over/)
    assert.equal(f.sent('start').length + f.frames.length + f.microphones.length, 0)
    assert.equal(f.sockets.length, 1)
  })
}

async function authenticated(t, storage = new Map()) {
  const f = await fixture(t, { storage })
  await f.open()
  const nonce = '2'.repeat(48)
  assert.equal(new URL(f.sockets[0].url).searchParams.get('bt'), '1')
  await f.receive({ t: 'bt-challenge', launch: launch(f), nonce })
  for (let i = 0; !f.sent('bt-proof').length && i < 150; i++) await new Promise(resolve => setTimeout(resolve, 5))
  const proof = f.sent('bt-proof')[0]
  assert.deepEqual(Object.keys(proof).sort(), ['key', 'proof', 't'])
  const pub = await crypto.subtle.importKey('spki', Buffer.from(proof.key, 'hex'),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, Buffer.from(proof.proof, 'hex'),
    new TextEncoder().encode('g2-bt-v1|' + launch(f) + '|' + nonce)), true)
  await f.receive({ t: 'bt-input', launch: launch(f) })
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.receive(FRESH_HISTORY)
  assert.deepEqual(f.sent('bt-start'), [{ t: 'bt-start', turn: 1, chat: null }])
  assert.equal(f.sent('start').length, 0)
  return f
}

async function packet(f, db = -30, turn = 1, windows = 5) {
  await f.advance(windows * 20)
  await f.receive({ t: 'bt-audio', turn, levels: Array(windows).fill(db) })
}

test('live BT signs each launch with a persistent key and waits for both page and headset', async t => {
  const storage = new Map()
  const f = await authenticated(t, storage)
  const second = await authenticated(t, storage)
  assert.equal(f.sent('bt-proof')[0].key, second.sent('bt-proof')[0].key)
  assert.notEqual(f.sent('bt-proof')[0].proof, second.sent('bt-proof')[0].proof)
  await packet(f)
  await f.advance(160)
  assert.match(f.display.get('status'), /Preparing/)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(160)
  assert.match(f.display.get('status'), /Recording over BT/)
  await f.audio()
  assert.equal(f.frames.length, 0)
  await f.advance(1000)
  await f.gesture(GESTURE.tap)
  assert.deepEqual(f.sent('bt-stop'), [{ t: 'bt-stop', turn: 1 }])
  assert.equal(f.sent('stop').length, 0)
  assert.deepEqual(f.microphones, [])
  await f.receive({ t: 'transcript', text: 'test question' })
  await f.receive({ t: 'reply', done: true, text: 'test answer', chat: 'bt-chat' })
  await f.advance(160)
  assert.match(f.display.get('body'), /test answer/)
  await f.gesture(GESTURE.hold)
  assert.deepEqual(f.sent('bt-start')[1], { t: 'bt-start', turn: 2, chat: 'bt-chat' })
  await f.receive({ t: 'status', s: 'listening' })
  await f.receive({ t: 'bt-abort', turn: 1 })
  await packet(f, -30, 2)
  await f.advance(950)
  await f.gesture(GESTURE.release)
  assert.deepEqual(f.sent('bt-stop')[1], { t: 'bt-stop', turn: 2 })
  assert.deepEqual(f.microphones, [])
})

test('live BT quiet countdown resets on speech and ends in exactly one submit', async t => {
  const f = await authenticated(t)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(160)
  assert.match(f.display.get('status'), /Preparing/)
  for (let i = 0; i < 3; i++) await packet(f)
  for (let i = 0; i < 45; i++) await packet(f, -80)
  assert.match(f.display.get('status'), /Auto-send/)
  for (let i = 0; i < 4; i++) await packet(f)
  for (let i = 0; i < 59; i++) await packet(f, -80)
  assert.equal(f.sent('bt-stop').length, 0)
  await packet(f, -80)
  await f.advance(4000)
  assert.equal(f.sent('bt-stop').length, 1)
  assert.equal(f.sent('bt-alive').length > 0, true)
  assert.deepEqual(f.microphones, [])
})

for (const reason of ['double tap', 'early tap', 'lost during countdown', 'disconnected', 'error', 'no frames', 'silent timeout']) {
  test('live BT never submits on ' + reason, async t => {
    const f = await authenticated(t)
    await f.receive({ t: 'status', s: 'listening' })
    if (reason !== 'no frames' && reason !== 'early tap') {
      for (let i = 0; i < 4; i++) await packet(f, reason === 'silent timeout' ? -80 : -30)
      for (let i = 0; i < 40; i++) await packet(f, -80)
    }
    if (reason === 'double tap') await f.gesture(GESTURE.double)
    if (reason === 'early tap') await f.gesture(GESTURE.tap)
    if (reason === 'lost during countdown') {
      assert.match(f.display.get('status'), /Auto-send/)
      await f.receive({ t: 'bt-abort', turn: 1 })
      assert.match(f.display.get('hint'), /BT mic lost/)
    }
    if (reason === 'disconnected') await f.disconnect()
    if (reason === 'error') await f.receive({ t: 'status', s: 'error', error: 'dictation button not found' })
    await f.advance(66_000)
    if (['early tap', 'double tap', 'no frames', 'silent timeout'].includes(reason)) {
      assert.deepEqual(f.sent('bt-cancel'), [{ t: 'bt-cancel', turn: 1 }])
    }
    assert.equal(f.sent('bt-stop').length + f.sent('stop').length, 0)
    assert.deepEqual(f.microphones, [])
  })
}

test('late BT messages cannot change an established G2 turn', async t => {
  const f = await fixture(t)
  await f.ready({ history: FRESH_HISTORY })
  await f.receive({ t: 'bt-challenge', launch: launch(f), nonce: '5'.repeat(48) })
  await f.receive({ t: 'bt-input', launch: launch(f) })
  await f.receive({ t: 'bt-abort', turn: 0 })
  await f.audio()
  assert.equal(f.frames.length, 1)
  assert.equal(f.sent('bt-proof').length, 0)
  await f.advance(160)
  assert.match(f.display.get('status'), /Recording over G2/)
})
