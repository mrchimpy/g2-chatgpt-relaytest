import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { createContext, Script } from 'node:vm'
import * as layout from '../src/text-layout.ts'

// Run the actual plugin against an in-memory Even bridge and WebSocket. Only
// the SDK import is substituted; startup, message handling, and gestures are
// the production implementation. Node 24 supplies the TypeScript transform.
const source = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
const sdkImport = /import\s*\{([\s\S]*?)\}\s*from\s*['"]@evenrealities\/even_hub_sdk['"]\s*;?/
if (!sdkImport.test(source)) throw new Error('Test harness could not locate the Even SDK import')
const layoutImport = /import\s*\{([^}]+)\}\s*from\s*['"]\.\/text-layout\.ts['"]/
const executable = stripTypeScriptTypes(source.replace(sdkImport, 'const {$1} = sdk\n')
  .replace(layoutImport, 'const {$1} = layout'), { mode: 'transform' })

const GESTURE = {
  tap: 0,
  up: 1,
  down: 2,
  double: 3,
  foregroundEnter: 4,
  foregroundExit: 5,
  abnormalExit: 6,
  systemExit: 7,
  hold: 9,
  release: 10,
}
const HISTORY = { t: 'history', why: 'asked', chat: 'live-chat', title: 'Live chat', turns: [] }
const FRESH_HISTORY = { t: 'history', why: 'new-chat', chat: null, title: 'ChatGPT', turns: [] }
const DISPLAY_KEY = 'chatrelay.display'
const standardStorage = () => new Map([[DISPLAY_KEY, 'standard']])

async function fixture(t, {
  cache = null, startupResult = 0, microphoneResult = true, storage = new Map(),
  rejectExtended = false, rejectCompact = false, readOnlyDisplay = false, localStorage, faceClaw = false,
} = {}) {
  let now = 1000
  let nextTimer = 1
  let lifecycle
  let eventHandler
  let currentPage
  let deferNextStop = false
  let releaseStop = null
  let releaseStart = null
  let deferNextStart = false
  const timers = new Map()
  const document = new EventTarget()
  document.visibilityState = 'visible'
  const traces = []
  const events = []
  const microphones = []
  const messages = []
  const frames = []
  const sockets = []
  const shutdowns = []
  const display = new Map()
  const motion = []
  let rejectFrame = false
  function install(page) {
    const body = page.textObject.find(c => c.containerName === 'body')
    if (body?.content && rejectFrame) {
      rejectFrame = false
      return false
    }
    currentPage = page
    display.clear()
    for (const c of page.textObject) {
      if (c.content) display.set(c.containerName, c.content)
    }
    if (body?.content) motion.push(page)
    return true
  }
  const updates = []
  let releaseUpdate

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
  const rejects = page => rejectCompact && page.textObject.some(c => c.containerName === 'body' && c.height === 260)
  const bridge = {
    async createStartUpPageContainer(page) {
      currentPage = page
      events.push('startup-page')
      if (rejects(page)) return 2
      return startupResult
    },
    async rebuildPageContainer(page) {
      if (rejects(page)) return false
      events.push('rebuild-page')
      return install(page)
    },
    async textContainerUpgrade(update) {
      assert.ok(currentPage.textObject.some(c => c.containerID === update.containerID), 'update requires a visible container')
      updates.push(update)
      display.set(update.containerName, update.content)
      if (releaseUpdate === null) return new Promise(resolve => { releaseUpdate = resolve })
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
    async setLocalStorage(key, value) {
      if (key === DISPLAY_KEY && readOnlyDisplay) return false
      storage.set(key, value)
      return true
    },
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
    MenuContainerProperty: Container,
    MenuItemProperty: Container,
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
      ABNORMAL_EXIT_EVENT: GESTURE.abnormalExit,
      SYSTEM_EXIT_EVENT: GESTURE.systemExit,
    },
  }
  const context = createContext({
    sdk,
    getFaceclawExtensions: faceClaw ? () => ({
      addWindowLifecycleListener(cb) { lifecycle = cb },
      returnToAppSwitcher() {
        events.push('switcher')
        lifecycle?.({ type: 'blurred' })
      },
      async createLayout(page) {
        if (rejectExtended) throw new Error('tall layout unavailable')
        currentPage = page
        events.push('created-tall')
        return true
      },
      async replaceLayout(page) {
        if (rejectExtended) return false
        events.push('replaced-tall')
        return install(page)
      },
    }) : undefined,
    layout,
    localStorage,
    crypto: globalThis.crypto,
    TextEncoder,
    URL,
    location: { href: 'http://plugin.test/' },
    performance: { now: () => now },
    WebSocket: Socket,
    document,
    console: { debug() {}, log(line) { if (String(line).startsWith('[G2Focus]')) traces.push(line) }, warn() {}, error() {} },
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
  const system = async sysEvent => { eventHandler({ sysEvent }); await flush() }
  const gesture = type => system({ eventType: type })
  const select = async index => { eventHandler({ listEvent: { currentSelectItemIndex: index } }); await flush() }
  const ready = async ({ history = HISTORY } = {}) => {
    await open()
    await receive({ t: 'peer', page: true, glasses: true })
    const previousNewChats = messages.filter(message => message.t === 'new-chat').length
    await receive(history)
    if (messages.filter(message => message.t === 'new-chat').length > previousNewChats) await receive(FRESH_HISTORY)
  }
  return {
    events, microphones, frames, shutdowns, sockets, display, updates, traces, motion,
    rejectNextFrame() { rejectFrame = true },
    async browser(type, visibility = 'visible') {
      document.visibilityState = visibility
      document.dispatchEvent(new Event(type))
      await flush()
    },
    async focus(type) { lifecycle?.({ type }); await flush() },
    page: () => currentPage,
    async action(name) {
      const entry = currentPage.menuObject.menuItems.find(i => i.itemName === name)
      assert.ok(entry, 'native relay action: ' + name)
      eventHandler({ menuItemClickEvent: { itemID: entry.itemID } })
      await flush()
    },
    items: () => currentPage.listObject[0].itemContainer.itemName,
    deferUpdate() { releaseUpdate = null },
    async releaseUpdate() { releaseUpdate(true); releaseUpdate = undefined; await flush() },
    sent: type => messages.filter(message => message.t === type),
    open, receive, system, gesture, select, ready, advance,
    suspendTimers(ms) { now += ms },
    async textGesture(type) {
      const targets = currentPage.textObject.filter(c => c.isEventCapture === 1)
      assert.equal(targets.length, 1)
      const { containerID, containerName } = targets[0]
      eventHandler({ textEvent: { containerID, containerName, eventType: type } })
      await flush()
    },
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
  await f.gesture(GESTURE.tap)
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
  const f = await fixture(t, { storage: standardStorage() })
  f.deferMicrophoneStart()
  await f.ready()
  await f.gesture(GESTURE.tap)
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
  await f.gesture(GESTURE.tap)
  await f.advance(240)
  assert.match(f.display.get('status'), /Preparing/)
  await f.receive({ t: 'status', s: 'listening', source: 'BT' })
  await f.advance(240)
  assert.match(f.display.get('status'), /Recording over G2/)
  assert.match(f.display.get('hint'), /Tap: send/)
  assert.ok(f.microphones.filter(x => x.enabled).every(x => x.source === 0))
})

test('local check cannot send browser commands or audio, including stale SDK events', async t => {
  const f = await fixture(t, { storage: standardStorage(), cache: { turns: [{ user: 'cached', reply: 'old' }] } })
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

async function authenticateSocket(f, history = FRESH_HISTORY, perTurn = false) {
  const index = f.sent('bt-proof').length
  await f.open()
  const nonce = (index + 2).toString().repeat(48)
  assert.equal(new URL(f.sockets[0].url).searchParams.get('bt'), '1')
  await f.receive({ t: 'bt-challenge', launch: launch(f), nonce })
  for (let i = 0; f.sent('bt-proof').length === index && i < 150; i++) await new Promise(resolve => setTimeout(resolve, 5))
  const proof = f.sent('bt-proof')[index]
  assert.deepEqual(Object.keys(proof).sort(), ['key', 'proof', 't'])
  const pub = await crypto.subtle.importKey('spki', Buffer.from(proof.key, 'hex'),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, Buffer.from(proof.proof, 'hex'),
    new TextEncoder().encode('g2-bt-v1|' + launch(f) + '|' + nonce)), true)
  await f.receive({ t: 'bt-input', launch: launch(f), perTurn })
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.receive(history)
}

async function authenticated(t, storage = new Map(), history = FRESH_HISTORY, faceClaw = false) {
  const f = await fixture(t, { storage, faceClaw })
  await authenticateSocket(f, history, faceClaw)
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
    await beginRecording(f, false)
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
    assert.equal(f.sent('start').length, 1, 'recovery must stay idle')
    assert.doesNotMatch(f.display.get('status'), /Finishing dictation|Processing|Preparing dictation/)
    // A fresh sync must restore an idle, manually usable conversation.
    await f.gesture(GESTURE.tap)
    assert.deepEqual(f.sent('start').at(-1), { t: 'start', chat: 'resynced-chat' })
    assert.equal(f.sent('start').length, 2)
  })
}

function assertIdle(f) {
  for (const cmd of ['start', 'bt-start', 'stop', 'bt-stop', 'bt-alive']) assert.equal(f.sent(cmd).length, 0, cmd)
  assert.deepEqual(f.microphones, [])
  assert.equal(f.frames.length, 0)
}

async function beginRecording(f, bluetooth, turn = 1) {
  await f.gesture(GESTURE.tap)
  await f.receive({ t: 'status', s: 'listening' })
  if (bluetooth) await packet(f, -30, turn)
}

test('cached history, early taps and duplicate synchronization never arm a microphone', async t => {
  const f = await fixture(t, { storage: standardStorage(), cache: { chat: 'old', title: 'Cached', turns: [{ user: 'old', reply: 'reply' }] } })
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  assert.equal(f.sent('get-history').length, 1)
  await f.gesture(GESTURE.tap)
  await f.receive(HISTORY)
  await f.gesture(GESTURE.release)
  await f.receive(HISTORY)
  await f.receive({ ...FRESH_HISTORY, why: 'asked' })
  await f.gesture(GESTURE.tap)
  await f.receive(FRESH_HISTORY)
  await f.gesture(GESTURE.release)
  await f.receive(FRESH_HISTORY)
  await f.gesture(GESTURE.foregroundEnter)
  await f.gesture(GESTURE.foregroundExit)
  await f.advance(65_000)
  await f.gesture(GESTURE.tap) // ignore stale inputs until the foreground actually returns
  assertIdle(f)
  await f.gesture(GESTURE.foregroundEnter)
  await f.advance(240)
  assert.deepEqual(f.sent('new-chat'), [{ t: 'new-chat' }])
  assertIdle(f)
  assert.match(f.display.get('status'), /New chat/)
  assert.equal(f.display.get('hint'), 'Tap: talk · Swipe: scroll · 2 taps: menu')
  await f.gesture(GESTURE.tap)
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
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('start').length, 1)
})

test('failed HUD creation ignores a tap to start', async t => {
  const f = await fixture(t, { startupResult: 1 })
  await f.ready({ history: FRESH_HISTORY })
  await f.gesture(GESTURE.tap)
  assertIdle(f)
})

test('on a stock host the first double tap opens the menu during initial sync and Exit remains the default', async t => {
  const f = await fixture(t)
  await f.open()
  await f.receive({ t: 'peer', page: true })
  await f.gesture(GESTURE.double)
  assert.ok(f.menuOpen())
  const rebuilds = f.events.filter(e => e === 'rebuild-page').length
  await f.select(undefined)
  assert.equal(f.events.filter(e => e === 'rebuild-page').length, rebuilds, 'Exit skips the chat rebuild')
  await f.receive(HISTORY)
  assert.deepEqual(f.shutdowns, [0])
  assertIdle(f)
})

test('a deliberate selection from Chat history lets a tap continue the selected thread', async t => {
  const f = await fixture(t)
  await f.ready()
  await f.gesture(GESTURE.double)
  await f.select(2)
  assert.equal(f.sent('list-chats').length, 1)
  await f.receive({ t: 'chats', chats: [{ id: 'older', title: 'Past conversation', current: false }] })
  await f.select(0)
  assert.equal(f.sent('open-chat')[0].id, 'older')
  await f.gesture(GESTURE.tap)
  assertIdle(f)
  await f.receive({ ...HISTORY, why: 'open-chat', chat: 'older' })
  await f.gesture(GESTURE.tap)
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
    await f.gesture(GESTURE.tap)
    await f.gesture(GESTURE.release)
    assertIdle(f)
    assert.equal(f.sent('new-chat').length, 1)
    await f.gesture(GESTURE.double)
    await f.select(1)
    assert.equal(f.sent('new-chat').length, 2)
    await f.receive(FRESH_HISTORY)
    assertIdle(f)
    await f.gesture(GESTURE.tap)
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
  await f.gesture(GESTURE.tap)
  await f.receive(HISTORY)
  assertIdle(f)
  assert.equal(f.sent('new-chat').length, 1)
  await f.gesture(GESTURE.tap)
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: 'live-chat' }])
})

test('SDK microphone refusal cancels and does not retry on history events', async t => {
  const f = await fixture(t, { microphoneResult: false })
  await f.ready()
  await f.gesture(GESTURE.tap)
  await f.receive(HISTORY)
  await f.gesture(GESTURE.release)
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('start').length, 1)
  assert.equal(f.sent('stop').length, 0)
})

test('a late SDK start after a premature second tap cannot resurrect a cancelled turn', async t => {
  const f = await fixture(t)
  await f.ready()
  f.deferMicrophoneStart()
  await f.gesture(GESTURE.tap)
  await f.advance(1100)
  await f.gesture(GESTURE.tap)
  await f.releaseMicrophoneStart()
  await f.advance(65000)
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('stop').length, 0)
  assert.equal(f.microphones.at(-1).enabled, false)
})

test('double tap cancels a pending submit while the SDK is shutting down', async t => {
  const f = await fixture(t)
  await f.ready()
  await beginRecording(f, false)
  await f.advance(1100)
  f.deferMicrophoneStop()
  await f.gesture(GESTURE.tap)
  await f.gesture(GESTURE.double)
  await f.releaseMicrophoneStop()
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('stop').length, 0)
})

test('single taps on the text container toggle recording, including an omitted click type', async t => {
  const f = await fixture(t)
  await f.ready()
  await f.textGesture(undefined)
  assert.equal(f.sent('start').length, 1)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(1000)
  await f.textGesture(GESTURE.hold)
  await f.textGesture(GESTURE.release)
  assert.equal(f.sent('stop').length, 0)
  await f.textGesture(GESTURE.tap)
  assert.equal(f.sent('stop').length, 1)
})

test('a tap during deferred G2 shutdown cannot start a second turn or double-submit', async t => {
  const f = await fixture(t)
  await f.ready()
  await beginRecording(f, false)
  await f.advance(1100)
  f.deferMicrophoneStop()
  await f.gesture(GESTURE.tap)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('stop').length, 0)
  await f.releaseMicrophoneStop()
  assert.equal(f.sent('start').length, 1)
  assert.equal(f.sent('stop').length, 1)
  assert.equal(f.sent('cancel').length, 0)
})

test('older companion retry hints use the current tap gesture', async t => {
  const f = await fixture(t)
  await f.ready()
  for (const error of ['No speech detected. Hold to retry.', 'Dictation unavailable. Check the phone and hold to retry.']) {
    await f.receive({ t: 'status', s: 'error', error })
    await f.advance(240)
    assert.match(f.display.get('body'), /tap to retry/i)
    assert.doesNotMatch(f.display.get('status') + f.display.get('body'), /hold/i)
  }
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('start').length, 1)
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
  await f.gesture(GESTURE.tap)
  await f.receive(FRESH_HISTORY)
  await f.gesture(GESTURE.release)
  assertIdle(f)
  await f.gesture(GESTURE.tap)
  assert.deepEqual(f.sent('bt-start'), [{ t: 'bt-start', turn: 1, chat: null }])
})

test('headset loss cancels with no fallback or late release submission', async t => {
  const f = await authenticated(t, standardStorage())
  await beginRecording(f, true)
  await f.advance(1800)
  await f.receive({ t: 'bt-abort', turn: 1 })
  await f.gesture(GESTURE.release)
  await f.advance(200)
  assert.match(f.display.get('hint'), /BT mic lost/)
  assert.equal(f.sent('bt-stop').length, 0)
  assert.deepEqual(f.microphones, [])
})

test('a malformed BT packet cannot make a recording ready to send', async t => {
  const f = await authenticated(t)
  await f.gesture(GESTURE.tap)
  await f.receive({ t: 'status', s: 'listening' })
  await f.receive({ t: 'bt-audio', turn: 1 })
  await f.advance(1000)
  assert.doesNotMatch(f.display.get('status'), /Recording over BT/)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('bt-cancel').length, 1)
  assert.equal(f.sent('bt-stop').length, 0)
})

test('missing BT frames cancel at setup timeout, before a later release', async t => {
  const f = await authenticated(t)
  await f.gesture(GESTURE.tap)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(15_100)
  await f.gesture(GESTURE.release)
  assert.equal(f.sent('bt-cancel').length, 1)
  assert.equal(f.sent('bt-stop').length, 0)
})

test('late BT and diagnostic events cannot switch a G2 turn', async t => {
  const f = await fixture(t)
  await f.ready()
  await beginRecording(f, false)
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
  async function idle(t, storage = new Map()) {
    if (bluetooth) return authenticated(t, storage)
    const f = await fixture(t, { storage })
    await f.ready()
    return f
  }

  test(label + ' stays idle after launch, hold, orphan release and background events', async t => {
    const f = await idle(t, standardStorage())
    await f.gesture(GESTURE.hold)
    await f.gesture(GESTURE.release)
    await f.gesture(GESTURE.foregroundExit)
    await f.gesture(GESTURE.foregroundEnter)
    await f.audio()
    await f.advance(61000)
    assertIdle(f)
    assert.equal(f.display.get('hint'), 'Tap: talk · Swipe: scroll · 2 taps: menu')
  })

  test(label + ' first tap starts, holds and releases do nothing, next tap sends exactly once', async t => {
    const f = await idle(t, standardStorage())
    await f.gesture(GESTURE.tap)
    assert.equal(f.sent(start).length, 1)
    await f.gesture(GESTURE.hold)
    await f.gesture(GESTURE.release)
    await f.receive({ t: 'status', s: 'listening' })
    if (bluetooth) await packet(f)
    await f.audio()
    await f.advance(1200)
    await f.gesture(GESTURE.hold)
    await f.gesture(GESTURE.release)
    assert.equal(f.sent(start).length, 1)
    assert.equal(f.sent(stop).length, 0)
    assert.equal(f.sent(cancel).length, 0)
    assert.equal(f.display.get('hint'), 'Tap: send · 2 taps: cancel')
    assert.match(f.display.get('status'), new RegExp('Recording over ' + label))
    await f.gesture(GESTURE.tap)
    await f.gesture(GESTURE.tap)
    assert.equal(f.sent(stop).length, 1)
    assert.equal(f.sent(start).length, 1)
    if (bluetooth) {
      assert.deepEqual(f.microphones, [])
      assert.deepEqual(f.frames, [])
      assert.deepEqual(f.sent(stop)[0], { t: 'bt-stop', turn: 1 })
    } else {
      assert.deepEqual(f.frames, [[1, 0, 2, 0]])
      assert.deepEqual(f.sent(stop)[0], { t: 'stop', frames: 1, talkMs: 1200 })
    }
  })

  test(label + ' FaceClaw R1 and temple taps omit eventType, double tap cancels without a menu', async t => {
    const f = await idle(t)
    const ringTap = { eventSource: 2, faceclawInputSource: 'ring' }
    const templeTap = { eventSource: 1, faceclawInputSource: 'right-touchpad' }
    await f.system(ringTap)
    await f.receive({ t: 'status', s: 'listening' })
    if (bluetooth) await packet(f)
    await f.advance(1000)
    await f.system({ ...ringTap, eventType: GESTURE.double })
    assert.equal(f.sent(cancel).length, 1)
    assert.equal(f.sent(stop).length, 0)
    assert.equal(f.menuOpen(), false)
    await f.system(templeTap)
    await f.receive({ t: 'status', s: 'listening' })
    if (bluetooth) await packet(f, -30, 2)
    await f.advance(1100)
    await f.system(ringTap)
    assert.equal(f.sent(start).length, 2)
    assert.equal(f.sent(stop).length, 1)
    await f.receive({ t: 'reply', text: 'Writing', done: false })
    await f.system(templeTap)
    assert.equal(f.sent(start).length, 2)
    assert.equal(f.sent(stop).length, 1)
  })

  test(label + ' double tap while preparing discards the turn, including late readiness', async t => {
    const f = await idle(t)
    if (!bluetooth) f.deferMicrophoneStart()
    await f.gesture(GESTURE.tap)
    await f.gesture(GESTURE.double)
    if (bluetooth) await packet(f)
    else await f.releaseMicrophoneStart()
    await f.receive({ t: 'status', s: 'listening' })
    await f.audio()
    await f.advance(61000)
    assert.equal(f.sent(start).length, 1)
    assert.equal(f.sent(cancel).length, 1)
    assert.equal(f.sent(stop).length + f.frames.length, 0)
    assert.equal(f.menuOpen(), false)
    assert.equal(f.microphones.at(-1)?.enabled ?? false, false)
  })

  for (const exit of ['foregroundExit', 'systemExit', 'abnormalExit']) {
    test(label + ' cancels unsent audio on ' + exit + ' and stays idle on return', async t => {
      const f = await idle(t)
      await beginRecording(f, bluetooth)
      await f.advance(1500)
      await f.gesture(GESTURE[exit])
      assert.equal(f.sent(cancel).length, 1)
      await f.gesture(GESTURE.foregroundEnter)
      await f.audio()
      await f.advance(61_000)
      assert.equal(f.sent(start).length, 1)
      assert.equal(f.sent(stop).length + f.frames.length, 0)
      assert.equal(f.microphones.at(-1)?.enabled ?? false, false)
    })
  }

  test(label + ' speech followed by 12 seconds of silence cannot trigger a countdown or submit', async t => {
    const f = await idle(t)
    await beginRecording(f, bluetooth)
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
    await f.gesture(GESTURE.tap)
    assert.equal(f.sent(stop).length, 1)
  })

  test(label + ' double tap cancels, then a fresh tap uses the original source', async t => {
    const f = await idle(t)
    await beginRecording(f, bluetooth)
    await f.advance(1100)
    await f.gesture(GESTURE.double)
    await f.gesture(GESTURE.release)
    assert.equal(f.sent(cancel).length, 1)
    assert.equal(f.sent(stop).length, 0)
    assert.equal(f.menuOpen(), false)
    await beginRecording(f, bluetooth, 2)
    await f.advance(1100)
    await f.gesture(GESTURE.tap)
    assert.equal(f.sent(start).length, 2)
    assert.equal(f.sent(stop).length, 1)
  })

  test(label + ' follow-up after a completed reply stays in that thread and ignores stale input events', async t => {
    const f = await idle(t)
    await beginRecording(f, bluetooth)
    await f.advance(1000)
    await f.gesture(GESTURE.tap)
    await f.receive({ t: 'transcript', text: 'Question' })
    await f.receive({ t: 'reply', text: 'Answer', done: true, chat: 'thread' })
    await f.advance(250)
    assert.match(f.display.get('body'), /Answer/)
    await beginRecording(f, bluetooth, 2)
    await f.receive({ t: 'bt-abort', turn: 1 })
    await f.advance(1200)
    await f.gesture(GESTURE.tap)
    assert.equal(f.sent(start)[1].chat, 'thread')
    assert.equal(f.sent(stop).length, 2)
  })

  for (const reason of ['too short', 'at limit', 'suspended timer', 'just before limit', 'page lost', 'socket lost', 'page error']) {
    test(label + ' submission behavior with ' + reason, async t => {
      const f = await idle(t)
      await beginRecording(f, bluetooth)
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
      // After a timeout or page failure a new tap would be a fresh request.
      if (['at limit', 'page lost', 'socket lost', 'page error'].includes(reason)) await f.gesture(GESTURE.release)
      else await f.gesture(GESTURE.tap)
      assert.equal(f.sent(start).length, 1)
      assert.equal(f.sent(stop).length, reason === 'just before limit' ? 1 : 0)
      if (['too short', 'at limit', 'suspended timer'].includes(reason)) assert.equal(f.sent(cancel).length, 1)
    })
  }
}

// Display profiles run through the production gesture, render, and paging code.
const rowNumbers = (first, last) => Array.from({ length: last - first + 1 }, (_, i) => 'Row ' + (first + i)).join('\n')

async function showRows(f, count) {
  await f.receive({ ...HISTORY, turns: [{ user: '', reply: rowNumbers(1, count), done: true }] })
  await f.advance(240)
}

async function openDisplay(f) {
  await f.gesture(GESTURE.double)
  assert.equal(f.items()[0], 'Exit')
  assert.equal(f.items()[6], 'Display')
  await f.select(6)
  assert.equal(f.page().textObject[0].content, 'Display')
  assert.match(f.page().textObject[1].content, /2 taps: back/)
}

async function chooseDisplay(f, index) {
  await openDisplay(f)
  await f.select(index)
  await f.advance(240)
  assert.ok(!f.menuOpen())
}

async function swipe(f, direction) {
  await f.textGesture(direction)
  await f.advance(240)
}

async function streamAnswer(f, reply, user = 'Question') {
  await beginRecording(f, false)
  await f.advance(1100)
  await f.textGesture(GESTURE.tap)
  await f.receive({ t: 'transcript', text: user })
  await f.receive({ t: 'reply', text: reply, done: false })
  await f.advance(240)
}

for (const compact of [true, false]) {
  const name = compact ? 'Compact A' : 'Standard'
  const rows = compact ? 9 : 8
  test(name + ' reserves space for native bounce and sends only visible rows', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    const page = f.page()
    assert.equal(page.containerTotalNum, compact ? 2 : 3)
    const boxes = Array.from(page.textObject, c => [c.containerName, c.xPosition, c.width, c.yPosition, c.height, c.paddingLength, c.isEventCapture])
    assert.deepEqual(boxes, [
      ['status', 0, 576, 0, 28, 0, 0],
      ['body', 4, 568, 28, compact ? 260 : 232, 0, 1],
      ...(compact ? [] : [['hint', 0, 576, 260, 28, 0, 0]]),
    ])
    assert.ok(page.textObject.every(c => c.content === ''))
    assert.ok(page.textObject.find(c => c.containerName === 'body').height - 27 * rows >= 16)
    await f.ready()
    const row = '한글'.repeat(15) + '한' // 31 glyphs at 18 px each
    await f.receive({ ...HISTORY, turns: [{ user: '', reply: row.repeat(12) }] })
    await f.advance(240)
    assert.equal(f.display.get('body'), Array(compact ? 9 : 8).fill(row).join('\n'))
    assert.equal(f.display.has('hint'), !compact)
    assert.ok(f.updates.every(u => Buffer.byteLength(u.content) < 2048))
    assertIdle(f)
  })

  test(name + ' pages a 17-row answer without repeating a single row', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    await f.ready()
    await showRows(f, 17)
    const pages = compact ? [[1, 9], [10, 17]] : [[1, 8], [9, 16], [17, 17]]
    for (const [i, [first, last]] of pages.entries()) {
      assert.equal(f.display.get('body'), rowNumbers(first, last))
      assert.ok(f.display.get('status').endsWith(`${i + 1}/${pages.length}`))
      await f.textGesture(GESTURE.down)
      await f.advance(180)
    }
    assert.equal(f.display.get('body'), rowNumbers(...pages.at(-1)))
    for (let i = 1; i < pages.length; i++) await f.textGesture(GESTURE.up)
    await f.advance(180)
    assert.equal(f.display.get('body'), rowNumbers(...pages[0]))
  })

  test(name + ' turns 20 rows into three distinct pages and reverses them exactly', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    await f.ready()
    await showRows(f, 20)
    const pages = compact ? [[1, 9], [10, 18], [19, 20]] : [[1, 8], [9, 16], [17, 20]]
    for (const [i, gesture] of [[0, GESTURE.up], [1, GESTURE.down], [2, GESTURE.down],
      [2, GESTURE.down], [1, GESTURE.up], [0, GESTURE.up]]) {
      await swipe(f, gesture)
      assert.equal(f.display.get('body'), rowNumbers(...pages[i]))
      assert.ok(f.display.get('status').endsWith(` ${i < 2 ? '↓' : ''}${i + 1}/3`))
    }
    assertIdle(f)
  })

  test(name + ' preserves the new question boundary across history, swipes and menu jumps', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    await f.ready()
    await f.receive({ ...HISTORY, turns: [
      { user: '', reply: rowNumbers(1, rows + 3) },
      { user: 'Second question', reply: rowNumbers(101, 100 + rows) },
    ] })
    await f.advance(240)
    const latest = '› Second question\n' + rowNumbers(101, 99 + rows)
    assert.equal(f.display.get('body'), latest)
    assert.match(f.display.get('status'), /↓3\/4$/)
    await swipe(f, GESTURE.down)
    assert.equal(f.display.get('body'), 'Row ' + (100 + rows))
    assert.match(f.display.get('status'), /4\/4$/)
    await swipe(f, GESTURE.up)
    assert.equal(f.display.get('body'), latest)
    await swipe(f, GESTURE.up)
    assert.equal(f.display.get('body'), rowNumbers(4, rows + 3))
    await swipe(f, GESTURE.up)
    assert.equal(f.display.get('body'), rowNumbers(1, 3))
    await swipe(f, GESTURE.down)
    await swipe(f, GESTURE.down)
    assert.equal(f.display.get('body'), latest)
    await f.gesture(GESTURE.double)
    await f.select(5) // Go to beginning
    await f.advance(240)
    assert.equal(f.display.get('body'), rowNumbers(1, rows))
    assert.match(f.display.get('status'), /↓1\/3$/)
    await f.gesture(GESTURE.double)
    await f.select(4) // Jump to latest turn
    await f.advance(240)
    assert.equal(f.display.get('body'), latest)
    assert.match(f.display.get('status'), /↓3\/4$/)
    assertIdle(f)
  })

  test(name + ' keeps page three through completion, deferred navigation and repeat history', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    await f.ready({ history: FRESH_HISTORY })
    await streamAnswer(f, rowNumbers(1, rows * 3))
    await swipe(f, GESTURE.down)
    await swipe(f, GESTURE.down)
    const third = rowNumbers(rows * 2, rows * 3 - 1)
    assert.equal(f.display.get('body'), third)
    const before = f.updates.length
    const reply = rowNumbers(1, rows * 4 - 1)
    await f.receive({ t: 'reply', done: true, text: reply, chat: HISTORY.chat })
    await f.receive({ t: 'status', s: 'idle', why: 'reply complete' })
    await f.advance(600)
    assert.equal(f.display.get('body'), third)
    for (const why of ['navigated', 'asked', 'glasses connected']) {
      await f.receive({ ...HISTORY, why, turns: [{ user: 'Question', reply }] })
      await f.advance(240)
      assert.equal(f.display.get('body'), third, why)
      assert.match(f.display.get('status'), /3\/4$/)
    }
    assert.ok(!f.updates.slice(before).some(u => u.containerName === 'body'))
    await swipe(f, GESTURE.down)
    assert.equal(f.display.get('body'), rowNumbers(rows * 3, rows * 4 - 1))
    await swipe(f, GESTURE.up)
    assert.equal(f.display.get('body'), third)
    await f.gesture(GESTURE.double)
    await f.select(4) // Jump to latest turn still works.
    await f.advance(240)
    assert.match(f.display.get('body'), /^› Question/)
    assert.equal(f.sent('stop').length, 1)
    assert.equal(f.sent('start').length, 1)
  })

  test(name + ' keeps the last swipe when history assigns the first chat ID before repaint', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    await f.ready({ history: FRESH_HISTORY })
    const reply = rowNumbers(1, rows * 3)
    await streamAnswer(f, reply)
    await swipe(f, GESTURE.down)
    await f.textGesture(GESTURE.down)
    await f.receive({ t: 'reply', done: true, text: reply, chat: null })
    await f.receive({ ...HISTORY, why: 'navigated', turns: [{ user: 'Question', reply }] })
    await f.advance(480)
    assert.equal(f.display.get('body'), rowNumbers(rows * 2, rows * 3 - 1))
    await beginRecording(f, false)
    assert.equal(f.sent('start').at(-1).chat, HISTORY.chat)
  })

  test(name + ' keeps the follow-up page as the companion drops its oldest history turn', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    await f.ready()
    const earlier = Array.from({ length: 30 }, (_, i) => ({ user: 'Old ' + i, reply: 'Prior answer' }))
    await f.receive({ ...HISTORY, why: 'open-chat', turns: earlier })
    await f.advance(240)
    const reply = rowNumbers(1, 3 * rows)
    await streamAnswer(f, reply)
    await swipe(f, GESTURE.down)
    const second = rowNumbers(rows, 2 * rows - 1)
    assert.equal(f.display.get('body'), second)
    await f.receive({ t: 'reply', done: true, text: reply, chat: HISTORY.chat })
    await f.receive({ ...HISTORY, turns: [...earlier.slice(1), { user: 'Question', reply }] })
    await f.advance(240)
    assert.equal(f.display.get('body'), second)
    await swipe(f, GESTURE.up)
    assert.equal(f.display.get('body'), '› Question\n' + rowNumbers(1, rows - 1))
    await swipe(f, GESTURE.down)
    assert.equal(f.display.get('body'), second)
  })

  test(name + ' follows a moved row, accepts history corrections and clamps to the last page', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    await f.ready({ history: FRESH_HISTORY })
    await streamAnswer(f, rowNumbers(1, 4 * rows))
    await swipe(f, GESTURE.down)
    await swipe(f, GESTURE.down)
    const third = f.display.get('body')
    const final = 'Heading\n' + rowNumbers(1, 4 * rows)
    await f.receive({ t: 'reply', done: true, text: final, chat: HISTORY.chat })
    await f.advance(240)
    assert.equal(f.display.get('body'), third)
    await f.receive({ ...HISTORY, turns: [{ user: 'Question', reply: rowNumbers(1, 4 * rows) }] })
    await f.advance(240)
    assert.equal(f.display.get('body'), third)
    await f.receive({ ...HISTORY, turns: [{ user: 'Question', reply: rowNumbers(1, rows + 1) }] })
    await f.advance(240)
    assert.equal(f.display.get('body'), rowNumbers(rows, rows + 1))
    assert.match(f.display.get('status'), /2\/2$/)
  })

  test(name + ' handles a different thread, question or explicit selection as navigation', async t => {
    for (const change of [{ chat: 'other' }, { user: 'New question' }, { why: 'open-chat' }]) {
      const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
      await f.ready({ history: FRESH_HISTORY })
      const reply = rowNumbers(1, rows * 3)
      await streamAnswer(f, reply)
      await swipe(f, GESTURE.down)
      await f.receive({ t: 'reply', done: true, text: reply, chat: HISTORY.chat })
      const user = change.user ?? 'Question'
      await f.receive({ ...HISTORY, ...change, turns: [{ user, reply }] })
      await f.advance(240)
      assert.equal(f.display.get('body'), '› ' + user + '\n' + rowNumbers(1, rows - 1))
    }
  })

  test(name + ' preserves a swipe back to the preceding answer, then starts a new question normally', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    await f.ready()
    const first = { user: 'First', reply: rowNumbers(1, rows * 2 - 1) }
    await f.receive({ ...HISTORY, why: 'open-chat', turns: [first] })
    await f.advance(240)
    const reply = rowNumbers(101, 100 + 3 * rows)
    await streamAnswer(f, reply)
    await swipe(f, GESTURE.up)
    const old = rowNumbers(rows, 2 * rows - 1)
    assert.equal(f.display.get('body'), old)
    await f.receive({ t: 'reply', done: true, text: reply, chat: HISTORY.chat })
    const turns = [first, { user: 'Question', reply }]
    await f.receive({ ...HISTORY, turns })
    await f.advance(240)
    assert.equal(f.display.get('body'), old)
    await swipe(f, GESTURE.down)
    assert.match(f.display.get('body'), /^› Question/)
    await swipe(f, GESTURE.down)
    await f.receive({ ...HISTORY, turns: [...turns, { user: 'Question', reply: 'A different turn' }] })
    await f.advance(240)
    assert.equal(f.display.get('body'), '› Question\nA different turn')
  })

  test(name + ' keeps a page chosen while the display menu is up through a history update', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    await f.ready({ history: FRESH_HISTORY })
    const reply = rowNumbers(1, rows * 4)
    await streamAnswer(f, reply)
    await swipe(f, GESTURE.down)
    const body = f.display.get('body')
    await openDisplay(f)
    await f.receive({ t: 'reply', done: true, text: reply, chat: HISTORY.chat })
    await f.receive({ ...HISTORY, why: 'navigated', turns: [{ user: 'Question', reply }] })
    await f.advance(240)
    assert.ok(f.menuOpen())
    await f.select(compact ? 1 : 0)
    await f.advance(240)
    assert.equal(f.display.get('body'), body)
  })

  test(name + ' holds a streamed page still as the answer grows, then clamps after a correction', async t => {
    const f = await fixture(t, { storage: compact ? new Map() : standardStorage() })
    await f.ready()
    await showRows(f, rows)
    await beginRecording(f, false)
    await f.advance(1200)
    await f.textGesture(GESTURE.tap)
    await f.receive({ t: 'transcript', text: 'Follow-up' })
    await f.receive({ t: 'reply', text: rowNumbers(1, rows), done: false })
    await f.advance(240)
    const first = '› Follow-up\n' + rowNumbers(1, rows - 1)
    assert.equal(f.display.get('body'), first)
    await swipe(f, GESTURE.down)
    assert.equal(f.display.get('body'), 'Row ' + rows)
    await f.receive({ t: 'reply', text: rowNumbers(1, rows * 2 + 1), done: false })
    await f.advance(240)
    assert.equal(f.display.get('body'), rowNumbers(rows, rows * 2 - 1))
    assert.match(f.display.get('status'), /↓3\/4$/)
    await swipe(f, GESTURE.down)
    assert.equal(f.display.get('body'), rowNumbers(rows * 2, rows * 2 + 1))
    await f.receive({ t: 'reply', text: rowNumbers(1, rows - 1), done: true })
    await f.advance(240)
    assert.equal(f.display.get('body'), first)
    assert.match(f.display.get('status'), /2\/2$/)
    await swipe(f, GESTURE.up)
    assert.equal(f.display.get('body'), rowNumbers(1, rows))
    await swipe(f, GESTURE.down)
    assert.equal(f.display.get('body'), first)
  })
}

test('Display remembers the selection across launches and Back leaves the previous choice intact', async t => {
  const storage = new Map()
  const f = await fixture(t, { storage })
  await f.ready()
  await openDisplay(f)
  assert.deepEqual(Array.from(f.items()), ['Standard (8 lines)', '● Compact A (9 lines)', 'Back'])
  await f.gesture(GESTURE.double)
  assert.equal(f.items()[0], 'Exit')
  await f.select(6)
  await f.select(2)
  assert.equal(f.items()[6], 'Display')
  await f.gesture(GESTURE.double)
  assert.ok(!f.menuOpen())
  assert.equal(storage.has(DISPLAY_KEY), false)
  await chooseDisplay(f, undefined) // the first item has no index on some firmware
  assert.equal(storage.get(DISPLAY_KEY), 'standard')
  assertIdle(f)
  const next = await fixture(t, { storage })
  assert.equal(next.page().containerTotalNum, 3)
  await next.ready()
  await openDisplay(next)
  assert.match(next.items()[0], /^● Standard/)
  await next.select(1)
  assert.equal(storage.get(DISPLAY_KEY), 'compact')
  assert.equal((await fixture(t, { storage })).page().containerTotalNum, 2)
  assertIdle(next)
})

test('a borderline line breaks at the same word after switching layouts in place', async t => {
  const f = await fixture(t)
  await f.ready()
  const wide = 'W'.repeat(30)
  const sentence = 'The glasses can display this sentence comfortably on two lines.'
  const reply = [sentence, wide + ' computer', rowNumbers(4, 13)].join('\n')
  await f.receive({ ...HISTORY, turns: [{ user: '', reply }] })
  await f.advance(240)
  const first = f.display.get('body')
  assert.equal(first, [sentence, wide, 'computer', rowNumbers(4, 9)].join('\n'))
  await chooseDisplay(f, 0)
  assert.equal(f.display.get('body'), first.split('\n').slice(0, 8).join('\n'))
  await chooseDisplay(f, 1)
  assert.equal(f.display.get('body'), first)
  assert.ok(f.updates.every(u => u.containerName !== 'gestures'))
  assertIdle(f)
})

test('an overwide ninth row continues on the very next swipe and returns on one swipe', async t => {
  const f = await fixture(t)
  await f.ready()
  const digits = '0'.repeat(48)
  const reply = [rowNumbers(1, 8), digits, rowNumbers(11, 17)].join('\n')
  await f.receive({ ...HISTORY, turns: [{ user: '', reply }] })
  await f.advance(240)
  const first = f.display.get('body')
  assert.equal(first, rowNumbers(1, 8) + '\n' + digits.slice(0, 46))
  await f.textGesture(GESTURE.down)
  await f.advance(240)
  assert.equal(f.display.get('body'), ['00', rowNumbers(11, 17)].join('\n'))
  await f.textGesture(GESTURE.up)
  await f.advance(240)
  assert.equal(f.display.get('body'), first)
})

test('the cached live turn reflows as the transcript and streamed reply change', async t => {
  const f = await fixture(t)
  await f.ready()
  await beginRecording(f, false)
  await f.advance(1050)
  await f.textGesture(GESTURE.tap)
  const wide = 'W'.repeat(30)
  await f.receive({ t: 'transcript', text: 'Question' })
  await f.receive({ t: 'reply', text: wide + ' com', done: false })
  await f.advance(240)
  assert.equal(f.display.get('body'), '› Question\n' + wide + ' com')
  await f.receive({ t: 'transcript', text: 'Corrected question' })
  await f.receive({ t: 'reply', text: wide + ' computer', done: false })
  await f.advance(240)
  assert.equal(f.display.get('body'), '› Corrected question\n' + wide + '\ncomputer')
  await f.receive({ t: 'reply', text: wide + ' computer screen', done: true })
  await f.advance(240)
  assert.equal(f.display.get('body'), '› Corrected question\n' + wide + '\ncomputer screen')
})

test('menu lists capture selections, then hand swipes back to the body in both modes', async t => {
  const f = await fixture(t)
  await f.ready()
  await showRows(f, 20)
  for (const choice of [0, 1]) {
    await openDisplay(f)
    assert.equal(f.page().listObject[0].isEventCapture, 1)
    assert.ok(f.page().textObject.every(c => !c.isEventCapture))
    await f.select(choice)
    await f.advance(240)
    assert.deepEqual(Array.from(f.page().textObject.filter(c => c.isEventCapture), c => c.containerName), ['body'])
    await swipe(f, GESTURE.down)
    assert.equal(f.display.get('body'), choice ? rowNumbers(10, 18) : rowNumbers(9, 16))
    await swipe(f, GESTURE.up)
  }
  assertIdle(f)
})

test('changing layout preserves the top row mid-answer and retains the end on the last screen', async t => {
  const f = await fixture(t)
  await f.ready()
  await showRows(f, 26)
  await f.gesture(GESTURE.down)
  await chooseDisplay(f, 0)
  assert.equal(f.display.get('body'), rowNumbers(10, 17))
  await chooseDisplay(f, 1)
  assert.equal(f.display.get('body'), rowNumbers(10, 18))
  assert.equal(f.display.has('hint'), false)
  await f.gesture(GESTURE.down)
  await f.gesture(GESTURE.down)
  await chooseDisplay(f, 0)
  assert.equal(f.display.get('body'), rowNumbers(25, 26))
  await chooseDisplay(f, 1)
  assert.equal(f.display.get('body'), rowNumbers(19, 26))
  assert.equal(f.sent('get-history').length, 1)
  assert.equal(f.sent('new-chat').length, 1)
  assertIdle(f)
})

test('Compact A surfaces connection, fresh chat, error, and timed notices with no footer', async t => {
  const f = await fixture(t)
  await f.open()
  await f.receive({ t: 'peer', page: true })
  await f.advance(240)
  assert.match(f.display.get('status'), /Loading chat/)
  await f.receive(HISTORY)
  await f.advance(240)
  assert.match(f.display.get('status'), /Opening new chat/)
  await f.receive({ t: 'status', s: 'error', error: 'new chat did not open' })
  await f.advance(240)
  assert.match(f.display.get('status'), /Menu > New chat/)
  assert.match(f.display.get('body'), /New chat did not open/)
  await f.gesture(GESTURE.double)
  await f.select(1)
  await f.receive(FRESH_HISTORY)
  await f.advance(240)
  assert.match(f.display.get('status'), /Tap: talk/)
  await f.receive({ t: 'chats', chats: [] })
  await f.advance(240)
  assert.equal(f.display.get('status'), 'No chats in sidebar')
  await f.advance(2800)
  assert.match(f.display.get('status'), /New chat/)
  await f.receive({ t: 'status', s: 'error', error: 'transcript empty' })
  await f.advance(240)
  assert.match(f.display.get('status'), /Error/)
  assert.match(f.display.get('body'), /Empty transcript/)
  await f.receive({ t: 'peer', page: false })
  await f.advance(240)
  assert.match(f.display.get('status'), /not ready/)
  await f.disconnect()
  await f.advance(240)
  assert.match(f.display.get('status'), /offline/)
  assert.ok(f.updates.every(u => u.containerName !== 'hint'))
})

test('rejected Compact layouts fall back to Standard without arming a microphone or saving a rejected choice', async t => {
  const storage = new Map()
  const f = await fixture(t, { storage, rejectCompact: true })
  assert.equal(f.page().containerTotalNum, 3)
  assert.equal(f.events.filter(e => e === 'startup-page').length, 2)
  await f.ready()
  await chooseDisplay(f, 1)
  assert.equal(f.page().containerTotalNum, 3)
  assert.match(f.display.get('hint'), /Using Standard/)
  assert.equal(storage.has(DISPLAY_KEY), false)
  assertIdle(f)
})

test('unavailable preference storage leaves the selected layout usable', async t => {
  const f = await fixture(t, { readOnlyDisplay: true })
  await f.ready()
  await chooseDisplay(f, 0)
  assert.match(f.display.get('hint'), /session only/)
  await showRows(f, 10)
  assert.equal(f.display.get('body'), rowNumbers(1, 8))
})

test('a WebView restart with an empty SDK store retains only the layout in origin storage', async t => {
  const local = new Map()
  const localStorage = { getItem: key => local.get(key) ?? null, setItem: (k, v) => local.set(k, v) }
  const f = await fixture(t, { localStorage, readOnlyDisplay: true })
  await f.ready()
  await showRows(f, 12)
  await chooseDisplay(f, 0)
  assert.deepEqual([...local], [[DISPLAY_KEY, 'standard']])
  assert.doesNotMatch(f.display.get('hint'), /session only/)
  const again = await fixture(t, { localStorage })
  assert.equal(again.page().containerTotalNum, 3)
  await again.ready()
  await chooseDisplay(again, 1)
  assert.deepEqual([...local], [[DISPLAY_KEY, 'compact']])
  assert.equal((await fixture(t, { localStorage })).page().containerTotalNum, 2)
})

test('an outstanding BLE write cannot send an old status or hint to the replacement menu', async t => {
  const f = await fixture(t, { storage: standardStorage() })
  await f.ready()
  await f.advance(240)
  f.deferUpdate()
  await showRows(f, 17)
  const count = f.updates.length
  await openDisplay(f)
  await f.releaseUpdate()
  await f.advance(240)
  assert.equal(f.updates.length, count)
  await f.select(1)
  await f.advance(240)
  assert.equal(f.display.get('body'), rowNumbers(1, 9))
  assert.equal(f.display.has('hint'), false)
})

for (const bluetooth of [false, true]) {
  const label = bluetooth ? 'BT' : 'G2'
  test(`Compact A shows ${label} recording and handles cancel, tap to send, streaming, and a menu switch`, async t => {
    const f = bluetooth ? await authenticated(t) : await fixture(t)
    if (!bluetooth) await f.ready()
    await beginRecording(f, bluetooth)
    await f.advance(1000)
    assert.match(f.display.get('status'), new RegExp('Recording over ' + label))
    assert.equal(f.display.get('body'), 'Tap: send · 2 taps: cancel')
    await f.gesture(GESTURE.double)
    await f.gesture(GESTURE.release)
    assert.equal(f.sent(bluetooth ? 'bt-cancel' : 'cancel').length, 1)
    assert.equal(f.sent(bluetooth ? 'bt-stop' : 'stop').length, 0)
    await beginRecording(f, bluetooth, 2)
    await f.advance(1200)
    await f.gesture(GESTURE.tap)
    assert.equal(f.sent(bluetooth ? 'bt-stop' : 'stop').length, 1)
    await f.receive({ t: 'transcript', text: 'Test' })
    await f.receive({ t: 'reply', text: rowNumbers(1, 11), done: false })
    await f.advance(240)
    assert.match(f.display.get('status'), /Replying/)
    assert.equal(f.display.get('body'), '› Test\n' + rowNumbers(1, 8))
    await openDisplay(f)
    const count = f.updates.length
    await f.receive({ t: 'reply', text: rowNumbers(1, 16), done: true, chat: 'test' })
    await f.advance(240)
    assert.equal(f.updates.length, count)
    await f.select(1)
    await f.advance(240)
    assert.match(f.display.get('status'), /done/)
    assert.equal(f.display.get('body'), '› Test\n' + rowNumbers(1, 8))
    await f.gesture(GESTURE.down)
    await f.advance(240)
    assert.equal(f.display.get('body'), rowNumbers(9, 16))
    assert.ok(f.updates.every(u => u.containerName !== 'hint'))
  })
}

async function refocus(f) {
  const count = f.sent('ping').length
  await f.focus('focused')
  assert.equal(f.sent('ping').length, count + 1)
  await f.receive({ t: 'pong', ts: f.sent('ping').at(-1).ts })
}

test('FaceClaw switcher without foreground exit discards only unsent audio and redraws past a stalled write', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await f.advance(320)
  f.deferUpdate()
  await f.gesture(GESTURE.tap)
  await f.advance(240)
  await f.focus('blurred')
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('start').length, 1)
  assert.equal(f.microphones.at(-1).enabled, false)
  await refocus(f)
  await f.advance(240)
  assert.match(f.display.get('status'), /Tap: talk/)
  await beginRecording(f, false)
  await f.releaseUpdate()
  await f.advance(1200)
  assert.match(f.display.get('status'), /Recording over G2/)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('stop').length, 1)
  assert.equal(f.sockets.length, 1)
  assert.equal(f.sent('new-chat').length, 0)
})

test('FaceClaw duplicate visibility and foreground events cancel BT once and preserve the next submitted reply', async t => {
  const f = await authenticated(t, new Map(), FRESH_HISTORY, true)
  await beginRecording(f, true)
  await f.focus('hidden')
  await f.focus('blurred')
  await f.gesture(GESTURE.foregroundExit)
  await f.focus('visible')
  await f.gesture(GESTURE.foregroundEnter)
  await refocus(f)
  await f.focus('focused')
  assert.equal(f.sent('bt-cancel').length, 1)
  assert.equal(f.sent('ping').length, 1)
  await beginRecording(f, true, 2)
  await f.advance(1050)
  await f.gesture(GESTURE.tap)
  await f.focus('blurred')
  await f.receive({ t: 'transcript', text: 'Question' })
  await f.receive({ t: 'reply', text: 'First words', done: false })
  await refocus(f)
  await f.advance(240)
  assert.match(f.display.get('body'), /First words/)
  await f.focus('blurred')
  await f.receive({ t: 'reply', text: 'First words and last words', done: true, chat: 'thread' })
  await refocus(f)
  await f.advance(240)
  assert.match(f.display.get('body'), /last words/)
  assert.equal(f.sent('bt-cancel').length, 1)
  assert.equal(f.sent('bt-stop').length, 1)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('bt-start').at(-1).chat, 'thread')
  assert.equal(f.sent('new-chat').length + f.sent('reload').length, 0)
})

test('an unanswered FaceClaw focus probe replaces only the stale socket and signs the resume again', async t => {
  const f = await authenticated(t, new Map(), FRESH_HISTORY, true)
  const id = launch(f)
  await f.focus('blurred')
  await f.focus('focused')
  await f.receive({ t: 'pong', ts: -1 })
  await f.advance(2500)
  assert.equal(f.sockets.length, 2)
  assert.equal(launch(f), id)
  assert.match(f.sockets.at(-1).url, /resume=1$/)
  await authenticateSocket(f, HISTORY, true)
  assert.equal(f.sent('bt-proof')[0].key, f.sent('bt-proof')[1].key)
  assert.equal(f.sent('new-chat').length + f.sent('bt-start').length, 0)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('bt-start').at(-1).chat, HISTORY.chat)
  assert.equal(f.microphones.length, 0)
})

test('a reconnected socket cannot inherit Bluetooth from the old socket', async t => {
  const f = await authenticated(t)
  await f.disconnect()
  await f.advance(1000)
  await f.ready({ history: FRESH_HISTORY })
  f.sockets[0].receive({ t: 'bt-input', launch: launch(f) })
  await beginRecording(f, false)
  assert.equal(f.sent('start').length, 1)
  assert.equal(f.sent('bt-start').length, 0)
})

test('FaceClaw fallback is scoped to one requested turn and can use newly connected buds next time', async t => {
  const f = await authenticated(t, new Map(), FRESH_HISTORY, true)
  assert.equal(new URL(f.sockets[0].url).searchParams.get('route'), 'turn')
  const fallback = turn => f.receive({ t: 'bt-fallback', turn })
  await f.gesture(GESTURE.tap)
  await f.gesture(GESTURE.double)
  await fallback(1)
  assert.equal(f.microphones.length, 0)
  await f.gesture(GESTURE.tap)
  await fallback(1)
  await fallback(2)
  await fallback(2)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(1250)
  assert.equal(f.sent('start').length, 1)
  assert.match(f.display.get('status'), /Recording over G2/)
  await f.gesture(GESTURE.double)
  await beginRecording(f, true, 3)
  await fallback(3)
  await f.advance(1000)
  assert.match(f.display.get('status'), /Recording over BT/)
  assert.equal(f.microphones.filter(call => call.enabled).length, 1)
  assert.equal(f.sent('bt-start').length, 3)
  assert.equal(f.sent('cancel').length, 1)
})

for (const stalled of ['start', 'page', 'stop']) {
  test('G2 recovers when ' + stalled + ' never acknowledges, with no submission or automatic retry', async t => {
    const f = await fixture(t)
    await f.ready({ history: FRESH_HISTORY })
    if (stalled === 'start') f.deferMicrophoneStart()
    await f.gesture(GESTURE.tap)
    if (stalled !== 'page') await f.receive({ t: 'status', s: 'listening' })
    if (stalled === 'stop') {
      await f.advance(1000)
      f.deferMicrophoneStop()
      await f.gesture(GESTURE.tap)
    }
    await f.advance(16_000)
    assert.equal(f.sent('cancel').length, 1)
    assert.equal(f.sent('stop').length, 0)
    assert.equal(f.sent('start').length, 1)
    assert.doesNotMatch(f.display.get('status'), /Preparing|Recording/)
    await beginRecording(f, false)
    if (stalled === 'start') await f.releaseMicrophoneStart()
    if (stalled === 'stop') await f.releaseMicrophoneStop()
    await f.advance(1000)
    assert.equal(f.microphones.at(-1).enabled, true)
    assert.match(f.display.get('status'), /Recording over G2/)
    await f.gesture(GESTURE.tap)
    assert.equal(f.sent('stop').length, 1)
  })
}

test('idle switcher return accepts an immediate tap in the same chat before the pong', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await f.receive({ ...HISTORY, turns: [{ user: 'First', reply: 'Answer' }] })
  await f.focus('blurred')
  await f.focus('focused')
  await beginRecording(f, false)
  await f.advance(2600)
  assert.equal(f.sent('ping').length, 1)
  assert.equal(f.sockets.length, 1)
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: HISTORY.chat }])
  assert.match(f.display.get('status'), /Recording over G2/)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('stop').length, 1)
})

test('focus loss cancels a stalled preparation, ignores late readiness and never submits a stale turn', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  f.deferMicrophoneStart()
  f.deferMicrophoneStop()
  await f.gesture(GESTURE.tap)
  await f.focus('blurred')
  await refocus(f)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(240)
  assert.match(f.display.get('status'), /Tap: talk/)
  assert.equal(f.sent('cancel').length, 1)
  await beginRecording(f, false)
  await f.releaseMicrophoneStart()
  await f.releaseMicrophoneStop()
  await f.advance(1200)
  assert.match(f.display.get('status'), /Recording over G2/)
  assert.equal(f.sent('stop').length, 0)
  assert.equal(f.microphones.at(-1).enabled, true)
})

test('returning to a finished reply keeps the page that was visible while it streamed', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  const text = rowNumbers(1, 35)
  await streamAnswer(f, text)
  await swipe(f, GESTURE.down)
  await swipe(f, GESTURE.down)
  const page = f.display.get('body')
  await f.focus('blurred')
  await f.receive({ t: 'reply', text, done: true, chat: 'test' })
  await refocus(f)
  await f.advance(500)
  assert.equal(f.display.get('body'), page)
  assert.match(f.display.get('status'), /done/)
  assert.equal(f.sent('new-chat').length, 0)
  assert.equal(f.sent('cancel').length, 0)
})

test('BT tap 1958 ms after focus gets time to start even with a delayed pong', async t => {
  const f = await authenticated(t, new Map(), FRESH_HISTORY, true)
  await f.receive({ ...HISTORY, turns: [{ user: 'First', reply: 'Answer' }, { user: 'Second', reply: 'More' }] })
  await f.focus('blurred')
  await f.advance(60_178)
  await f.focus('focused')
  await f.advance(1958)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('bt-start')[0].chat, HISTORY.chat)
  await f.advance(43)
  assert.equal(f.sent('bt-cancel').length, 0)
  assert.equal(f.sockets.length, 1)
  await f.advance(235)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(594)
  await packet(f) // 972 ms from tap to first verified input
  await f.advance(2200)
  assert.match(f.display.get('status'), /Recording over BT/)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('bt-stop').length, 1)
  assert.equal(f.sent('bt-cancel').length, 0)
  assert.equal(f.sockets.length, 1)
})

test('a late G2 fallback can arrive after the original focus deadline', async t => {
  const f = await authenticated(t, new Map(), FRESH_HISTORY, true)
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(1999)
  await f.gesture(GESTURE.tap)
  await f.advance(1100)
  await f.receive({ t: 'bt-fallback', turn: 1 })
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(2600)
  assert.match(f.display.get('status'), /Recording over G2/)
  assert.equal(f.sockets.length, 1)
  await f.gesture(GESTURE.double)
  assert.equal(f.sent('cancel').length, 1)
  assert.equal(f.sent('bt-cancel').length + f.sent('stop').length, 0)
})

test('a second blur cancels immediately and the old probe cannot stop a newer BT turn', async t => {
  const f = await authenticated(t, new Map(), FRESH_HISTORY, true)
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(1958)
  await f.gesture(GESTURE.tap)
  await f.focus('blurred')
  assert.equal(f.sent('bt-cancel').length, 1)
  await refocus(f)
  await beginRecording(f, true, 2)
  await f.advance(3200)
  assert.equal(f.sockets.length, 1)
  assert.match(f.display.get('status'), /Recording over BT/)
  await f.gesture(GESTURE.double)
  assert.equal(f.sent('bt-cancel').length, 2)
  assert.equal(f.sent('bt-stop').length, 0)
})

test('switcher trace: an immediate tap and a silent replacement cannot drop the chat or replay a recording', async t => {
  const f = await authenticated(t, new Map(), FRESH_HISTORY, true)
  const original = f.sockets[0]
  const session = launch(f)
  const history = { ...HISTORY, turns: [{ user: 'First', reply: 'Answer' }, { user: 'Follow up', reply: 'More' }] }
  await f.receive(history)
  await f.advance(240)
  await f.focus('blurred')
  await f.focus('hidden')
  await f.advance(47_000)
  await f.focus('visible')
  await f.focus('focused')
  await f.advance(844)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('bt-start').length, 1)
  // Android received bt-start but neither its pong nor its fallback reached us.
  await f.advance(2999)
  assert.equal(f.sockets.length, 1)
  assert.equal(f.sent('bt-cancel').length, 0)
  await f.advance(1)
  assert.equal(f.sockets.length, 2)
  assert.equal(f.sent('bt-cancel').length, 1)
  assert.equal(original.readyState, 1)
  // Even the replacement's onopen and incoming messages fail to fire.
  await f.advance(5300)
  assert.equal(f.sockets[1].readyState, 3)
  assert.equal(original.readyState, 1)
  assert.match(f.display.get('body'), /More/)
  assert.match(f.display.get('status'), /Tap to retry/)
  assert.equal(f.sent('new-chat').length + f.sent('reload').length, 0)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sockets.length, 3)
  assert.equal(launch(f), session)
  assert.equal(f.sent('bt-start').length, 1)
  await authenticateSocket(f, history, true)
  assert.equal(original.readyState, 3)
  assert.equal(f.sent('get-history').length, 2)
  assert.equal(f.sent('bt-stop').length + f.sent('stop').length, 0)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('bt-start').length, 2)
  assert.equal(f.sent('bt-start').at(-1).chat, HISTORY.chat)
})

test('the idle sample cannot cancel a focus check, reconnect or start audio', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await f.browser('visibilitychange', 'hidden')
  await f.advance(70_000)
  const [sample] = f.sent('ping')
  assert.deepEqual(sample, { t: 'ping', ts: 'idle-check' })
  await f.advance(8000)
  assert.equal(f.sockets.length, 1)
  assert.equal(f.sent('get-history').length, 1)
  await f.focus('blurred')
  await f.focus('focused')
  await f.receive({ t: 'pong', ts: sample.ts })
  await f.advance(2000)
  assert.equal(f.sockets.length, 2)
  assertIdle(f)
  assert.match(f.traces.join('\n'), /idle pong ms=8000/)
})

test('idle check is once per launch, absent on stock and skipped during dictation', async t => {
  for (const mode of ['stock', 'recording', 'idle']) {
    const f = await fixture(t, { faceClaw: mode !== 'stock' })
    await f.ready({ history: FRESH_HISTORY })
    await f.advance(69_500)
    if (mode === 'recording') await beginRecording(f, false)
    await f.advance(72_000)
    assert.equal(f.sent('ping').length, mode === 'idle' ? 1 : 0)
    assert.equal(f.sockets.length, 1)
    if (mode === 'stock') assert.equal(f.traces.length, 0)
  }
})

test('a pong while the worker is starting is usable if the worker never opens', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(2300)
  const first = f.sockets[0]
  first.receive({ t: 'pong', ts: f.sent('ping')[0].ts })
  await f.advance(3800)
  assert.equal(first.readyState, 1)
  assert.equal(f.sent('get-history').length, 2)
  first.receive(HISTORY)
  await f.advance(250)
  await f.gesture(GESTURE.tap)
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: HISTORY.chat }])
})

test('foreground recovery preserves both replies and requires a fresh tap to use BT', async t => {
  const f = await authenticated(t, new Map(), FRESH_HISTORY, true)
  const history = { ...HISTORY, turns: [{ user: 'Alpha', reply: 'Bravo' }, { user: 'Charlie', reply: 'Delta' }] }
  await f.receive(history)
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(1958)
  await f.gesture(GESTURE.tap)
  await f.advance(7000)
  assert.equal(f.sent('bt-cancel').length, 1)
  await f.browser('resume')
  await f.browser('visibilitychange')
  const first = f.sockets[0]
  assert.equal(f.sent('get-history').length, 2, 'resume works even without the pong')
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('bt-start').length, 1, 'wait for history before trusting a stalled socket')
  first.receive({ t: 'pong', ts: f.sent('ping')[0].ts })
  await f.advance(100)
  assert.equal(f.sent('get-history').length, 2)
  first.receive(history)
  await f.advance(400)
  assert.match(f.display.get('body'), /Delta/)
  assert.equal(f.sent('bt-start').length, 1)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('bt-start')[1].chat, HISTORY.chat)
  first.receive({ t: 'status', s: 'listening' })
  first.receive({ t: 'bt-audio', turn: 2, levels: [-22] })
  await f.advance(1400)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('bt-stop').length, 1)
  assert.equal(f.sent('new-chat').length, 0)
  assert.match(f.traces.join('\n'), /resume/)
  assert.doesNotMatch(f.traces.join('\n'), /Alpha|Bravo|Charlie|Delta|live-chat|Live chat/)
})

test('an actual fallback receipt proves return traffic even if the pong was missed', async t => {
  const f = await authenticated(t, new Map(), FRESH_HISTORY, true)
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(844)
  await f.gesture(GESTURE.tap)
  await f.receive({ t: 'bt-fallback', turn: 1 })
  await f.advance(1800)
  assert.equal(f.sockets.length, 1)
  await f.receive({ t: 'status', s: 'listening' })
  await f.advance(400)
  assert.match(f.display.get('status'), /Recording over G2/)
})

test('replacement must reach broker admission before the original connection retires', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  const old = f.sockets[0]
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(2100)
  await f.open()
  assert.equal(old.readyState, 1)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('start').length, 0)
  await f.receive({ t: 'peer', glasses: true, page: true })
  assert.equal(old.readyState, 3)
  old.receive({ t: 'history', why: 'asked', chat: 'stale', turns: [] })
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('start').length, 0)
  await f.receive(HISTORY)
  await f.gesture(GESTURE.tap)
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: HISTORY.chat }])
})

test('late pong from the original can recover a stalled return without a relaunch', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(7600)
  f.sockets[0].receive({ t: 'pong', ts: f.sent('ping').at(-1).ts })
  await f.advance(240)
  f.sockets[0].receive(HISTORY)
  await f.advance(240)
  await f.gesture(GESTURE.tap)
  assert.deepEqual(f.sent('start'), [{ t: 'start', chat: HISTORY.chat }])
  assert.equal(f.sockets.length, 2)
})

test('a missed final reply can be recovered from the replacement history without a second send', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await streamAnswer(f, 'Partial')
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(2100)
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.receive({ ...HISTORY, turns: [{ user: 'Question', reply: 'Partial and final' }] })
  await f.advance(500)
  assert.match(f.display.get('body'), /Partial and final/)
  assert.equal(f.sent('stop').length, 1)
  assert.equal(f.sent('cancel').length + f.sent('new-chat').length, 0)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('start').at(-1).chat, HISTORY.chat)
})

test('a replacement that never returns a peer also times out and cannot revive after a manual retry', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(2100)
  await f.open()
  await f.advance(4500)
  const bad = f.sockets[1]
  assert.equal(bad.readyState, 3)
  assert.match(f.display.get('status'), /Tap to retry/)
  await f.gesture(GESTURE.tap)
  bad.open()
  bad.receive({ t: 'peer', page: true })
  assert.equal(f.sent('get-history').length, 1)
  await f.ready({ history: HISTORY })
  assert.equal(f.sent('get-history').length, 2)
  assert.equal(f.sent('new-chat').length, 0)
})

test('a silent history sync shows a retry instead of silently discarding recording taps', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(2100)
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.advance(9000)
  assert.match(f.display.get('status'), /Tap to retry/)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sockets.length, 3)
  assert.equal(f.sent('start').length, 0)
})

test('recovering a streamed reply keeps its page and does not mistake old history for the answer', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  const text = rowNumbers(1, 31)
  await streamAnswer(f, text)
  await swipe(f, GESTURE.down)
  await swipe(f, GESTURE.down)
  const body = f.display.get('body')
  await f.focus('blurred')
  await f.focus('focused')
  await f.advance(2100)
  await f.open()
  await f.receive({ t: 'peer', page: true, glasses: true })
  await f.receive({ ...HISTORY, turns: [{ user: 'Other', reply: 'Stale' }] })
  await f.advance(10000)
  assert.match(f.display.get('status'), /Replying/)
  await f.receive({ ...HISTORY, turns: [{ user: 'Question', reply: text + '\nending' }] })
  await f.advance(300)
  assert.equal(f.display.get('body'), body)
  assert.doesNotMatch(f.display.get('status'), /Replying/)
  await f.gesture(GESTURE.tap)
  assert.equal(f.sent('start').at(-1).chat, HISTORY.chat)
})

for (const source of ['ring', 'left-touchpad', 'right-touchpad']) {
  test('FaceClaw ' + source + ' sends idle double tap to switcher without losing the current page', async t => {
    const f = await fixture(t, { faceClaw: true })
    await f.ready({ history: FRESH_HISTORY })
    await showRows(f, 21)
    await swipe(f, GESTURE.down)
    const body = f.display.get('body')
    await f.system({ faceclawInputSource: source, eventType: GESTURE.double })
    assert.equal(f.events.filter(e => e === 'switcher').length, 1)
    assert.equal(f.menuOpen(), false)
    assert.deepEqual(f.shutdowns, [])
    await f.gesture(GESTURE.tap) // stale input while blurred
    await refocus(f)
    await f.advance(240)
    assert.equal(f.display.get('body'), body)
    assert.equal(f.sent('new-chat').length, 0)
    assert.equal(f.sockets.length, 1)
    assertIdle(f)
  })
}

test('FaceClaw tap then hold delegates to the window menu and only a selection acts', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await f.advance(240)
  assert.match(f.display.get('status'), /Tap then hold: menu/)
  const items = f.page().menuObject.menuItems
  assert.deepEqual(Array.from(items, i => i.itemName), [
    'Exit', 'New chat', 'Chat history', 'Refresh', 'Jump to latest turn', 'Go to beginning', 'Display', 'Back',
  ])
  assert.equal(new Set(items.map(i => i.itemID)).size, items.length)
  assert.ok(items.every(i => i.itemID > 0 && Buffer.byteLength(i.itemName) <= 32))
  await f.gesture(GESTURE.hold)
  await f.gesture(GESTURE.release)
  await f.advance(500)
  assertIdle(f)
  assert.equal(f.menuOpen(), false, 'no second menu underneath the FaceClaw overlay')
  assert.deepEqual(f.shutdowns, [])
  await f.action('Back')
  await f.action('Refresh')
  assert.equal(f.sent('refresh').length, 1)
  await f.action('Exit')
  assert.deepEqual(f.shutdowns, [0])
  assert.ok(!f.events.includes('switcher'))
})

for (const bluetooth of [false, true]) {
  test('FaceClaw preserves ' + (bluetooth ? 'BT' : 'G2') + ' double-tap cancel during setup and capture', async t => {
    const f = await fixture(t, { faceClaw: true })
    if (bluetooth) await authenticateSocket(f, FRESH_HISTORY, true)
    else await f.ready({ history: FRESH_HISTORY })
    const key = bluetooth ? 'bt-' : ''
    await f.gesture(GESTURE.tap)
    await f.gesture(GESTURE.double)
    await beginRecording(f, bluetooth, 2)
    await f.advance(1100)
    await f.action('Exit') // a stale host command must not interrupt the recording
    await f.gesture(GESTURE.double)
    assert.equal(f.sent(key + 'start').length, 2)
    assert.equal(f.sent(key + 'cancel').length, 2)
    assert.equal(f.sent(key + 'stop').length, 0)
    assert.deepEqual(f.shutdowns, [])
    assert.equal(f.menuOpen(), false)
    assert.ok(!f.events.includes('switcher'))
  })
}

test('FaceClaw double tap lets a submitted reply finish offscreen', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await streamAnswer(f, 'Part one')
  await f.gesture(GESTURE.double)
  assert.ok(f.events.includes('switcher'))
  await f.receive({ t: 'reply', text: 'Part one and part two', done: true, chat: HISTORY.chat })
  await refocus(f)
  await f.advance(300)
  assert.match(f.display.get('body'), /Part one and part two/)
  assert.equal(f.sent('stop').length, 1)
  assert.equal(f.sent('cancel').length, 0)
  assert.equal(f.sent('new-chat').length, 0)
})

for (const [profile, rows] of [['standard', 8], ['compact', 9], ['extended', 15]]) {
  test('FaceClaw ' + profile + ' bounces both ways on page turns and at both limits', async t => {
    const storage = new Map([[DISPLAY_KEY, profile]])
    const f = await fixture(t, { storage, faceClaw: true })
    await f.ready({ history: FRESH_HISTORY })
    await showRows(f, rows + 1)
    const original = f.page()
    const bottom = original.textObject[1].height + 28
    for (const dir of [GESTURE.up, GESTURE.down, GESTURE.down, GESTURE.up]) {
      const start = f.motion.length
      await swipe(f, dir)
      const frames = f.motion.slice(start)
      const expected = dir === GESTURE.down ? rowNumbers(rows + 1, rows + 1) : rowNumbers(1, rows)
      const offsets = frames.map(frame => frame.textObject[1].yPosition - 28)
      assert.equal(offsets.at(-1), 0)
      const [out, peak, back] = offsets.map(n => dir === GESTURE.down ? -n : n)
      assert.ok(out > 0 && peak > out && peak > back && back > 0)
      for (const frame of frames) {
        const [header, body, footer] = frame.textObject
        assert.equal(header.yPosition, 0)
        assert.equal(footer?.yPosition, original.textObject[2]?.yPosition)
        assert.deepEqual(frame.menuObject, original.menuObject)
        assert.equal(body.content, expected, 'no blank frame or repeated line')
        assert.equal(body.yPosition + body.height, bottom)
        assert.equal(body.width, 568)
        assert.ok(body.height >= rows * 27, 'no internal scroll or right-edge bar')
        assert.equal(body.isEventCapture, 1)
      }
    }
    assert.equal(f.events.includes('replaced-tall'), profile === 'extended')
    assertIdle(f)
  })
}

test('FaceClaw fast reversals, menu opening and focus changes retire stale bounce frames', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await showRows(f, 45)
  for (const dir of [GESTURE.down, GESTURE.down, GESTURE.up]) {
    await f.textGesture(dir)
    await f.advance(50)
  }
  assert.equal(f.display.get('body'), rowNumbers(10, 18))
  assert.ok(f.page().textObject[1].yPosition > 28)
  await f.gesture(GESTURE.double)
  const count = f.motion.length
  await f.advance(400)
  assert.equal(f.motion.length, count)
  await refocus(f)
  assert.equal(f.page().textObject[1].yPosition, 28)
  assert.equal(f.display.get('body'), rowNumbers(10, 18))
  await f.textGesture(GESTURE.up)
  await f.action('Display')
  await f.advance(240)
  assert.equal(f.items()[2], 'Compact A Extended (15 lines)')
  await f.select(2)
  await f.advance(240)
  assert.equal(f.display.get('body'), rowNumbers(1, 15))
  assert.equal(f.page().textObject[1].yPosition, 28)
})

test('A streaming reply can finish during a bounce without reverting text or moving the reader', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await streamAnswer(f, rowNumbers(1, 10))
  await f.textGesture(GESTURE.down)
  await f.advance(50)
  await f.receive({ t: 'reply', text: rowNumbers(1, 29), done: true, chat: HISTORY.chat })
  await f.advance(250)
  assert.equal(f.display.get('body'), rowNumbers(9, 17))
  assert.equal(f.page().textObject[1].yPosition, 28)
  assert.match(f.display.get('status'), /done/)
})

test('Refused FaceClaw animation frames restore the body before normal updates resume', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await showRows(f, 20)
  await f.textGesture(GESTURE.down)
  assert.ok(f.page().textObject[1].yPosition < 28)
  f.rejectNextFrame()
  await f.advance(300)
  assert.equal(f.display.get('body'), rowNumbers(10, 18))
  assert.equal(f.page().textObject[1].yPosition, 28)
  await swipe(f, GESTURE.down)
  assert.equal(f.display.get('body'), rowNumbers(19, 20))
})

test('Stock Even swipes rely on the native bounce and never rebuild the page', async t => {
  const f = await fixture(t)
  await f.ready({ history: FRESH_HISTORY })
  await showRows(f, 20)
  await swipe(f, GESTURE.up)
  await swipe(f, GESTURE.down)
  assert.equal(f.display.get('body'), rowNumbers(10, 18))
  assert.equal(f.motion.length, 0)
  assert.ok(!f.events.includes('rebuild-page'))
})

test('Compact A Extended uses the tall canvas, preserves the reading anchor and remembers the choice', async t => {
  const storage = new Map()
  const f = await fixture(t, { storage, faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await showRows(f, 45)
  const original = JSON.stringify(f.page().textObject)
  assert.equal(f.display.get('body'), rowNumbers(1, 9))
  await swipe(f, GESTURE.down)
  await f.action('Display')
  assert.deepEqual(Array.from(f.items()), ['Standard (8 lines)', '● Compact A (9 lines)', 'Compact A Extended (15 lines)', 'Back'])
  await f.select(2)
  await f.advance(260)
  const [header, body] = JSON.parse(original)
  assert.deepEqual(JSON.parse(JSON.stringify(f.page().textObject)), [header, { ...body, height: 424 }])
  assert.equal(f.display.get('body'), rowNumbers(10, 24))
  assert.equal(storage.get(DISPLAY_KEY), 'extended')
  await swipe(f, GESTURE.down)
  assert.equal(f.display.get('body'), rowNumbers(25, 39))
  await swipe(f, GESTURE.up)
  assert.equal(f.display.get('body'), rowNumbers(10, 24))
  await f.action('Go to beginning')
  await f.advance(240)
  assert.equal(f.display.get('body'), rowNumbers(1, 15))
  await f.action('Jump to latest turn')
  await f.advance(240)
  assert.equal(f.display.get('body'), rowNumbers(1, 15))
  const next = await fixture(t, { storage, faceClaw: true })
  assert.ok(next.events.includes('created-tall'))
  await next.ready({ history: FRESH_HISTORY })
  await next.action('Display')
  assert.match(next.items()[2], /^● Compact A Extended/)
  await next.select(1)
  assert.equal(JSON.stringify(next.page().textObject), original)
  assert.equal(storage.get(DISPLAY_KEY), 'compact')
  await next.gesture(GESTURE.double)
  assert.ok(next.events.includes('switcher'))
})

test('FaceClaw submenus keep double tap as Back, then return switcher control to the chat', async t => {
  const f = await fixture(t, { faceClaw: true })
  await f.ready({ history: FRESH_HISTORY })
  await f.action('Display')
  await f.gesture(GESTURE.double)
  assert.equal(f.items()[0], 'Exit')
  await f.gesture(GESTURE.double)
  assert.equal(f.menuOpen(), false)
  assert.ok(!f.events.includes('switcher'))
  await f.action('Chat history')
  assert.equal(f.sent('list-chats').length, 1)
  await f.receive({ t: 'chats', chats: [{ id: 'a', title: 'Existing chat', current: false }] })
  assert.ok(f.menuOpen())
  await f.gesture(GESTURE.double)
  assert.ok(!f.events.includes('switcher'))
  await f.action('New chat')
  assert.equal(f.sent('new-chat').length, 1)
  await f.gesture(GESTURE.double)
  assert.ok(f.events.includes('switcher'))
})

test('An unavailable tall canvas falls back to Compact A and does not persist a failed selection', async t => {
  const storage = new Map()
  const f = await fixture(t, { storage, faceClaw: true, rejectExtended: true })
  await f.ready({ history: FRESH_HISTORY })
  await f.action('Display')
  await f.select(2)
  await f.advance(250)
  assert.equal(f.page().textObject[1].height, 260)
  assert.equal(storage.has(DISPLAY_KEY), false)
  storage.set(DISPLAY_KEY, 'extended')
  const failed = await fixture(t, { storage, faceClaw: true, rejectExtended: true })
  assert.equal(failed.page().textObject[1].height, 260)
  const stock = await fixture(t, { storage })
  assert.equal(stock.page().textObject[1].height, 260)
  assert.equal(stock.page().menuObject, undefined)
  await openDisplay(stock)
  assert.equal(stock.items().length, 3)
  assert.equal(storage.get(DISPLAY_KEY), 'extended')
})
