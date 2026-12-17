// Experiment 3: can the reply be read reliably, and when is it finished?
//
// Watches chatgpt.com passively. For each turn it streams the last assistant
// message's text from the DOM and timestamps the "finished" signals:
//   complete - the turn's data-talvt-turn-state attribute becomes "complete"
//   stop     - the stop-generating button goes away
//   actions  - the turn's copy button appears
//   stable   - the text has not changed for STABLE_MS
//   sse      - the page's own /backend-api/.../conversation response stream ends
// It also logs every turn-state value and every button label that appears or
// disappears during the turn, so the stop button's label can be learned.
// It also rebuilds the reply text from that stream as a cross-check. It never
// types, clicks or sends anything; you send messages by hand.
//
// Loaded after synth-mic.js and logs into its panel. Selectors live in one
// object so a changed chatgpt.com front end can be patched in one place.
(() => {
  if (window.__replyWatch) return

  // First selectors in each list: chatgpt.com as of 2026-11-07 (no data-testid
  // left). Button labels follow the UI language, so English and Chinese are both
  // listed; the turn-state attribute doesn't, which is why it decides "done".
  // The last selector in each list is the older layout, kept for the mock.
  const SEL = {
    assistant: '[data-content-search-unit-key$=":assistant"], [data-message-author-role="assistant"]',
    assistantText: '[data-markdown-text-style="assistant-message"], .markdown',
    user: '[data-content-search-unit-key$=":user"], [data-message-author-role="user"]',
    turnState: '[data-talvt-turn-state]',
    stop: 'button[aria-label^="Stop"], button[aria-label="停止"], [data-testid="stop-button"]',
    copy: 'button[aria-label="Copy"], button[aria-label="复制"], [data-testid="copy-turn-action-button"]',
    turn: '[data-content-search-turn-key], [data-turn-key], article, [data-testid^="conversation-turn"]',
  }
  const SSE_SAMPLE = 40 // raw events kept per turn, for learning the stream format
  const COMPLETE_GRACE_MS = 300 // let the last DOM update land after turn-state flips
  const COMPOSER_GRACE_MS = 12000 // fallback for layouts without a recognizable Dictate button
  const opts = { logButtons: false } // __replyWatch.opts.logButtons = true to log every button label change
  // relay-main.js sets these to forward the reply to the glasses.
  const hooks = { onStart: null, onUpdate: null, onDone: null, composerReady: null }
  const STABLE_MS = 1500
  const POLL_MS = 100
  const CONVERSATION_URL = /\/backend-api\/(f\/)?conversation(\?|$)/

  const log = (...a) => (window.__synthMic?.log ?? console.log)('[reply]', ...a)
  const utf8Bytes = s => new TextEncoder().encode(s).length
  const now = () => performance.now()

  const turns = []
  let turn = null // the turn being watched
  let armed = null // snapshot taken before the relay clicks Send

  // Inactive chats and desktop controls can stay mounted on a mobile page.
  // A fixed-position button can be visible even with a null offsetParent.
  function visible(el) {
    if (!el || el.closest('nav, aside, [hidden], [inert], [aria-hidden="true"]') || !el.getClientRects().length) return false
    const style = getComputedStyle(el)
    return style.visibility === 'visible' && style.opacity !== '0'
  }

  function generating() {
    return [...document.querySelectorAll(SEL.stop)].some(b => {
      if (!visible(b) || b.disabled || b.getAttribute('aria-disabled') === 'true') return false
      const label = (b.getAttribute('aria-label') ?? '').trim()
      if (/dictation|听写|read|speech|voice|recording|playback/i.test(label)) return false
      return b.dataset.testid === 'stop-button' ||
        /^(?:Stop(?:$|[ (]+(?:generating|streaming|response|answering|responding|thinking|esc)\b)|停止(?:生成|回复)?$)/i.test(label)
    })
  }

  const stateOf = el => (el.closest(SEL.turnState) ?? el.closest(SEL.turn)?.querySelector(SEL.turnState))?.dataset.talvtTurnState ?? null
  const messageId = el => el.closest('[data-message-id]')?.dataset.messageId ?? el.querySelector('[data-message-id]')?.dataset.messageId
  function snapshot(relayId) {
    const existing = new Set(document.querySelectorAll(SEL.assistant))
    return { relayId, existing, ids: new Set([...existing].map(messageId).filter(Boolean)) }
  }

  // Only a visible answer after the latest question can belong to this send.
  // Retain its identity through the in_progress -> complete transition.
  function replyElement(t) {
    const all = [...document.querySelectorAll(SEL.user + ', ' + SEL.assistant)]
    for (let i = all.length - 1; i >= 0; i--) {
      const el = all[i]
      if (!visible(el)) continue
      if (el.matches(SEL.user)) return null
      if (el === t.el || (t.relayId == null && stateOf(el) === 'in_progress')) return el
      if (!t.existing.has(el) && !t.ids.has(messageId(el))) return el
      return null
    }
    return null
  }
  const textOf = el => (el.querySelector(SEL.assistantText) ?? el).innerText.trim()
  const buttonLabels = () => new Set([...document.querySelectorAll('button[aria-label]')].map(b => b.getAttribute('aria-label')))

  function startTurn(reason) {
    if (turn && !turn.done) finishTurn('superseded')
    turn = {
      n: turns.length + 1,
      reason,
      t0: now(),
      ...(armed ?? snapshot(null)),
      el: null,
      text: '',
      firstTextAt: null,
      lastChangeAt: null,
      updates: 0,
      signals: {},
      sseText: null,
      sseEvents: 0,
      requests: 0,
      pendingStream: false,
      lastBeat: now(),
      labels: buttonLabels(),
      state: null,
      sseSample: [],
      done: false,
    }
    armed = null
    turns.push(turn)
    log(`#${turn.n} turn started (${reason})`)
    hooks.onStart?.(turn)
  }

  function mark(signal) {
    if (!turn || turn.signals[signal] != null) return
    turn.signals[signal] = Math.round(now() - turn.t0)
    log(`#${turn.n} signal ${signal} at ${turn.signals[signal]} ms, text ${turn.text.length} chars`)
  }

  const inFlight = t => t.pendingStream || t.state === 'in_progress'

  // A single message can say "complete" during a longer, multi-step turn.
  // Keep the same relay ID until the stream ends, even across a Stop gap.
  function checkDone(stopping, el) {
    const s = turn.signals
    if (stopping || turn.pendingStream) return
    const elapsed = now() - turn.t0
    if (!turn.text) {
      if (turn.failedAt != null && now() - turn.failedAt >= STABLE_MS) finishTurn('request failed')
      else if (s.stop != null && elapsed - s.stop >= 15000) finishTurn('stopped without text')
      return
    }
    if (!el) return // the page may be replacing the partial answer
    // Let the DOM catch up even when "complete" preceded the terminal event.
    const stillFor = elapsed - Math.max(turn.lastChangeAt - turn.t0, s.stop ?? 0, s.sse ?? 0)
    if (stillFor < COMPLETE_GRACE_MS) return
    const complete = s.complete != null && elapsed - s.complete >= COMPLETE_GRACE_MS
    if (!complete && stillFor < STABLE_MS) return
    const stopped = s.stop != null && elapsed - s.stop >= (turn.state === 'in_progress' ? STABLE_MS : COMPLETE_GRACE_MS)
    const closed = s.sse != null && turn.sseEnd === 'closed'
    const ready = hooks.composerReady?.()
    // Without a tracked stream, a disappearing Stop button and a missing
    // composer can be the gap between two parts of the same answer. Bound
    // the wait so a changed button label cannot permanently block the HUD.
    if (!ready && stillFor < (closed ? STABLE_MS : COMPOSER_GRACE_MS)) return
    if (complete) return finishTurn('complete')
    mark('stable')
    // A frozen state attribute requires independent end-of-turn evidence.
    if (s.actions != null && (stopped || closed) && (ready || turn.state !== 'in_progress')) return finishTurn('actions + generation ended')
    if (closed && stopped) return finishTurn('stop + stream closed')
    if (stillFor >= 5000 && ready && (stopped || s.actions != null || closed)) return finishTurn('composer ready')
    if (turn.state === 'in_progress') return
    // Some layouts expose just a visible answer and an available composer.
    if (stillFor >= COMPOSER_GRACE_MS && ready && turn.el?.isConnected) finishTurn('settled answer + composer ready')
  }

  function finishTurn(reason) {
    if (!turn || turn.done) return
    turn.done = true
    const t = turn
    const sseMatch = t.sseText == null ? 'n/a' : t.sseText.trim() === t.text ? 'exact' : `differs (sse ${t.sseText.trim().length} chars)`
    log(
      `#${t.n} DONE (${reason}): ${t.text.length} chars / ${utf8Bytes(t.text)} UTF-8 bytes, ` +
        `${t.updates} DOM updates, first text ${t.firstTextAt ?? '-'} ms, ` +
        `signals ${JSON.stringify(t.signals)}, sse events ${t.sseEvents}, sse text ${sseMatch}`,
    )
    hooks.onDone?.(t, reason)
  }

  const selectorCounts = () => Object.fromEntries(Object.entries(SEL).map(([k, q]) => [k, document.querySelectorAll(q).length]))

  // Polling is simpler and more robust than reasoning about which mutation
  // touched what; 100 ms is well under the glasses' useful refresh rate.
  const seenErrors = new Set()
  function safePoll() {
    try {
      poll()
    } catch (err) {
      const msg = String(err?.stack ?? err).split('\n').slice(0, 2).join(' | ')
      if (!seenErrors.has(msg)) {
        seenErrors.add(msg)
        log(`poll error: ${msg}`)
      }
    }
  }

  function poll() {
    const stopVisible = generating()
    // A fast response can appear between polls without a visible Stop
    // transition or a recognized fetch. Only do the DOM fallback when armed.
    if (armed && (stopVisible || replyElement(armed))) startTurn(stopVisible ? 'stop button appeared' : 'new assistant message')
    else if (stopVisible && (!turn || turn.done)) startTurn('stop button appeared')
    if (!turn || turn.done) return

    // Read the text before checking signals, so each signal logs the text it saw.
    const el = replyElement(turn)
    if (el) {
      turn.el = el
      const text = textOf(el)
      if (text !== turn.text) {
        turn.text = text
        turn.updates++
        turn.lastChangeAt = now()
        turn.firstTextAt ??= Math.round(now() - turn.t0)
        delete turn.signals.stable // text moved again
        hooks.onUpdate?.(turn)
      }
      const article = el.closest(SEL.turn) ?? el.parentElement
      if (article && [...article.querySelectorAll(SEL.copy)].some(visible)) mark('actions')
      else delete turn.signals.actions
      const state = stateOf(el)
      if (state !== turn.state) {
        log(`#${turn.n} turn-state ${turn.state ?? '(none)'} → ${state ?? '(none)'} at ${Math.round(now() - turn.t0)} ms`)
        turn.state = state
      }
      if (state === 'complete' && turn.text) mark('complete')
      else delete turn.signals.complete
    }
    if (opts.logButtons) {
      const labels = buttonLabels()
      const added = [...labels].filter(l => !turn.labels.has(l))
      const removed = [...turn.labels].filter(l => !labels.has(l))
      if (added.length || removed.length) {
        log(`#${turn.n} buttons at ${Math.round(now() - turn.t0)} ms: +${JSON.stringify(added)} -${JSON.stringify(removed)}`)
      }
      turn.labels = labels
    }
    if (stopVisible) {
      turn.sawStop = true
      delete turn.signals.stop
    } else if (turn.sawStop) mark('stop')
    // While a turn is open, say every 3 s what the selectors see, so a changed
    // page structure shows up in the log instead of as silence.
    if (now() - turn.lastBeat > 3000) {
      turn.lastBeat = now()
      log(`#${turn.n} waiting ${Math.round((now() - turn.t0) / 1000)} s: ${JSON.stringify(selectorCounts())}, reply ${el ? `${turn.text.length} chars` : 'not found'}`)
    }
    checkDone(stopVisible, el)
  }

  // Passive copy of the page's own response stream (Response.clone()).
  // Format seen on 2026-11-07 ("v1" delta encoding, undocumented): each event
  // is an op {p, o, v}; a missing p or o repeats the previous event's; o
  // "patch" (or a bare array v) holds a list of ops; a whole message arrives as
  // {v: {message}} or {p: "", o: "add", v: {message}}. Only appends to
  // /message/content/parts/N of an assistant text message are reply text;
  // metadata paths such as model_dil_v2/fallbackMarkdown repeat the same text.
  async function readSse(res, t, terminal) {
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    let text = ''
    let end = 'closed'
    let lastP = null
    let lastO = null
    const PART = /^\/message\/content\/parts\/\d+$/
    const takeMessage = m => {
      if (m?.author?.role === 'assistant' && m.content?.content_type === 'text' && Array.isArray(m.content.parts)) {
        text = m.content.parts.filter(x => typeof x === 'string').join('')
      }
    }
    // A patch container (o "patch", or a bare array v) doesn't change the
    // inherited p/o; the ops inside it do.
    const takeOp = op => {
      if (op == null || typeof op !== 'object') return
      if (Array.isArray(op.v) && (op.o === 'patch' || op.o == null)) return op.v.forEach(takeOp)
      const p = op.p ?? lastP
      const o = op.o ?? lastO
      lastP = p
      lastO = o
      if (op.v?.message) takeMessage(op.v.message)
      else if (o === 'append' && typeof op.v === 'string' && PART.test(p ?? '')) text += op.v
    }
    const take = obj => (obj?.message ? takeMessage(obj.message) : takeOp(obj))
    for (;;) {
      let chunk
      try {
        chunk = await reader.read()
      } catch (err) {
        // chatgpt.com aborts the request itself once it has the whole reply.
        if (err?.name !== 'AbortError') throw err
        end = 'aborted by page'
        break
      }
      const { value, done } = chunk
      if (done) break
      buf = (buf + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue
          const data = line.slice(5).trim()
          t.sseEvents++
          if (t.sseSample.length < SSE_SAMPLE) t.sseSample.push(data.slice(0, 300))
          if (data === '[DONE]') {
            terminal()
            continue
          }
          try {
            take(JSON.parse(data))
          } catch {
            // non-JSON keepalive or unknown event
          }
        }
      }
    }
    return { end, text }
  }

  const realFetch = window.fetch
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET')
    if (method !== 'POST' || !CONVERSATION_URL.test(new URL(url, location.href).pathname + '?')) {
      return realFetch.call(this, input, init)
    }
    // Bind the request before awaiting headers. One submitted prompt can
    // initiate several requests. Late headers must not open another turn.
    if (armed || !turn || turn.done) startTurn('conversation request')
    const t = turn
    const seq = ++t.requests
    t.pendingStream = true
    delete t.failedAt
    delete t.signals.sse
    const current = () => turn === t && !t.done && t.requests === seq
    const ended = failed => {
      if (!current()) return
      t.pendingStream = false
      if (failed) t.failedAt = now()
    }
    let res
    try {
      res = await realFetch.call(this, input, init)
    } catch (err) {
      ended(true)
      throw err
    }
    try {
      if (current() && res.ok && res.body && /event-stream/.test(res.headers.get('content-type') ?? '')) {
        // The final event may precede HTTP EOF by a long time. Continue
        // draining only the cloned response, leaving the page in control.
        readSse(res.clone(), t, () => {
          if (!current()) return
          ended(false)
          t.sseEnd = 'closed'
          mark('sse')
        })
          .then(({ end, text }) => {
            if (!current()) return
            ended(false)
            if (t.signals.sse == null) t.sseEnd = end
            t.sseText = text
            mark('sse')
          })
          .catch(() => ended(true))
      } else ended(!res.ok)
    } catch {
      ended(false)
    }
    return res
  }

  function start() {
    setInterval(safePoll, POLL_MS)
    log(`watching; ${document.querySelectorAll(SEL.user).length} user / ${document.querySelectorAll(SEL.assistant).length} assistant messages on page`)
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true })
  else start()

  // Console helpers for when the selectors stop matching:
  //   __replyWatch.diagnose()          what the page exposes (testids, roles, button labels)
  //   __replyWatch.locate('some words') the attributes around the element showing that text
  function describe(el) {
    const attrs = [...el.attributes]
      .filter(a => a.name.startsWith('data-') || ['id', 'role', 'aria-label'].includes(a.name))
      .map(a => `${a.name}="${a.value.slice(0, 40)}"`)
    const cls = typeof el.className === 'string' ? el.className.split(/\s+/).filter(Boolean).slice(0, 3).join('.') : ''
    return `<${el.tagName.toLowerCase()}${cls ? '.' + cls : ''} ${attrs.join(' ')}>`
  }

  function diagnose() {
    const counts = selectorCounts()
    const testids = {}
    for (const e of document.querySelectorAll('[data-testid]')) {
      const id = e.dataset.testid.replace(/\d+/g, 'N')
      testids[id] = (testids[id] ?? 0) + 1
    }
    const dataAttrs = new Set()
    for (const e of document.querySelectorAll('main *')) for (const a of e.attributes) if (a.name.startsWith('data-')) dataAttrs.add(a.name)
    const buttons = [...document.querySelectorAll('button[aria-label], button[data-testid]')]
      .map(b => `${b.dataset.testid ?? '-'} | ${b.getAttribute('aria-label') ?? '-'}`)
    log('diagnose selector counts', counts)
    log('diagnose data-testid (digits→N)', testids)
    log('diagnose data-* attribute names in <main>', [...dataAttrs])
    log('diagnose buttons (testid | aria-label)', [...new Set(buttons)].slice(0, 50))
    return { counts, testids, dataAttrs: [...dataAttrs], buttons }
  }

  function locate(snippet) {
    const hits = [...document.querySelectorAll('main *')].filter(e => e.innerText?.includes(snippet))
    // Deepest match: the element whose children don't also contain the snippet.
    const leaf = hits.filter(e => ![...e.children].some(c => c.innerText?.includes(snippet))).pop()
    if (!leaf) return log(`locate: "${snippet}" not found in <main>`)
    const chain = []
    for (let e = leaf; e && e !== document.body && chain.length < 12; e = e.parentElement) chain.push(describe(e))
    log(`locate "${snippet}":\n  ` + chain.join('\n  '))
    return chain
  }

  // relay-main.js calls this right before clicking send.
  const arm = id => { armed = snapshot(id) }
  const disarm = () => { armed = null }
  window.__replyWatch = { SEL, opts, hooks, turns, arm, disarm, generating, inFlight, reconcile: safePoll, diagnose, locate, finishTurn }
})()
