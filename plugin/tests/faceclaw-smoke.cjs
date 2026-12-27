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

test('FaceClaw origin signs R1 turns and recovers a silent page socket via a worker', { timeout: 48000 }, async t => {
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
  const traces = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', msg => {
    if (msg.type() === 'error') console.error(msg.text())
    if (msg.text().startsWith('[G2Focus]')) traces.push(msg.text())
  })
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin || !/^\/(index\.html|assets\/[\w.-]+\.js)$/.test(url.pathname)) return route.abort()
    return route.fulfill({ path: path.join(__dirname, '../dist', url.pathname) })
  })
  await page.addInitScript(() => {
    // Simulate the observed one-way stall. Leave outbound frames, the
    // FaceClaw bridge and timers working. The worker has its own global.
    window.silent = false
    const OriginalSocket = window.WebSocket
    window.WebSocket = class extends OriginalSocket {
      constructor(...args) {
        super(...args)
        for (const type of ['open', 'message']) this.addEventListener(type, e => {
          if (window.silent) e.stopImmediatePropagation()
        })
      }
    }
    window.hud = {}
    window.swipeY = []
    window.micCalls = 0
    window.switcherCalls = 0
    const layout = async page => {
      window.layout = JSON.parse(JSON.stringify(page))
      window.hud = {}
      for (const c of window.layout.textObject) {
        window.hud[c.containerName] = c.content
        if (c.containerName === 'body' && c.content) window.swipeY.push(c.yPosition)
      }
      return true
    }
    window.getFaceclawExtensions = () => ({
      addWindowLifecycleListener(fn) { window.lifecycle = type => fn({ type }) },
      returnToAppSwitcher() {
        window.switcherCalls++
        window.lifecycle('blurred')
      },
      createLayout: layout,
      replaceLayout: layout,
    })
    window.flutter_inappwebview = {
      async callHandler(name, payload) {
        const { method, data } = JSON.parse(payload)
        if (method === 'getLocalStorage') return localStorage.getItem(data.key) || ''
        if (method === 'setLocalStorage') localStorage.setItem(data.key, data.value)
        if (method === 'createStartUpPageContainer') {
          await layout(data)
          return 0
        }
        if (method === 'rebuildPageContainer') return layout(data)
        if (method === 'textContainerUpgrade') window.hud[data.containerName] = data.content
        if (method === 'audioControl') window.micCalls++
        return true
      },
    }
  })
  const connected = once(server, 'connection')
  await page.goto(origin + '/index.html?lines=9')
  let [socket, request] = await connected
  assert.equal(request.headers.origin, origin)
  const launch = new URL(request.url, origin).searchParams.get('launch')
  const nonce = randomBytes(24).toString('hex')
  const send = message => socket.send(JSON.stringify(message))
  const received = []
  const frames = []
  const observe = (bytes, binary) => binary ? frames.push(bytes) : received.push(JSON.parse(bytes.toString()))
  socket.on('message', observe)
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
    // The second tap starts late in the focus check. The phone's first
    // response arrives after its original deadline, with no pong.
    if (turn === 2) await sleep(1000)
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
      await sleep(1250)
    } else await gesture(0)
    await waitFor(turn === 1 ? 'bt-cancel' : 'bt-stop')
  }
  assert.deepEqual(received.filter(m => /^(bt-)?(start|stop|cancel)$/.test(m.t)).map(m => [m.t, m.turn]),
    [['bt-start', 1], ['bt-cancel', 1], ['bt-start', 2], ['bt-stop', 2]])
  assert.equal(await page.evaluate(() => window.micCalls), 0)
  send({ t: 'transcript', text: 'Question' })
  send({ t: 'reply', text: 'First answer', chat: 'thread', done: true })
  await page.waitForFunction(() => window.hud.body?.includes('First answer'))
  const prior = socket
  const closed = once(prior, 'close')
  const replacing = once(server, 'connection')
  await gesture(3)
  await page.waitForFunction(() => window.switcherCalls === 1)
  await page.evaluate(() => {
    window.lifecycle('hidden')
    window.silent = true
    window.lifecycle('visible')
    window.lifecycle('focused')
  })
  const probe = await waitFor('ping', 2)
  send({ t: 'pong', ts: probe.ts })
  await sleep(844)
  await gesture(0)
  const dropped = await waitFor('bt-start', 3)
  send({ t: 'bt-fallback', turn: dropped.turn })
  const [replacement, reconnect] = await replacing
  assert.equal(prior.readyState, 1, 'must keep a chat peer while reconnecting')
  assert.equal(reconnect.headers.origin, origin)
  const params = new URL(reconnect.url, origin).searchParams
  assert.equal(params.get('launch'), launch)
  assert.equal(params.get('resume'), '1')
  socket = replacement
  socket.on('message', observe)
  const challenge = randomBytes(24).toString('hex')
  send({ t: 'bt-challenge', launch, nonce: challenge })
  const renewed = await waitFor('bt-proof', 2)
  assert.equal(renewed.key, proof.key)
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, Buffer.from(renewed.proof, 'hex'),
    Buffer.from('g2-bt-v1|' + launch + '|' + challenge)))
  assert.equal(prior.readyState, 1)
  send({ t: 'bt-input', launch, perTurn: true })
  send({ t: 'peer', page: true, glasses: true })
  await closed
  await waitFor('get-history', 2)
  send({ t: 'history', why: 'asked', chat: 'thread', turns: [{ user: 'Question', reply: 'First answer restored' }] })
  await page.waitForFunction(() => window.hud.body?.includes('First answer restored'))
  assert.equal(received.filter(m => m.t === 'bt-start').length, 3, 'no replay of the lost tap')
  await gesture(0)
  const next = await waitFor('bt-start', 4)
  assert.equal(next.chat, 'thread')
  send({ t: 'bt-fallback', turn: next.turn })
  assert.equal((await waitFor('start')).chat, 'thread')
  send({ t: 'status', s: 'listening' })
  await page.waitForFunction(() => window.hud.status?.includes('Recording over G2'))
  await page.evaluate(() => window._listenEvenAppMessage({
    type: 'listen_even_app_data', method: 'evenHubEvent',
    data: { type: 'audioEvent', jsonData: { audioPcm: [1, 0, 2, 0], direction: null, speakerRole: 'unknown' } },
  }))
  await sleep(900)
  await gesture(0)
  await waitFor('stop')
  assert.deepEqual(frames, [Buffer.from([1, 0, 2, 0])])
  send({ t: 'transcript', text: 'Follow up' })
  send({ t: 'reply', text: 'Second answer', chat: 'thread', done: true })
  await page.waitForFunction(() => window.hud.body?.includes('Second answer'))
  // Exercise the actual SDK wire format for the host menu and Display list.
  const menu = await page.evaluate(() => window.layout.menuObject.menuItems)
  assert.equal(menu[0].itemName, 'Exit')
  const display = menu.find(item => item.itemName === 'Display')
  const hub = (type, jsonData) => page.evaluate(data => {
    window._listenEvenAppMessage({ type: 'listen_even_app_data', method: 'evenHubEvent', data })
  }, { type, jsonData })
  const swipe = async (eventType, expected) => {
    await page.evaluate(() => { window.swipeY = [] })
    await hub('textEvent', { containerID: 2, containerName: 'body', eventType, faceclawInputSource: 'ring' })
    await page.waitForFunction(() => window.swipeY.at(-1) === 28)
    const ys = await page.evaluate(() => window.swipeY)
    assert.ok(ys.some(y => eventType === 1 ? y > 28 : y < 28), 'visible directional bounce')
    assert.equal(await page.evaluate(() => window.hud.body), expected)
    assert.deepEqual(await page.evaluate(() => window.layout.menuObject.menuItems), menu)
  }
  // The short preset must accept a complete animated page via the SDK rebuild.
  const compact = Array(9).fill('’'.repeat(69)).join('\n')
  send({ t: 'history', why: 'asked', chat: 'thread', turns: [{ user: '', reply: compact }] })
  await page.waitForFunction(body => window.hud.body === body, compact)
  await swipe(1, compact)
  await gesture(9)
  await gesture(10)
  await hub('menuItemClickEvent', { itemID: display.itemID })
  await page.waitForFunction(() => window.layout.listObject?.length === 1)
  const names = await page.evaluate(() => window.layout.listObject[0].itemContainer.itemName)
  assert.equal(names[2], 'Compact A Extended (15 lines)')
  await hub('listEvent', {
    containerID: 4, containerName: 'list', currentSelectItemIndex: 2, currentSelectItemName: names[2],
  })
  await page.waitForFunction(() => localStorage.getItem('chatrelay.display') === 'extended')
  assert.equal(await page.evaluate(() => window.layout.textObject[1].height), 424)
  assert.deepEqual(await page.evaluate(() => window.layout.menuObject.menuItems), menu)
  // Cover a locally rendered FaceClaw page larger than the stock 2 KB BLE budget.
  const text = Array(15).fill('’'.repeat(69)).join('\n')
  send({ t: 'history', why: 'asked', chat: 'thread', turns: [{ user: '', reply: text + '\nlast row' }] })
  await page.waitForFunction(body => window.hud.body === body, text)
  await swipe(2, 'last row')
  await swipe(2, 'last row')
  await swipe(1, text)
  assert.equal(received.filter(m => m.t === 'bt-start').length, 4)
  assert.equal(received.filter(m => m.t === 'stop').length, 1)
  assert.equal(received.filter(m => m.t === 'reload' || m.t === 'new-chat').length, 0)
  assert.ok(traces.some(line => line.includes('focus queue ms=')))
  assert.ok(traces.some(line => line.includes('tap during probe')))
  assert.ok(traces.some(line => line.includes('backup admitted')))
  assert.ok(traces.some(line => line.includes('history restored')))
  assert.doesNotMatch(traces.join('\n'), /Question|First answer|thread|evenhub\.invalid/)
  assert.deepEqual(errors, [])
})
