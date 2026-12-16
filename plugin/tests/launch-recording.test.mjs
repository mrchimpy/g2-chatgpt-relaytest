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
  const ready = async ({ history = HISTORY } = {}) => {
    await open()
    await receive({ t: 'peer', page: true, glasses: true })
    const previousNewChats = messages.filter(message => message.t === 'new-chat').length
    await receive(history)
    if (messages.filter(message => message.t === 'new-chat').length > previousNewChats) await receive(FRESH_HISTORY)
  }
  return {
    events, microphones, frames, shutdowns, sockets, display,
    sent: type => messages.filter(message => message.t === type),
    open, receive, gesture, select, ready, advance,
    suspendTimers(ms) { now += ms },
    async textGesture(type) { eventHandler({ textEvent: { eventType: type } }); await flush() },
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

test('manual turns name G2 only after both capture and dictation are ready', async t => {
  const f = await fixture(t)
  f.deferMicrophoneStart()
  await f.ready()
  await f.gesture(GESTURE.hold)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(240) // allow the throttled BLE status update to arrive
  assert.match(f.display.get('status'), /Preparing/)
  await f.releaseMicrophoneStart()
  await f.advance(1000)
  assert.match(f.display.get('status'), /Recording over G2/)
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

async function authenticated(t, storage = new Map(), history = FRESH_HISTORY) {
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
  await f.receive(history)
  assert.equal(f.sent('bt-start').length, 0)
  assert.equal(f.sent('start').length, 0)
  return f
}

async function packet(f, db = -30, turn = 1, windows = 5) {
  await f.advance(windows * 20)
  await f.receive({ t: 'bt-audio', turn, levels: Array(windows).fill(db) })
}

for (const interruption of ['browser error', 'page disconnect', 'socket disconnect']) {
  test(`${interruption} during microphone shutdown cannot submit a stale turn or prevent resync`, async t => {
    const f = await fixture(t)
    await f.ready()
    await beginHold(f, false)
    await f.advance(1000)
    f.deferMicrophoneStop()
    await f.gesture(GESTURE.release)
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
    assert.equal(f.sent('start').length, 1, 'recovery must stay idle')
    assert.doesNotMatch(f.display.get('status'), /Finishing dictation|Processing|Preparing dictation/)
    // A fresh sync must restore an idle, manually usable conversation.
    await f.gesture(GESTURE.hold)
    assert.deepEqual(f.sent('start').at(-1), { t: 'start', chat: 'resynced-chat' })
    assert.equal(f.sent('start').length, 2)
  })
}

function assertIdle(f) {
  for (const cmd of ['start', 'bt-start', 'stop', 'bt-stop', 'bt-alive']) assert.equal(f.sent(cmd).length, 0, cmd)
  assert.deepEqual(f.microphones, [])
  assert.equal(f.frames.length, 0)
}

async function beginHold(f, bluetooth, turn = 1) {
  await f.gesture(GESTURE.hold)
  await f.receive({ t: 'status', s: 'listening' })
  if (bluetooth) await packet(f, -30, turn)
}

test('cached history, shortcut hold and duplicate synchronization never arm a microphone', async t => {
  const f = await fixture(t, { cache: { chat: 'old', title: 'Cached', turns: [{ user: 'old', reply: 'reply' }] } })
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  assert.equal(f.sent('get-history').length, 1)
  await f.gesture(GESTURE.hold)
  await f.receive(HISTORY)
  await f.gesture(GESTURE.release)
  await f.receive(HISTORY)
  await f.receive({ ...FRESH_HISTORY, why: 'asked' })
  await f.gesture(GESTURE.hold)
  await f.receive(FRESH_HISTORY)
  await f.gesture(GESTURE.release)
  await f.receive(FRESH_HISTORY)
  await f.gesture(GESTURE.foregroundEnter)
  await f.gesture(GESTURE.foregroundExit)
  await f.advance(65_000)
  assert.deepEqual(f.sent('new-chat'), [{ t: 'new-chat' }])
  assertIdle(f)
  assert.match(f.display.get('status'), /New chat/)
  assert.equal(f.display.get('hint'), 'Hold: talk · Swipe: scroll · 2 taps: menu')
  await f.gesture(GESTURE.hold)
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: null }])
})

test('blank history before the peer notice needs no navigation or recording', async t => {
  const f = await fixture(t)
  await f.open()
  await f.receive({ ...FRESH_HISTORY, why: 'asked' })
  await f.receive({ t: 'peer', page: true })
  await f.receive(FRESH_HISTORY)
  assertIdle(f)
  assert.equal(f.sent('new-chat').length, 0)
  await f.gesture(GESTURE.hold)
  assert.equal(f.sent('start').length, 1)
})

test('failed HUD creation cannot start a held turn', async t => {
  const f = await fixture(t, { startupResult: 1 })
  await f.ready({ history: FRESH_HISTORY })
  await f.gesture(GESTURE.hold)
  assertIdle(f)
})

test('the first double tap opens the menu during initial sync and Exit remains the default', async t => {
  const f = await fixture(t)
  await f.open()
  await f.receive({ t: 'peer', page: true })
  await f.gesture(GESTURE.double)
  assert.ok(f.menuOpen())
  await f.select(undefined)
  await f.receive(HISTORY)
  assert.deepEqual(f.shutdowns, [0])
  assertIdle(f)
})

test('a deliberate selection from Chat history lets a hold continue the selected thread', async t => {
  const f = await fixture(t)
  await f.ready()
  await f.gesture(GESTURE.double)
  await f.select(2)
  assert.equal(f.sent('list-chats').length, 1)
  await f.receive({ t: 'chats', chats: [{ id: 'older', title: 'Past conversation', current: false }] })
  await f.select(0)
  assert.equal(f.sent('open-chat')[0].id, 'older')
  await f.gesture(GESTURE.hold)
  assertIdle(f)
  await f.receive({ ...HISTORY, why: 'open-chat', chat: 'older' })
  await f.gesture(GESTURE.hold)
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: 'older' }])
})

for (const failure of ['timeout', 'invalid acknowledgement', 'browser error', 'disconnect']) {
  test('fresh chat ' + failure + ' blocks the old conversation until a deliberate retry', async t => {
    const f = await fixture(t)
    await f.open()
    await f.receive({ t: 'peer', page: true })
    await f.receive(HISTORY)
    if (failure === 'timeout') await f.advance(20_100)
    if (failure === 'invalid acknowledgement') await f.receive({ ...HISTORY, why: 'new-chat' })
    if (failure === 'browser error') await f.receive({ t: 'status', s: 'error', error: 'new chat did not open' })
    if (failure === 'disconnect') {
      await f.disconnect()
      await f.advance(1000)
      await f.open()
      await f.receive({ t: 'peer', page: true })
    }
    await f.receive(HISTORY)
    await f.gesture(GESTURE.hold)
    await f.gesture(GESTURE.release)
    assertIdle(f)
    assert.equal(f.sent('new-chat').length, 1)
    await f.gesture(GESTURE.double)
    await f.select(1)
    assert.equal(f.sent('new-chat').length, 2)
    await f.receive(FRESH_HISTORY)
    assertIdle(f)
    await f.gesture(GESTURE.hold)
    assert.deepEqual(f.sent('start'), [{ t: 'start', chat: null }])
  })
}

test('socket retry keeps existing conversation and requires fresh live history', async t => {
  const f = await fixture(t)
  await f.ready()
  await f.disconnect()
  await f.advance(1000)
  await f.open()
  await f.receive({ t: 'peer', page: true })
  await f.gesture(GESTURE.hold)
  await f.receive(HISTORY)
  assertIdle(f)
  assert.equal(f.sent('new-chat').length, 1)
  await f.gesture(GESTURE.hold)
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: 'live-chat' }])
})

test('SDK microphone refusal cancels and does not retry on history events', async t => {
  const f = await fixture(t, { microphoneResult: false })
  await f.ready()
  await f.gesture(GESTURE.hold)
  await f.receive(HISTORY)
  await f.gesture(GESTURE.release)
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('start').length, 1)
  assert.equal(f.sent('stop').length, 0)
})

test('a late SDK start after release cannot resurrect a cancelled turn', async t => {
  const f = await fixture(t)
  await f.ready()
  f.deferMicrophoneStart()
  await f.gesture(GESTURE.hold)
  await f.advance(1100)
  await f.gesture(GESTURE.release)
  await f.releaseMicrophoneStart()
  await f.advance(65000)
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('stop').length, 0)
  assert.equal(f.microphones.at(-1).enabled, false)
})

test('double tap cancels a release while the SDK is shutting down', async t => {
  const f = await fixture(t)
  await f.ready()
  await beginHold(f, false)
  await f.advance(1100)
  f.deferMicrophoneStop()
  await f.gesture(GESTURE.release)
  await f.gesture(GESTURE.double)
  await f.releaseMicrophoneStop()
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('stop').length, 0)
})

test('text-container holds work without a system event and missing click types never submit', async t => {
  const f = await fixture(t)
  await f.ready()
  await f.textGesture(GESTURE.hold)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(1000)
  await f.textGesture(undefined)
  await f.textGesture(GESTURE.tap)
  assert.equal(f.sent('stop').length, 0)
  await f.textGesture(GESTURE.release)
  assert.equal(f.sent('stop').length, 1)
})

test('BT pairing signs a new challenge with the same key without starting audio', async t => {
  const storage = new Map()
  const first = await authenticated(t, storage)
  const second = await authenticated(t, storage)
  assert.equal(first.sent('bt-proof')[0].key, second.sent('bt-proof')[0].key)
  assert.notEqual(first.sent('bt-proof')[0].proof, second.sent('bt-proof')[0].proof)
  assertIdle(first)
  assertIdle(second)
})

test('BT input selection still requests a fresh chat when the live thread has history', async t => {
  const f = await authenticated(t, new Map(), HISTORY)
  assert.equal(f.sent('new-chat').length, 1)
  await f.gesture(GESTURE.hold)
  await f.receive(FRESH_HISTORY)
  await f.gesture(GESTURE.release)
  assertIdle(f)
  await f.gesture(GESTURE.hold)
  assert.deepEqual(f.sent('bt-start'), [{ t: 'bt-start', turn: 1, chat: null }])
})

test('headset loss cancels with no fallback or late release submission', async t => {
  const f = await authenticated(t)
  await beginHold(f, true)
  await f.advance(1800)
  await f.receive({ t: 'bt-abort', turn: 1 })
  await f.gesture(GESTURE.release)
  await f.advance(200)
  assert.match(f.display.get('hint'), /BT mic lost/)
  assert.equal(f.sent('bt-stop').length, 0)
  assert.deepEqual(f.microphones, [])
})

test('a malformed BT packet cannot make a hold ready to send', async t => {
  const f = await authenticated(t)
  await f.gesture(GESTURE.hold)
  await f.receive({ t: 'status', s: 'listening' })
  await f.receive({ t: 'bt-audio', turn: 1 })
  await f.advance(1000)
  assert.doesNotMatch(f.display.get('status'), /Recording over BT/)
  await f.gesture(GESTURE.release)
  assert.equal(f.sent('bt-cancel').length, 1)
  assert.equal(f.sent('bt-stop').length, 0)
})

test('missing BT frames cancel at setup timeout, before a later release', async t => {
  const f = await authenticated(t)
  await f.gesture(GESTURE.hold)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(15_100)
  await f.gesture(GESTURE.release)
  assert.equal(f.sent('bt-cancel').length, 1)
  assert.equal(f.sent('bt-stop').length, 0)
})

test('late BT and diagnostic events cannot switch a G2 turn', async t => {
  const f = await fixture(t)
  await f.ready()
  await beginHold(f, false)
  await f.receive({ t: 'bt-challenge', launch: launch(f), nonce: '5'.repeat(48) })
  await f.receive({ t: 'bt-input', launch: launch(f) })
  await bt(f, 'pending')
  await f.receive({ t: 'bt-abort', turn: 0 })
  await f.audio()
  await f.advance(500)
  assert.equal(f.frames.length, 1)
  assert.equal(f.sent('bt-proof').length, 0)
  assert.match(f.display.get('status'), /Recording over G2/)
})

for (const bluetooth of [false, true]) {
  const label = bluetooth ? 'BT' : 'G2'
  const start = bluetooth ? 'bt-start' : 'start'
  const stop = bluetooth ? 'bt-stop' : 'stop'
  const cancel = bluetooth ? 'bt-cancel' : 'cancel'
  async function idle(t) {
    if (bluetooth) return authenticated(t)
    const f = await fixture(t)
    await f.ready()
    return f
  }

  test(label + ' stays idle after launch, tap, orphan release and background events', async t => {
    const f = await idle(t)
    await f.gesture(GESTURE.tap)
    await f.gesture(GESTURE.release)
    await f.gesture(GESTURE.foregroundExit)
    await f.gesture(GESTURE.foregroundEnter)
    await f.audio()
    await f.advance(61000)
    assertIdle(f)
    assert.equal(f.display.get('hint'), 'Hold: talk · Swipe: scroll · 2 taps: menu')
  })

  test(label + ' ignores taps while preparing and during recording, then submits exactly once', async t => {
    const f = await idle(t)
    await f.gesture(GESTURE.hold)
    await f.gesture(GESTURE.tap)
    await f.gesture(GESTURE.hold)
    await f.receive({ t: 'status', s: 'listening' })
    if (bluetooth) await packet(f)
    await f.audio()
    await f.advance(1200)
    await f.gesture(GESTURE.tap)
    assert.equal(f.sent(start).length, 1)
    assert.equal(f.sent(stop).length, 0)
    assert.equal(f.sent(cancel).length, 0)
    assert.equal(f.display.get('hint'), 'Release: send · 2 taps: cancel')
    assert.match(f.display.get('status'), new RegExp('Recording over ' + label))
    await f.gesture(GESTURE.release)
    await f.gesture(GESTURE.release)
    assert.equal(f.sent(stop).length, 1)
    if (bluetooth) {
      assert.deepEqual(f.microphones, [])
      assert.deepEqual(f.frames, [])
      assert.deepEqual(f.sent(stop)[0], { t: 'bt-stop', turn: 1 })
    } else {
      assert.deepEqual(f.frames, [[1, 0, 2, 0]])
      assert.deepEqual(f.sent(stop)[0], { t: 'stop', frames: 1, talkMs: 1200 })
    }
  })

  test(label + ' speech followed by 12 seconds of silence cannot trigger a countdown or submit', async t => {
    const f = await idle(t)
    await beginHold(f, bluetooth)
    if (bluetooth) for (let i = 0; i < 4; i++) await packet(f)
    else await feed(f, 3500, 500)
    for (let i = 0; i < 120; i++) {
      if (bluetooth) await packet(f, -88)
      else await feed(f, 50, 100)
      assert.doesNotMatch(f.display.get('status'), /Auto-send|Tap to send|interrupted/)
    }
    assert.equal(f.sent(stop).length + f.sent(cancel).length, 0)
    if (bluetooth) assert.ok(f.sent('bt-alive').length > 0)
    else assert.equal(f.frames.length, 125)
    await f.gesture(GESTURE.release)
    assert.equal(f.sent(stop).length, 1)
  })

  test(label + ' interrupted hold cancels, then another hold uses the original source', async t => {
    const f = await idle(t)
    await beginHold(f, bluetooth)
    await f.advance(1100)
    await f.gesture(GESTURE.double)
    await f.gesture(GESTURE.release)
    assert.equal(f.sent(cancel).length, 1)
    assert.equal(f.sent(stop).length, 0)
    assert.equal(f.menuOpen(), false)
    await beginHold(f, bluetooth, 2)
    await f.advance(1100)
    await f.gesture(GESTURE.release)
    assert.equal(f.sent(start).length, 2)
    assert.equal(f.sent(stop).length, 1)
  })

  test(label + ' follow-up after a completed reply stays in that thread and ignores stale input events', async t => {
    const f = await idle(t)
    await beginHold(f, bluetooth)
    await f.advance(1000)
    await f.gesture(GESTURE.release)
    await f.receive({ t: 'transcript', text: 'Question' })
    await f.receive({ t: 'reply', text: 'Answer', done: true, chat: 'thread' })
    await f.advance(250)
    assert.match(f.display.get('body'), /Answer/)
    await beginHold(f, bluetooth, 2)
    await f.receive({ t: 'bt-abort', turn: 1 })
    await f.advance(1200)
    await f.gesture(GESTURE.release)
    assert.equal(f.sent(start)[1].chat, 'thread')
    assert.equal(f.sent(stop).length, 2)
  })

  for (const reason of ['too short', 'at limit', 'suspended timer', 'just before limit', 'page lost', 'socket lost', 'page error']) {
    test(label + ' release behavior with ' + reason, async t => {
      const f = await idle(t)
      await beginHold(f, bluetooth)
      const offset = bluetooth ? 100 : 0
      if (reason === 'at limit') {
        await f.advance(59_999 - offset)
        assert.equal(f.sent(cancel).length + f.sent(stop).length, 0)
        await f.advance(1)
        assert.equal(f.sent(cancel).length, 1)
      } else if (reason === 'suspended timer') f.suspendTimers(61_000)
      else if (reason === 'just before limit') await f.advance(59_999 - offset)
      else if (reason !== 'too short') {
        await f.advance(2000)
        if (reason === 'page lost') await f.receive({ t: 'peer', page: false })
        if (reason === 'socket lost') await f.disconnect()
        if (reason === 'page error') await f.receive({ t: 'status', s: 'error', error: 'page shows another chat' })
      }
      await f.gesture(GESTURE.release)
      assert.equal(f.sent(stop).length, reason === 'just before limit' ? 1 : 0)
      if (['too short', 'at limit', 'suspended timer'].includes(reason)) assert.equal(f.sent(cancel).length, 1)
    })
  }
}
