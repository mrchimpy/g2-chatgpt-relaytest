// Exercise the compiled SDK, real loopback WebSocket and WebCrypto from a
// simulated FaceClaw package origin. No account, hardware or audio required.
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { once } = require('node:events')
const { randomBytes } = require('node:crypto')
const { setTimeout: sleep } = require('node:timers/promises')
const path = require('node:path')
const { chromium } = require('playwright')
const { WebSocketServer } = require('ws')

test('FaceClaw origin signs the launch and routes distinct R1 taps through the bundled SDK', { timeout: 30000 }, async t => {
  const origin = 'https://org.example-2.myrelay.evenhub.invalid'
  const server = new WebSocketServer({ host: '127.0.0.1', port: 8777 })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  await once(server, 'listening')
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage()
  // Android WebView grants local/loopback network access to its embedded page.
  // Headless desktop Chrome otherwise denies the unanswered permission prompt.
  await page.context().grantPermissions(['local-network-access'], { origin })
  page.setDefaultTimeout(7000)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', msg => { if (msg.type() === 'error') console.error(msg.text()) })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin || !/^\/(index\.html|assets\/[\w.-]+\.js)$/.test(url.pathname)) return route.abort()
    return route.fulfill({ path: path.join(__dirname, '../dist', url.pathname) })
  })
  await page.addInitScript(() => {
    window.hud = {}
    window.micCalls = 0
    window.getFaceclawExtensions = () => ({
      addWindowLifecycleListener(fn) { window.lifecycle = type => fn({ type }) },
    })
    window.flutter_inappwebview = {
      async callHandler(name, payload) {
        const { method, data } = JSON.parse(payload)
        if (method === 'getLocalStorage') return localStorage.getItem(data.key) || ''
        if (method === 'setLocalStorage') localStorage.setItem(data.key, data.value)
        if (method === 'createStartUpPageContainer') return 0
        if (method === 'textContainerUpgrade') window.hud[data.containerName] = data.content
        if (method === 'audioControl') window.micCalls++
        return true
      },
    }
  })
  const connected = once(server, 'connection')
  await page.goto(origin + '/index.html?lines=9')
  const [socket, request] = await connected
  assert.equal(request.headers.origin, origin)
  const launch = new URL(request.url, origin).searchParams.get('launch')
  const nonce = randomBytes(24).toString('hex')
  const send = message => socket.send(JSON.stringify(message))
  const received = []
  socket.on('message', bytes => received.push(JSON.parse(bytes.toString())))
  const waitFor = async (type, count = 1) => {
    for (let i = 0; i < 250; i++) {
      const message = received.filter(m => m.t === type)[count - 1]
      if (message) return message
      await sleep(20)
    }
    assert.fail('Missing ' + type + ' from plugin')
  }
  send({ t: 'bt-challenge', launch, nonce })
  const proof = await waitFor('bt-proof')
  const key = await crypto.subtle.importKey('spki', Buffer.from(proof.key, 'hex'),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(proof.proof, 'hex'),
    Buffer.from('g2-bt-v1|' + launch + '|' + nonce)))
  assert.equal(new URL(request.url, origin).searchParams.get('route'), 'turn')
  send({ t: 'bt-input', launch, perTurn: true })
  send({ t: 'peer', page: true, glasses: true })
  await waitFor('get-history')
  send({ t: 'history', chat: null, title: 'ChatGPT', turns: [], why: 'asked' })
  const gesture = eventType => page.evaluate(type => {
    const jsonData = { eventSource: 2, faceclawInputSource: 'ring' }
    if (type) jsonData.eventType = type
    window._listenEvenAppMessage({ type: 'listen_even_app_data', method: 'evenHubEvent', data: { type: 'sysEvent', jsonData } })
  }, eventType)
  for (const turn of [1, 2]) {
    await page.waitForFunction(() => window.hud.status?.includes('Tap: talk'))
    await gesture(0)
    assert.equal((await waitFor('bt-start', turn)).turn, turn)
    send({ t: 'status', s: 'listening' })
    send({ t: 'bt-audio', turn, levels: [-23] })
    await page.waitForFunction(() => window.hud.status?.includes('Recording over BT'))
    await sleep(900)
    await gesture(10)
    if (turn === 1) {
      await page.evaluate(() => window.lifecycle('blurred'))
      await waitFor('bt-cancel')
      await page.evaluate(() => window.lifecycle('focused'))
      const ping = await waitFor('ping')
      assert.equal(ping.focus, true)
      send({ t: 'pong', ts: ping.ts })
    } else await gesture(0)
    await waitFor(turn === 1 ? 'bt-cancel' : 'bt-stop')
  }
  assert.deepEqual(received.filter(m => /^(bt-)?(start|stop|cancel)$/.test(m.t)).map(m => [m.t, m.turn]),
    [['bt-start', 1], ['bt-cancel', 1], ['bt-start', 2], ['bt-stop', 2]])
  assert.equal(await page.evaluate(() => window.micCalls), 0)
  assert.deepEqual(errors, [])
})
