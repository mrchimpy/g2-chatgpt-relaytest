// Run the shipped browser scripts against a local page, including both fetch
// observers. No account, external site, microphone or hosted model is used.
const assert = require('node:assert/strict')
const path = require('node:path')
const { before, after, test } = require('node:test')
const { chromium } = require('playwright')
const assets = process.env.RELAY_ASSETS || path.join(__dirname, '../app/src/main/assets/relay')
let browser
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined })
})
after(async () => browser?.close())

async function fixture(t) {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
    '<!doctype html><title>Local</title><main></main><textarea id="prompt-textarea"></textarea>' +
    '<button id="mic" aria-label="Dictate">Dictate</button>' +
    '<button id="cancel" aria-label="Cancel dictation" hidden>Cancel</button>' +
    '<button id="done" aria-label="Stop dictation" hidden>Done</button>' +
    '<button id="send" aria-label="Send prompt" hidden>Send</button>' +
    '<nav><a href="/c/room">Room</a></nav>' }))
  await page.goto('https://relay.test/c/room')
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
  await page.clock.pauseAt(new Date('2026-01-01T00:00:02Z'))
  await page.evaluate(() => {
    const el = id => document.getElementById(id)
    const composer = el('prompt-textarea')
    const main = document.querySelector('main')
    window.eventsLog = []
    window.calls = []
    window.post = (t, fields = {}) => dispatchEvent(new MessageEvent('message', {
      data: 'g2>page:' + JSON.stringify({ t, ...fields }),
    }))
    addEventListener('message', e => {
      if (typeof e.data === 'string' && e.data.startsWith('g2>bridge:')) eventsLog.push(JSON.parse(e.data.slice(10)))
    })
    window.next = {}
    window.fetch = async url => {
      if (url.endsWith('/conversation')) {
        if (next.reply === 'failed') return Response.json({}, { status: 503 })
        if (next.reply === 'open') {
          const body = new ReadableStream({ start(c) {
            window.finishStream = () => c.close()
            window.finalEvent = () => c.enqueue(new TextEncoder().encode('data: [DONE]\r\n\r\n'))
          } })
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
      }
      const { outcome = 'ok', text = 'Local prompt' } = next
      if (outcome === 'pending') await new Promise(resolve => { window.resolveOld = resolve })
      if (outcome === 'network') throw new Error('local network failure')
      if (outcome === 'http') return Response.json({}, { status: 503 })
      if (outcome === 'nodata') return new Response(null, { status: 204 })
      if (outcome === 'empty') return Response.json({ text: '  ' })
      if (outcome === 'unknown') return Response.json({ unknown: true })
      return Response.json({ text })
    }
    const recording = on => {
      el('mic').hidden = on
      el('done').hidden = el('cancel').hidden = !on
    }
    el('mic').onclick = () => {
      calls.push('listen')
      recording(true)
      window.__synthMic.state.onStream('live', 'running')
    }
    el('cancel').onclick = () => { calls.push('cancel'); recording(false) }
    el('done').onclick = async () => {
      calls.push('upload')
      recording(false)
      const { delay = 0, outcome } = next
      const r = await fetch('/backend-api/transcribe', { method: 'POST' }).catch(() => null)
      if (!r?.ok || r.status === 204) return
      const { text } = await r.json()
      if (text?.trim() && outcome !== 'pending') setTimeout(() => {
        composer.value = text
        el('send').hidden = false
      }, delay)
    }
    el('send').onclick = () => {
      calls.push('send')
      composer.value = ''
      el('send').hidden = true
      main.insertAdjacentHTML('beforeend', '<article data-message-author-role="user">Prompt</article>')
    }
    window.assistant = (state = 'in_progress', text = 'Answer', copy = false) => {
      const article = document.createElement('article')
      if (state) article.dataset.talvtTurnState = state
      article.innerHTML = '<div data-message-author-role="assistant"><div class="markdown"></div></div>'
      article.querySelector('.markdown').textContent = text
      if (copy) article.insertAdjacentHTML('beforeend', '<button aria-label="Copy">Copy</button>')
      main.append(article)
      return article
    }
    window.stopButton = () => {
      const b = document.createElement('button')
      b.setAttribute('aria-label', 'Stop generating')
      b.textContent = 'Stop'
      document.body.append(b)
      return b
    }
  })
  for (const name of ['synth-mic', 'reply-watch', 'glasses-text', 'relay-main']) {
    await page.addScriptTag({ path: path.join(assets, name + '.js') })
  }
  await page.evaluate(() => {
    // The real Web Audio stream itself is covered in sidebar.test.cjs.
    window.__synthMic.audioContext = () => ({ state: 'running' })
  })
  const advance = async ms => {
    await page.clock.runFor(ms)
    // Drain posted bridge messages, even with the virtual clock paused.
    await page.evaluate(() => new Promise(resolve => {
      const ch = new MessageChannel()
      ch.port1.onmessage = () => { ch.port1.close(); ch.port2.close(); resolve() }
      ch.port2.postMessage('flush')
    }))
  }
  const read = () => page.evaluate(() => ({
    phase: window.__relay.phase, calls, chat: location.pathname,
    done: eventsLog.filter(e => e.t === 'reply' && e.done),
    errors: eventsLog.filter(e => e.s === 'error').map(e => e.error),
    histories: eventsLog.filter(e => e.t === 'history'),
    chats: eventsLog.filter(e => e.t === 'chats'),
    live: window.__synthMic.live.active,
  }))
  const begin = async (chat = 'room') => {
    await page.evaluate(chat => post('start', { chat }), chat)
    await advance(200)
  }
  const record = async (opts = {}) => {
    await begin(opts.chat)
    assert.equal((await read()).phase, 'listening')
    await page.evaluate(opts => {
      window.next = opts
      const audio = (ms, level) => {
        const frame = new Int16Array(16 * ms)
        for (let i = 0; i < frame.length; i++) frame[i] = i % 2 ? level : -level
        dispatchEvent(new MessageEvent('message', { data: { g2pcm: frame.buffer } }))
      }
      audio(500, opts.level ?? 3500)
      audio(opts.pause ?? 1100, 0)
      audio(500, opts.level ?? 3500)
      post('stop')
    }, opts)
    await advance(700)
  }
  return { page, advance, read, begin, record }
}

test('1/4: invisible, stale and unrelated stop buttons never block the next dictation', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => {
    stopButton().hidden = true
    stopButton().style.visibility = 'hidden'
    stopButton().setAttribute('aria-label', 'Stop reading aloud')
    stopButton().setAttribute('aria-label', 'Stop voice mode')
    const nav = document.querySelector('nav')
    nav.append(stopButton())
  })
  await f.advance(500)
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
  assert.deepEqual((await f.read()).errors, [])
})

test('1: fast completed reply between polls unlocks history and same-chat follow-ups repeatedly', async t => {
  const f = await fixture(t)
  for (let i = 1; i <= 3; i++) {
    await f.record()
    await f.page.evaluate(i => {
      post('get-history')
      assistant('complete', 'Final ' + i)
    }, i)
    await f.advance(1800)
    const r = await f.read()
    assert.equal(r.phase, 'idle')
    assert.equal(r.done.length, i)
    assert.equal(r.done.at(-1).text, 'Final ' + i)
    assert.equal(r.histories.at(-1)?.chat, 'room')
    assert.equal(r.calls.filter(v => v === 'send').length, i)
    assert.equal(r.chat, '/c/room')
  }
  await f.page.evaluate(() => post('list-chats'))
  await f.advance(500)
  assert.equal((await f.read()).chats.at(-1).chats[0].id, 'room')
})

test('1: completion follows the visible answer when old conversations remain mounted', async t => {
  const f = await fixture(t)
  await f.record()
  await f.page.evaluate(() => {
    window.stopGenerating = stopButton()
    assistant('in_progress', 'Partial')
  })
  await f.advance(300)
  await f.page.evaluate(() => {
    const a = document.querySelector('main').lastElementChild
    a.dataset.talvtTurnState = 'complete'
    a.querySelector('.markdown').textContent = 'Final visible answer'
    assistant('in_progress', 'Hidden answer').hidden = true
    window.stopGenerating.hidden = true
  })
  await f.advance(1000)
  const r = await f.read()
  assert.equal(r.phase, 'idle')
  assert.deepEqual(r.done.map(x => x.text), ['Final visible answer'])
})

test('1/4: stale turn state recovers after stop disappears and current actions return', async t => {
  const f = await fixture(t)
  await f.record()
  await f.page.evaluate(() => {
    window.generating = stopButton()
    assistant('in_progress', 'Final answer', true)
  })
  await f.advance(400)
  await f.page.evaluate(() => { generating.remove(); post('get-history') })
  await f.advance(4500)
  assert.equal((await f.read()).phase, 'idle')
  assert.equal((await f.read()).histories.at(-1)?.chat, 'room')
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
})

test('4: a genuine generation pause cannot force completion or enable a second send', async t => {
  const f = await fixture(t)
  await f.record()
  await f.page.evaluate(() => {
    window.generating = stopButton()
    assistant('in_progress', 'First part', true)
  })
  await f.advance(16000)
  assert.equal((await f.read()).done.length, 0)
  await f.begin()
  assert.match((await f.read()).errors.at(-1), /reply still in progress/)
  await f.page.evaluate(() => {
    const a = document.querySelector('main').lastElementChild
    a.querySelector('.markdown').textContent = 'Both parts'
    a.dataset.talvtTurnState = 'complete'
    generating.remove()
  })
  await f.advance(1000)
  const r = await f.read()
  assert.equal(r.phase, 'idle')
  assert.deepEqual(r.done.map(e => e.text), ['Both parts'])
  assert.equal(r.calls.filter(v => v === 'send').length, 1)
})

test('4: refresh cannot stop a real reply, and its completion unlocks the current thread', async t => {
  const f = await fixture(t)
  await f.record()
  await f.page.evaluate(() => { window.generating = stopButton(); assistant() })
  await f.advance(200)
  await f.page.evaluate(() => post('refresh'))
  await f.advance(1500)
  const during = await f.read()
  assert.equal(during.done.length, 0)
  assert.equal(during.histories.at(-1).why, 'refresh')
  assert.equal(during.phase, 'replying')
  await f.begin()
  assert.match((await f.read()).errors.at(-1), /reply still in progress/)
  await f.page.evaluate(() => {
    generating.remove()
    document.querySelector('main').lastElementChild.dataset.talvtTurnState = 'complete'
  })
  await f.advance(1800)
  assert.deepEqual((await f.read()).done.map(e => e.text), ['Answer'])
  await f.begin()
  const r = await f.read()
  assert.equal(r.phase, 'listening')
  assert.equal(r.chat, '/c/room')
  assert.equal(r.calls.filter(v => v === 'send').length, 1)
})

test('4: a second conversation request belongs to the same active response', async t => {
  const f = await fixture(t)
  await f.record()
  await f.page.evaluate(async () => {
    window.generating = stopButton()
    assistant('in_progress', 'Partial')
    await fetch('/backend-api/conversation', { method: 'POST' })
  })
  await f.advance(400)
  await f.page.evaluate(() => fetch('/backend-api/f/conversation', { method: 'POST' }).then(() => {}))
  await f.advance(400)
  assert.equal((await f.read()).done.length, 0)
  await f.page.evaluate(() => {
    const a = document.querySelector('main').lastElementChild
    a.querySelector('.markdown').textContent = 'Finished'
    a.dataset.talvtTurnState = 'complete'
    generating.remove()
  })
  await f.advance(900)
  assert.deepEqual((await f.read()).done.map(e => e.text), ['Finished'])
})

test('1/4: an old mounted reply cannot complete the next turn', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => assistant('complete', 'Previous answer'))
  await f.record()
  await f.page.evaluate(() => {
    const old = document.querySelector('article')
    old.replaceWith(old.cloneNode(true))
  })
  await f.advance(2500)
  assert.equal((await f.read()).done.length, 0)
  await f.page.evaluate(() => assistant('complete', 'Current answer'))
  await f.advance(1100)
  assert.deepEqual((await f.read()).done.map(e => e.text), ['Current answer'])
})

test('4: stalled start returns a retryable error without submitting again', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => { window.__relay.CFG.replyStartTimeoutMs = 2000 })
  await f.record()
  await f.advance(4000)
  assert.match((await f.read()).errors.at(-1), /no reply started/)
  await f.begin()
  const r = await f.read()
  assert.equal(r.phase, 'listening')
  assert.equal(r.calls.filter(v => v === 'send').length, 1)
})

for (const outcome of ['empty', 'nodata', 'network', 'http']) {
  test('5: ' + outcome + ' transcription returns quickly, sends nothing and permits a retry', async t => {
    const f = await fixture(t)
    await f.record({ outcome, level: 3 })
    await f.advance(2200)
    const r = await f.read()
    assert.equal(r.live, false)
    assert.match(r.errors.at(-1), ['empty', 'nodata'].includes(outcome) ? /no speech|transcript empty/i : /transcri/i)
    assert.equal(r.calls.includes('send'), false)
    await f.begin()
    assert.equal((await f.read()).phase, 'listening')
  })
}

test('5: digital silence is discarded only after release', async t => {
  const f = await fixture(t)
  await f.record({ level: 0, pause: 2400, outcome: 'pending' })
  await f.advance(1200)
  const r = await f.read()
  assert.match(r.errors.at(-1), /no speech|transcript empty/i)
  assert.equal(r.live, false)
  assert.equal(r.calls.includes('send'), false)
  assert.equal(r.calls.includes('upload'), false)
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
})

for (const pause of [950, 1100, 8200]) {
  test('5: a ' + pause + ' ms pause before more speech preserves one delayed transcript', async t => {
    const f = await fixture(t)
    await f.record({ pause, delay: 3100 })
    assert.equal((await f.read()).calls.includes('send'), false)
    await f.advance(3500)
    await f.page.evaluate(() => assistant('complete'))
    await f.advance(900)
    const r = await f.read()
    assert.deepEqual(r.calls, ['listen', 'upload', 'send'])
    assert.deepEqual(r.errors, [])
    assert.equal(r.phase, 'idle')
  })
}

test('5: missing transcription expires and its late HTTP response cannot authorize another draft', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => { window.__relay.CFG.transcriptTimeoutMs = 1400 })
  await f.record({ outcome: 'pending' })
  await f.advance(1500)
  assert.match((await f.read()).errors.at(-1), /transcri/i)
  await f.page.evaluate(() => { window.oldResult = resolveOld })
  await f.record({ outcome: 'pending' })
  await f.page.evaluate(() => {
    document.getElementById('prompt-textarea').value = 'Obsolete draft'
    document.getElementById('send').hidden = false
    oldResult()
  })
  await f.advance(2100)
  const r = await f.read()
  assert.equal(r.calls.includes('send'), false)
  assert.equal(r.errors.length, 2)
})

test('5: cancellation during send-button wait cannot send a later turn', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => { document.getElementById('send').disabled = true })
  await f.record()
  await f.page.evaluate(() => { post('cancel'); document.getElementById('send').disabled = false })
  await f.advance(800)
  assert.equal((await f.read()).calls.includes('send'), false)
  assert.equal((await f.read()).phase, 'idle')
})

test('4: a pending response stream protects long tool calls even when the stop control vanishes', async t => {
  const f = await fixture(t)
  await f.record({ reply: 'open' })
  await f.page.evaluate(async () => {
    await fetch('/backend-api/f/conversation', { method: 'POST' })
    window.generating = stopButton()
    assistant('in_progress', 'First part', true)
  })
  await f.advance(200)
  await f.page.evaluate(() => generating.remove())
  await f.advance(16000)
  assert.equal((await f.read()).done.length, 0)
  await f.page.evaluate(() => {
    document.querySelector('.markdown').textContent = 'Last part'
    finishStream()
  })
  await f.advance(2400)
  assert.deepEqual((await f.read()).done.map(e => e.text), ['Last part'])
})

test('8: a complete marker cannot end an open stream or lose the final text during a hold', async t => {
  const f = await fixture(t)
  await f.record({ reply: 'open' })
  await f.page.evaluate(async () => {
    await fetch('/backend-api/f/conversation', { method: 'POST' })
    window.generating = stopButton()
    window.answer = assistant('in_progress', 'First half', true)
    document.querySelector('#mic').hidden = true
    post('get-history')
  })
  await f.advance(400)
  await f.page.evaluate(() => {
    generating.remove()
    answer.dataset.talvtTurnState = 'complete'
  })
  await f.advance(1200)
  await f.begin()
  await f.advance(6700)
  const paused = await f.read()
  assert.deepEqual(paused.done, [])
  assert.equal(paused.phase, 'replying')
  assert.deepEqual(paused.histories, [])
  assert.deepEqual(paused.errors, ['reply still in progress'])
  assert.deepEqual(paused.calls, ['listen', 'upload', 'send'])
  await f.page.evaluate(() => {
    post('cancel') // late release of a rejected hold cannot discard the previous answer
    document.querySelector('#mic').hidden = false
    finalEvent()
  })
  await f.advance(200)
  await f.page.evaluate(() => { answer.querySelector('.markdown').textContent = 'First half and the ending' })
  await f.advance(1500)
  const end = await f.read()
  assert.deepEqual(end.done.map(e => e.text), ['First half and the ending'])
  assert.equal(end.histories.at(-1)?.turns.at(-1).reply, 'First half and the ending')
  await f.begin()
  await f.page.evaluate(() => finishStream())
  await f.advance(300)
  const next = await f.read()
  assert.equal(next.phase, 'listening')
  assert.deepEqual(next.calls, ['listen', 'upload', 'send', 'listen'])
  assert.equal(next.chat, '/c/room')
})

test('8: a reply without a tracked stream waits through a temporary composer gap', async t => {
  const f = await fixture(t)
  await f.record()
  await f.page.evaluate(() => {
    window.generating = stopButton()
    assistant('complete', 'First half', true)
    document.querySelector('#mic').disabled = true
  })
  await f.advance(400)
  await f.page.evaluate(() => generating.remove())
  await f.advance(3000)
  assert.deepEqual((await f.read()).done, [])
  await f.page.evaluate(() => {
    document.querySelector('.markdown').textContent = 'Whole answer'
    document.querySelector('#mic').disabled = false
  })
  await f.advance(700)
  assert.deepEqual((await f.read()).done.map(e => e.text), ['Whole answer'])
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
})

test('8: a returning mobile Dictate control is used immediately and only once', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => {
    const mic = document.querySelector('#mic')
    mic.hidden = true
    mic.style.position = 'fixed'
    for (const attrs of ['disabled', 'aria-disabled="true"', 'inert', 'style="visibility:hidden"', 'aria-hidden="true"']) {
      document.body.insertAdjacentHTML('afterbegin', '<button aria-label="Dictate" ' + attrs + '>Old</button>')
    }
    document.body.insertAdjacentHTML('afterbegin', '<button aria-label="Voice mode">Voice</button>')
    document.querySelectorAll('button:not([id])').forEach(b => { b.onclick = () => calls.push('wrong') })
    setTimeout(() => { mic.hidden = false }, 400)
  })
  await f.begin()
  await f.advance(500)
  const r = await f.read()
  assert.equal(r.phase, 'listening')
  assert.deepEqual(r.calls, ['listen'])
})

test('8: a renewed generation while waiting for Dictate refuses the hold without clicking', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => { document.querySelector('#mic').hidden = true })
  await f.begin()
  await f.page.evaluate(() => {
    window.generating = stopButton()
    document.querySelector('#mic').hidden = false
  })
  await f.advance(3500)
  const r = await f.read()
  assert.deepEqual(r.calls, [])
  assert.deepEqual(r.errors, ['reply still in progress'])
  assert.equal(r.live, false)
  await f.page.evaluate(() => generating.remove())
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
})

test('8: missing Dictate is bounded, cancellation is final and a later hold retries cleanly', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => { document.querySelector('#mic').hidden = true })
  await f.begin()
  await f.advance(6500)
  const failed = await f.read()
  assert.equal(failed.phase, 'error')
  assert.match(failed.errors.at(-1), /dictation unavailable.*retry/i)
  assert.equal(failed.live, false)
  await f.begin()
  await f.page.evaluate(() => post('cancel'))
  await f.page.evaluate(() => { document.querySelector('#mic').hidden = false })
  await f.advance(6600)
  assert.deepEqual((await f.read()).calls, [])
  await f.begin()
  assert.deepEqual((await f.read()).calls, ['listen'])
})

test('8: a missing control cannot suppress a finished answer indefinitely', async t => {
  const f = await fixture(t)
  await f.record()
  await f.page.evaluate(() => {
    document.querySelector('#mic').hidden = true
    assistant('complete', 'Final despite missing Dictate')
  })
  await f.advance(12700)
  assert.deepEqual((await f.read()).done.map(e => e.text), ['Final despite missing Dictate'])
  await f.page.evaluate(() => { document.querySelector('#mic').hidden = false })
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
})

test('8: navigation during a pending hold cannot click or clear the new conversation', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => { document.querySelector('#mic').hidden = true })
  await f.begin()
  await f.page.evaluate(() => {
    history.pushState(null, '', '/c/other')
    document.querySelector('#prompt-textarea').value = 'Unsaved phone draft'
    document.querySelector('#mic').hidden = false
  })
  await f.advance(3500)
  const r = await f.read()
  assert.deepEqual(r.calls, [])
  assert.deepEqual(r.errors, ['page shows another chat'])
  assert.equal(r.live, false)
  assert.equal(await f.page.inputValue('#prompt-textarea'), 'Unsaved phone draft')
})

test('8: a leftover recording is cancelled once before starting a fresh hold', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => {
    document.querySelector('#mic').hidden = true
    document.querySelector('#cancel').hidden = false
  })
  await f.begin()
  await f.advance(400)
  const r = await f.read()
  assert.equal(r.phase, 'listening')
  assert.deepEqual(r.calls, ['cancel', 'listen'])
})

test('1: no turn attribute or action controls still recovers with a stable answer and ready composer', async t => {
  const f = await fixture(t)
  await f.record()
  await f.page.evaluate(() => assistant(null, 'Plain answer'))
  await f.advance(13500)
  assert.deepEqual((await f.read()).done.map(e => e.text), ['Plain answer'])
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
})

test('4: failed reply request with no text releases the session without a duplicate click', async t => {
  const f = await fixture(t)
  await f.record({ reply: 'failed' })
  await f.page.evaluate(() => fetch('/backend-api/f/conversation', { method: 'POST' }).then(() => {}))
  await f.advance(3000)
  const r = await f.read()
  assert.equal(r.done.length, 0)
  assert.match(r.errors.at(-1), /no reply/i)
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
  assert.equal((await f.read()).calls.filter(x => x === 'send').length, 1)
})

test('5: a successful but unrecognized response with no draft is bounded', async t => {
  const f = await fixture(t)
  await f.record({ outcome: 'unknown' })
  await f.advance(5500)
  const r = await f.read()
  assert.equal(r.live, false)
  assert.match(r.errors.at(-1), /transcript/i)
  assert.equal(r.calls.includes('send'), false)
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
})

test('5: a draft from a different turn cannot substitute for a slow matching transcript', async t => {
  const f = await fixture(t)
  await f.record({ text: 'Current', delay: 3500 })
  await f.page.evaluate(() => {
    document.getElementById('prompt-textarea').value = 'Older result'
    document.getElementById('send').hidden = false
  })
  await f.advance(1200)
  assert.equal((await f.read()).calls.includes('send'), false)
  await f.advance(2400)
  assert.equal((await f.read()).calls.filter(x => x === 'send').length, 1)
})

test('5: a voice settings POST cannot authorize a draft during an outstanding dictation', async t => {
  const f = await fixture(t)
  await f.record({ outcome: 'pending' })
  await f.page.evaluate(async () => {
    window.next = { text: 'Wrong draft' }
    document.getElementById('prompt-textarea').value = 'Wrong draft'
    document.getElementById('send').hidden = false
    await fetch('/backend-api/voice/settings', { method: 'POST' })
  })
  await f.advance(1500)
  assert.equal((await f.read()).phase, 'transcribing')
  assert.equal((await f.read()).calls.includes('send'), false)
  await f.page.evaluate(() => post('cancel'))
  await f.advance(500)
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
})

test('1/4: a terminal event ends a settled reply even if its HTTP connection stays open', async t => {
  const f = await fixture(t)
  await f.record({ reply: 'open' })
  await f.page.evaluate(async () => {
    await fetch('/backend-api/conversation', { method: 'POST' })
    assistant('in_progress', 'Ready', true)
    finalEvent()
  })
  await f.advance(2500)
  assert.deepEqual((await f.read()).done.map(e => e.text), ['Ready'])
  await f.begin()
  await f.page.evaluate(() => finishStream())
  await f.advance(500)
  assert.equal((await f.read()).phase, 'listening')
  assert.equal((await f.read()).done.length, 1)
})

test('5: a late automatic history snapshot cannot erase the no-speech hint', async t => {
  const f = await fixture(t)
  await f.begin()
  await f.page.evaluate(() => {
    window.next = { outcome: 'empty' }
    post('get-history')
    dispatchEvent(new MessageEvent('message', { data: { g2pcm: new Int16Array(32000).fill(1).buffer } }))
    post('stop')
  })
  await f.advance(1200)
  const result = await f.read()
  assert.match(result.errors.at(-1), /no speech/i)
  assert.equal(result.histories.length, 0)
  await f.page.evaluate(() => post('get-history'))
  await f.advance(1200)
  assert.equal((await f.read()).histories.at(-1)?.chat, 'room')
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
})

test('5: navigation queued across two silent attempts cannot clear the second retry hint', async t => {
  const f = await fixture(t)
  await f.page.evaluate(() => history.replaceState({}, '', '/c/room/'))
  await f.record({ level: 0 })
  await f.record({ outcome: 'empty' })
  await f.advance(1000)
  const result = await f.read()
  assert.equal(result.errors.length, 2)
  assert.equal(result.histories.length, 0)
  assert.equal(result.calls.includes('send'), false)
  await f.begin()
  assert.equal((await f.read()).phase, 'listening')
})

// Drive the same peer and get-history events that the 0.6.2 plugin produces.
// Clock and DOM are local. A delayed button simulates an in-flight SPA switch.
async function exitFixture(t, { delay = 0, connected = true } = {}) {
  const f = await fixture(t)
  await f.page.evaluate(delay => {
    const button = document.createElement('button')
    button.dataset.testid = 'create-new-chat-button'
    button.onclick = () => {
      calls.push('new-chat')
      if (window.blockNewChat) return
      setTimeout(() => {
        history.pushState({}, '', '/')
        document.querySelector('main').replaceChildren()
      }, delay)
    }
    document.querySelector('nav').append(button)
    window.connectHud = sameLaunch => {
      post('peer', { glasses: true, page: true, sameLaunch })
      post('get-history')
    }
    window.disconnectHud = () => post('peer', { glasses: false, page: true })
  }, delay)
  f.connect = (same = false) => f.page.evaluate(same => connectHud(same), same)
  f.exit = () => f.page.evaluate(() => disconnectHud())
  if (connected) {
    await f.connect()
    await f.advance(700)
    await f.page.evaluate(() => { eventsLog.length = 0 })
  }
  return f
}

test('exit: initial page and incidental peer notices cannot schedule a reset', async t => {
  const f = await exitFixture(t, { connected: false })
  await f.exit()
  await f.advance(6000)
  await f.connect()
  await f.page.evaluate(() => post('peer', { glasses: true, page: true }))
  await f.advance(6000)
  const r = await f.read()
  assert.deepEqual(r.calls, [])
  assert.equal(r.chat, '/c/room')
  assert.equal(r.histories.at(-1).chat, 'room')
})

test('exit: resets once at five seconds, then normal launch takes only the existing history wait', async t => {
  const f = await exitFixture(t)
  await f.exit()
  await f.advance(2500)
  await f.exit() // another peer leaves while the glasses are absent
  await f.advance(2499)
  assert.deepEqual((await f.read()).calls, [])
  await f.advance(1)
  assert.deepEqual((await f.read()).calls, ['new-chat'])
  await f.advance(1000)
  await f.page.evaluate(() => { eventsLog.length = 0 })
  await f.connect()
  await f.advance(610)
  const r = await f.read()
  assert.equal(r.chat, '/')
  assert.ok(r.histories.length > 0)
  assert.ok(r.histories.every(h => h.chat === null && !h.turns.length))
  assert.deepEqual(r.calls, ['new-chat'])
  assert.equal(r.live, false)
  assert.deepEqual(r.errors, [])
})

test('exit: a retry by the same launch preserves the chat and cancels only its own timer', async t => {
  const f = await exitFixture(t)
  await f.exit()
  await f.advance(4999)
  await f.connect(true)
  await f.advance(5500)
  let r = await f.read()
  assert.deepEqual(r.calls, [])
  assert.equal(r.histories.at(-1).chat, 'room')
  await f.exit()
  await f.advance(5700)
  r = await f.read()
  assert.deepEqual(r.calls, ['new-chat'])
  assert.equal(r.chat, '/')
})

test('exit: a fresh launch during grace accelerates reset and blocks stale snapshots', async t => {
  const f = await exitFixture(t, { delay: 900 })
  await f.page.evaluate(() => post('get-history'))
  await f.exit()
  await f.advance(100)
  await f.connect()
  await f.advance(700)
  assert.deepEqual((await f.read()).calls, ['new-chat'])
  assert.deepEqual((await f.read()).histories, [])
  await f.advance(1000)
  const r = await f.read()
  assert.deepEqual(r.histories.map(h => [h.why, h.chat]), [['new-chat', null]])
  await f.page.evaluate(() => post('start', { chat: null }))
  await f.advance(6000)
  assert.equal((await f.read()).phase, 'listening')
  assert.deepEqual((await f.read()).calls, ['new-chat', 'listen'])
})

test('exit: reconnect during navigation shares one operation and only publishes the blank result', async t => {
  const f = await exitFixture(t, { delay: 1800 })
  await f.exit()
  await f.advance(5200)
  await f.connect()
  await f.page.evaluate(() => { post('get-history'); post('new-chat') })
  await f.advance(1000)
  assert.deepEqual((await f.read()).histories, [])
  await f.advance(1600)
  const r = await f.read()
  assert.deepEqual(r.calls, ['new-chat'])
  assert.deepEqual(r.histories.map(h => h.chat), [null])
  assert.deepEqual(r.errors, [])
})

test('exit: a blank page requires no click, even when reopening immediately', async t => {
  const f = await exitFixture(t)
  await f.page.evaluate(() => history.pushState({}, '', '/'))
  await f.exit()
  await f.connect()
  await f.advance(6500)
  const r = await f.read()
  assert.deepEqual(r.calls, [])
  assert.equal(r.histories.at(-1).chat, null)
  assert.deepEqual(r.histories.at(-1).turns, [])
})

test('exit: finish a submitted reply before switching, including across a new launch', async t => {
  const f = await exitFixture(t)
  await f.record()
  await f.page.evaluate(() => {
    window.stopControl = stopButton()
    window.answer = assistant('in_progress', 'still going')
  })
  await f.exit()
  await f.advance(6000)
  await f.connect()
  await f.advance(900)
  let r = await f.read()
  assert.equal(r.phase, 'replying')
  assert.deepEqual(r.histories, [])
  assert.deepEqual(r.calls, ['listen', 'upload', 'send'])
  await f.page.evaluate(() => {
    stopControl.remove()
    answer.dataset.talvtTurnState = 'complete'
    answer.querySelector('.markdown').textContent = 'Final'
  })
  await f.advance(2000)
  r = await f.read()
  assert.equal(r.phase, 'idle')
  assert.equal(r.done.at(-1)?.text, 'Final')
  assert.deepEqual(r.calls, ['listen', 'upload', 'send', 'new-chat'])
  assert.deepEqual(r.histories.map(h => h.chat), [null])
})

test('exit: a failed preparation leaves ordinary startup fallback available', async t => {
  const f = await exitFixture(t)
  await f.page.evaluate(() => { window.blockNewChat = true })
  await f.exit()
  await f.advance(9500)
  await f.connect()
  await f.advance(650)
  const r = await f.read()
  assert.deepEqual(r.errors, [])
  assert.equal(r.histories.at(-1).chat, 'room')
  await f.page.evaluate(() => { window.blockNewChat = false; post('new-chat') })
  await f.advance(1000)
  assert.equal((await f.read()).histories.at(-1).chat, null)
  assert.deepEqual((await f.read()).calls, ['new-chat', 'new-chat'])
})

test('exit: unsubmitted audio is canceled, never transcribed or sent', async t => {
  const f = await exitFixture(t)
  await f.begin()
  await f.exit()
  await f.advance(6000)
  const r = await f.read()
  assert.deepEqual(r.calls, ['listen', 'cancel', 'new-chat'])
  assert.equal(r.live, false)
  assert.equal(r.phase, 'idle')
})

test('exit: a phone-side conversation switch is left alone until normal launch fallback', async t => {
  const f = await exitFixture(t)
  await f.exit()
  await f.page.evaluate(() => history.pushState({}, '', '/c/phone'))
  await f.advance(6000)
  await f.connect()
  await f.advance(650)
  const r = await f.read()
  assert.deepEqual(r.calls, [])
  assert.equal(r.histories.at(-1).chat, 'phone')
})

test('exit: losing the page connection invalidates old reset work', async t => {
  const f = await exitFixture(t)
  await f.exit()
  await f.page.evaluate(() => post('bridge', { s: 'closed, retry in 1 s' }))
  await f.advance(6000)
  await f.connect()
  await f.advance(650)
  assert.deepEqual((await f.read()).calls, [])
  assert.equal((await f.read()).histories.at(-1).chat, 'room')
})

test('exit: a first prompt may gain its chat ID and finish between path checks', async t => {
  const f = await exitFixture(t)
  await f.page.evaluate(() => history.pushState({}, '', '/'))
  await f.advance(400)
  await f.record({ chat: null })
  await f.exit()
  await f.advance(50)
  await f.page.evaluate(() => {
    history.pushState({}, '', '/c/first')
    assistant('complete', 'Quick reply')
  })
  await f.advance(6100)
  const r = await f.read()
  assert.equal(r.done.at(-1)?.text, 'Quick reply')
  assert.deepEqual(r.calls, ['listen', 'upload', 'send', 'new-chat'])
  assert.equal(r.chat, '/')
})

test('exit: a draft written on the phone during grace is preserved', async t => {
  const f = await exitFixture(t)
  await f.exit()
  await f.page.evaluate(() => { document.querySelector('textarea').value = 'Unsent' })
  await f.advance(6000)
  assert.equal((await f.read()).chat, '/c/room')
  assert.equal(await f.page.locator('textarea').inputValue(), 'Unsent')
  assert.deepEqual((await f.read()).calls, [])
})

test('exit: a released prompt waiting for transcription still sends exactly once', async t => {
  const f = await exitFixture(t)
  await f.record({ delay: 7000 })
  assert.equal((await f.read()).phase, 'transcribing')
  await f.exit()
  await f.advance(5400)
  assert.deepEqual((await f.read()).calls, ['listen', 'upload'])
  await f.advance(2000)
  assert.equal((await f.read()).phase, 'replying')
  await f.page.evaluate(() => { assistant('complete', 'Final') })
  await f.advance(2000)
  const r = await f.read()
  assert.deepEqual(r.calls, ['listen', 'upload', 'send', 'new-chat'])
  assert.deepEqual(r.done.map(a => a.text), ['Final'])
})

test('exit: a release already received while the page mic opens is not a dropped hold', async t => {
  const f = await exitFixture(t)
  await f.page.evaluate(() => {
    const button = document.querySelector('#mic')
    const open = button.onclick
    button.onclick = () => setTimeout(open, 900)
  })
  await f.begin()
  assert.equal((await f.read()).phase, 'starting')
  await f.page.evaluate(() => {
    dispatchEvent(new MessageEvent('message', { data: { g2pcm: new Int16Array(16000).fill(3200).buffer } }))
    post('stop')
    disconnectHud()
  })
  await f.advance(2000)
  assert.equal((await f.read()).phase, 'replying')
  await f.page.evaluate(() => { assistant('complete', 'Final') })
  await f.advance(4000)
  assert.deepEqual((await f.read()).calls, ['listen', 'upload', 'send', 'new-chat'])
})
