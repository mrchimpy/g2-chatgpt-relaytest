// Optional host-side DOM regression tests (not an Android dependency).
// Install Playwright in a separate test environment, then run:
//   node --test android/tests/sidebar.test.cjs
// Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH to use a system Chromium.
// RELAY_SCRIPT_PATH can point at an earlier relay-main.js for regression checks.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { before, after, test } = require('node:test')

let playwright
try {
  playwright = require('playwright')
} catch (error) {
  if (!process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES) throw error
  playwright = require(path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES, 'playwright'))
}
const source = fs.readFileSync(process.env.RELAY_SCRIPT_PATH || path.join(__dirname, '../app/src/main/assets/relay/relay-main.js'), 'utf8')
let browser
before(async () => {
  browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  })
})
after(async () => { await browser?.close() })

async function fixture(t, options = {}) {
  const page = await browser.newPage({ viewport: { width: 412, height: 800 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  t.after(async () => {
    try { assert.deepEqual(errors, [], 'relay must not throw in the page') }
    finally { await page.close() }
  })
  // Every request is fulfilled locally. This never visits a real account/site.
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>Fixture - ChatGPT</title><main id="conversation"></main><textarea id="prompt-textarea"></textarea><button id="dictate" aria-label="Dictate">Dictate</button>',
  }))
  await page.goto('http://relay.test/c/current')
  await page.evaluate(options => {
    const state = window.fixture = { opens: 0, closes: 0, wrongClicks: 0, micCloses: 0 }
    window.messages = []
    addEventListener('message', event => {
      if (typeof event.data === 'string' && event.data.startsWith('g2>bridge:')) {
        window.messages.push(JSON.parse(event.data.slice(10)))
      }
    })
    window.__synthMic = {
      state: { events: [] }, log() {},
      live: { begin() {}, push() {}, close() { state.micCloses++ }, async end() {} },
      audioContext: () => ({ state: 'running', async resume() {} }),
    }
    window.__replyWatch = {
      SEL: { user: '[data-role="user"]', assistant: '[data-role="assistant"]', assistantText: '.reply', stop: '[data-reply-stop]' },
      hooks: {}, turns: [], arm() {}, disarm() {}, finishTurn() {}, generating: () => false, reconcile() {},
    }
    document.querySelector('#dictate').onclick = () => window.__synthMic.state.onStream('fixture', 'running')
    const renderConversation = () => {
      document.querySelector('#conversation').innerHTML = '<article><div data-role="user">Fixture question</div><div data-role="assistant"><div class="reply">Fixture answer</div></div></article>'
    }
    renderConversation()
    if (options.hiddenStale) {
      const stale = document.createElement('nav')
      stale.hidden = true
      stale.innerHTML = '<a href="/c/current">Stale current title</a><a href="/c/stale-only">Stale chat</a>'
      document.body.append(stale)
    }
    if (options.hiddenDesktop) {
      const hidden = document.createElement('button')
      hidden.dataset.testid = 'open-sidebar-button'
      hidden.setAttribute('aria-label', 'Open sidebar')
      hidden.style.visibility = 'hidden'
      hidden.onclick = () => state.wrongClicks++
      document.body.append(hidden)
    }
    const nav = document.createElement('nav')
    nav.id = 'sidebar'
    nav.style.cssText = 'position:fixed;top:40px;left:0;width:300px;height:600px;background:white'
    if (options.offscreen) nav.style.transform = 'translateX(-100%)'
    else nav.hidden = !options.initialOpen
    nav.innerHTML = '<button data-testid="close-sidebar-button" aria-label="Close sidebar">Close</button><button data-testid="create-new-chat-button">New chat</button><div id="history"></div>'
    document.body.append(nav)
    const open = document.createElement(options.roleButton ? 'div' : 'button')
    open.id = 'open'
    open.style.cssText = 'position:fixed;top:0;left:0;width:80px;height:30px'
    if (options.roleButton) {
      open.setAttribute('role', 'button')
      open.setAttribute('title', options.label || 'Expand sidebar')
    } else {
      open.dataset.testid = 'open-sidebar-button'
      open.setAttribute('aria-label', 'Open sidebar')
    }
    open.textContent = 'Open'
    open.hidden = !!options.initialOpen
    const hide = () => {
      nav.hidden = true
      open.hidden = false
      open.setAttribute('aria-expanded', 'false')
    }
    nav.querySelector('[data-testid="close-sidebar-button"]').onclick = () => { state.closes++; hide() }
    nav.querySelector('[data-testid="create-new-chat-button"]').onclick = () => {
      history.pushState({}, '', '/')
      document.querySelector('#conversation').replaceChildren()
      hide()
    }
    const loadLinks = () => {
      if (options.noLinks) return
      const target = nav.querySelector('#history')
      target.replaceChildren()
      for (const [id, title] of [['current', 'Current chat'], ['older', 'Older chat']]) {
        const a = document.createElement('a')
        a.href = `/c/${id}`
        a.textContent = title
        a.style.display = 'block'
        a.onclick = event => {
          event.preventDefault()
          history.pushState({}, '', a.getAttribute('href'))
          renderConversation()
        }
        target.append(a)
      }
    }
    const show = () => {
      nav.hidden = false
      nav.style.transform = 'none'
      open.hidden = true
      open.setAttribute('aria-expanded', 'true')
      if (options.linkDelay) setTimeout(loadLinks, options.linkDelay)
      else loadLinks()
    }
    open.onclick = () => {
      state.opens++
      if (!options.unresponsive) show()
    }
    if (!options.noToggle) {
      if (options.toggleDelay) setTimeout(() => document.body.append(open), options.toggleDelay)
      else document.body.append(open)
    }
    if (options.offscreen) loadLinks()
    if (options.initialOpen) show()
  }, options)
  await page.addScriptTag({ content: source })
  return page
}

async function send(page, message) {
  await page.evaluate(message => window.postMessage('g2>page:' + JSON.stringify(message), '*'), message)
}
async function receive(page, type, extra = {}) {
  const handle = await page.waitForFunction(({ type, extra }) => window.messages.find(message =>
    message.t === type && Object.entries(extra).every(([key, value]) => message[key] === value)), { type, extra }, { timeout: 9000 })
  return handle.jsonValue()
}
async function counts(page) {
  return page.evaluate(() => ({ ...window.fixture, sidebarHidden: document.querySelector('#sidebar').hidden, phase: window.__relay.phase }))
}
function assertChats(message) {
  assert.deepEqual(message.chats, [
    { id: 'current', title: 'Current chat', current: true },
    { id: 'older', title: 'Older chat', current: false },
  ])
}

test('fixed-position open control works despite a null offsetParent', async t => {
  const page = await fixture(t)
  assert.equal(await page.locator('#open').evaluate(el => el.offsetParent), null)
  await send(page, { t: 'list-chats' })
  assertChats(await receive(page, 'chats'))
  const state = await counts(page)
  assert.equal(state.opens, 1)
  assert.equal(state.closes, 1)
  assert.equal(state.sidebarHidden, true)
})

test('hidden desktop control is skipped for visible mobile role/title control', async t => {
  const page = await fixture(t, { hiddenDesktop: true, roleButton: true, label: 'Show sidebar' })
  await send(page, { t: 'list-chats' })
  assertChats(await receive(page, 'chats'))
  const state = await counts(page)
  assert.equal(state.opens, 1)
  assert.equal(state.wrongClicks, 0)
})

test('waits for the opening control and delayed conversation links', async t => {
  const page = await fixture(t, { toggleDelay: 200, linkDelay: 250 })
  await send(page, { t: 'list-chats' })
  assertChats(await receive(page, 'chats'))
  assert.equal((await counts(page)).opens, 1)
})

test('already open sidebar remains open while delayed links load', async t => {
  const page = await fixture(t, { initialOpen: true, linkDelay: 250 })
  await send(page, { t: 'list-chats' })
  assertChats(await receive(page, 'chats'))
  const state = await counts(page)
  assert.equal(state.opens, 0)
  assert.equal(state.closes, 0)
  assert.equal(state.sidebarHidden, false)
})

test('hidden stale links do not suppress opening or replace visible titles', async t => {
  const page = await fixture(t, { hiddenStale: true })
  await send(page, { t: 'list-chats' })
  assertChats(await receive(page, 'chats'))
  assert.equal((await counts(page)).opens, 1)
})

test('offscreen translated drawer does not count as an open sidebar', async t => {
  const page = await fixture(t, { offscreen: true })
  assert.equal(await page.locator('#sidebar').evaluate(el => el.getBoundingClientRect().right), 0)
  await send(page, { t: 'list-chats' })
  assertChats(await receive(page, 'chats'))
  const state = await counts(page)
  assert.equal(state.opens, 1)
  assert.equal(state.closes, 1)
})

test('missing opener reports a control error, not an empty chat list', async t => {
  const page = await fixture(t, { noToggle: true })
  await send(page, { t: 'list-chats' })
  const message = await receive(page, 'status', { s: 'error' })
  assert.match(message.error, /Sidebar button not found/)
  assert.equal(await page.evaluate(() => window.messages.some(m => m.t === 'chats')), false)
})

test('unresponsive opener reports opening failure without another toggle', async t => {
  const page = await fixture(t, { unresponsive: true })
  await send(page, { t: 'list-chats' })
  const message = await receive(page, 'status', { s: 'error' })
  assert.match(message.error, /Sidebar did not open/)
  const state = await counts(page)
  assert.equal(state.opens, 1)
  assert.equal(state.closes, 0)
  assert.equal(await page.evaluate(() => window.messages.some(m => m.t === 'chats')), false)
})

test('content timeout closes only the sidebar opened by the request', async t => {
  const page = await fixture(t, { noLinks: true })
  await send(page, { t: 'list-chats' })
  const message = await receive(page, 'status', { s: 'error' })
  assert.match(message.error, /no chat links loaded/)
  assert.equal((await counts(page)).closes, 1)
})

test('duplicate history requests share one opening and result', async t => {
  const page = await fixture(t, { linkDelay: 200 })
  await page.evaluate(() => {
    for (let i = 0; i < 2; i++) window.postMessage('g2>page:{"t":"list-chats"}', '*')
  })
  assertChats(await receive(page, 'chats'))
  const state = await counts(page)
  assert.equal(state.opens, 1)
  assert.equal(state.closes, 1)
  assert.equal(await page.evaluate(() => window.messages.filter(m => m.t === 'chats').length), 1)
})

test('new-chat still finds its button through the collapsed sidebar', async t => {
  const page = await fixture(t)
  await send(page, { t: 'new-chat' })
  const message = await receive(page, 'history', { why: 'new-chat' })
  assert.equal(message.chat, null)
  assert.deepEqual(message.turns, [])
  assert.equal((await counts(page)).opens, 1)
})

test('open-chat still navigates and returns conversation history', async t => {
  const page = await fixture(t)
  await send(page, { t: 'open-chat', id: 'older' })
  const message = await receive(page, 'history', { why: 'open-chat' })
  assert.equal(message.chat, 'older')
  assert.deepEqual(message.turns, [{ user: 'Fixture question', reply: 'Fixture answer', done: true }])
  const state = await counts(page)
  assert.equal(state.opens, 1)
  assert.equal(state.closes, 1)
})

test('busy history request neither opens sidebar nor stops dictation', async t => {
  const page = await fixture(t)
  await send(page, { t: 'start', chat: 'current' })
  await receive(page, 'status', { s: 'listening' })
  await send(page, { t: 'list-chats' })
  await receive(page, 'chats')
  const state = await counts(page)
  assert.equal(state.opens, 0)
  assert.equal(state.micCloses, 0)
  assert.equal(state.phase, 'listening')
  assert.equal(await page.evaluate(() => window.messages.some(m => m.s === 'error')), false)
})

test('dictation beginning during a control wait cancels pending history work', async t => {
  const page = await fixture(t, { toggleDelay: 500 })
  await send(page, { t: 'list-chats' })
  await send(page, { t: 'start', chat: 'current' })
  await receive(page, 'status', { s: 'listening' })
  await page.waitForSelector('#open')
  // A later protocol request confirms that the wait has had time to abort.
  await send(page, { t: 'inspect' })
  await receive(page, 'inspect')
  const state = await counts(page)
  assert.equal(state.opens, 0)
  assert.equal(state.phase, 'listening')
  assert.equal(state.micCloses, 0)
  assert.equal(await page.evaluate(() => window.messages.some(m => m.s === 'error')), false)
})

// Exercise the real extension scripts on a local secure-origin fixture. Web
// Audio is real, while transcription, the DOM and replies are simulated.
for (const end of ['stop', 'cancel']) {
  test('live headset PCM through the synthetic microphone and ' + end, async t => {
    const page = await browser.newPage()
    t.after(() => page.close())
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><title>ChatGPT</title><button id="arm">Arm</button>' +
      '<textarea id="prompt-textarea"></textarea><button id="mic" aria-label="Dictate">Dictate</button>' +
      '<button id="cancel" aria-label="Cancel dictation" hidden>Cancel</button>' +
      '<button id="done" aria-label="Stop dictation" hidden>Done</button>' +
      '<button id="send" aria-label="Send prompt" hidden>Send</button>' }))
    await page.goto('https://relay.test/')
    await page.addScriptTag({ path: path.join(__dirname, '../app/src/main/assets/relay/synth-mic.js') })
    await page.evaluate(() => {
      window.eventsLog = []
      window.actions = []
      window.__replyWatch = {
        SEL: { stop: '[data-stop]' }, hooks: {}, turns: [], arm(id) { this.id = id },
        generating: () => false, disarm() {}, reconcile() {},
      }
      const el = id => document.getElementById(id)
      window.request = t => window.postMessage('g2>page:' + JSON.stringify({ t }), '*')
      window.addEventListener('message', ev => {
        if (typeof ev.data === 'string' && ev.data.startsWith('g2>bridge:')) eventsLog.push(JSON.parse(ev.data.slice(10)))
      })
      el('mic').onclick = async () => {
        window.stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        actions.push('dictate')
        el('cancel').hidden = el('done').hidden = false
      }
      el('cancel').onclick = () => { actions.push('cancel'); stream.getTracks()[0].stop() }
      el('done').onclick = () => {
        actions.push('transcribe')
        stream.getTracks()[0].stop()
        el('prompt-textarea').value = 'Local transcript'
        el('send').hidden = false
        window.__synthMic.state.onTranscribe(200, 10)
      }
      el('send').onclick = () => {
        actions.push('send')
        setTimeout(() => window.__replyWatch.hooks.onDone({ n: 1, relayId: window.__replyWatch.id, text: 'Local reply' }, 'fixture'), 20)
      }
    })
    await page.addScriptTag({ content: source })
    await page.click('#arm')
    await page.evaluate(() => request('start'))
    await page.waitForFunction(() => eventsLog.some(m => m.s === 'listening'), null, { timeout: 5000 })
    await page.evaluate(() => {
      const samples = Int16Array.from({ length: 640 }, (_, i) => Math.round(15000 * Math.sin(i * 440 * Math.PI / 8000)))
      for (let i = 0; i < 8; i++) window.postMessage({ g2pcm: samples.buffer }, '*')
    })
    await page.waitForFunction(() => window.__synthMic.state.live.samples === 5120, null, { timeout: 2000 })
    await page.evaluate(end => request(end), end)
    await page.waitForFunction(() => !window.__synthMic.live.active && window.__relay.phase === 'idle', null, { timeout: 5000 })
    if (end === 'stop') await page.waitForFunction(() => eventsLog.some(m => m.t === 'reply' && m.done), null, { timeout: 2000 })
    const result = await page.evaluate(() => ({ actions, eventsLog }))
    assert.deepEqual(result.actions, end === 'stop' ? ['dictate', 'transcribe', 'send'] : ['dictate', 'cancel'])
    assert.deepEqual(result.eventsLog.filter(m => ['transcript', 'reply'].includes(m.t)).map(m => m.text),
      end === 'stop' ? ['Local transcript', 'Local reply'] : [])
  })
}
