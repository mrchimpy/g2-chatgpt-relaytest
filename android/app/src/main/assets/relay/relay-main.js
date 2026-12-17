// End-to-end prototype, page side: drives chatgpt.com from glasses commands.
//
//   start  → {chat}: open a live synthetic-mic turn, click the dictation
//            button; refused when the page shows another conversation than
//            the glasses (chat: the id they show, null for a new chat)
//   PCM    → push into the live stream
//   stop   → let the audio play out, click the dictation "done" button, wait
//            for the transcript to land in the composer, click send
//   cancel → click the dictation cancel button
//   get-history → {t: "history", chat, title, turns: [{user, reply, done}]}
//   new-chat    → open a new conversation, then send its (empty) history
//   list-chats  → {t: "chats", chats: [{id, title, current}]} from the sidebar
//   open-chat   → {id}: open that conversation, then send its history
//   refresh     → drop a stuck turn, close the sidebar, send the history now
// The reply is read by reply-watch.js and forwarded as {t: "reply"} updates.
//
// Runs in the page's MAIN world after synth-mic.js and reply-watch.js. The
// WebSocket lives in relay-bridge.js (isolated world, outside the page's CSP);
// the two talk through window.postMessage with string tags.
(() => {
  if (window.__relay) return
  const mic = window.__synthMic
  const watch = window.__replyWatch
  if (!mic || !watch) return console.error('[relay] synth-mic.js / reply-watch.js missing')

  // Button labels follow the UI language. Each entry is a list of regexes
  // tried against aria-label; {t: "config"} from the broker can replace them
  // while the page is open, so the phone's labels can be fixed without a reinstall.
  // Patterns are anchored: a loose '取消' also matched the sidebar's
  // '取消置顶聊天' (unpin chat). Labels seen on the phone on 2026-11-07:
  // 听写 → 取消听写 / 停止听写 / 转录并发送. Buttons in nav/aside never match.
  const CFG = {
    dictate: ['^Dictate$', '^听写$'],
    dictateDone: ['^Stop dictation$', '^停止听写$', '^Submit dictation$'],
    dictateCancel: ['^Cancel dictation$', '^取消听写$'],
    send: ['^Send prompt$', '^发送提示$', '^发送$', '^发送消息$'],
    sendCss: 'button[data-testid="send-button"], #composer-submit-button, form button[type="submit"]',
    voiceMode: ['Voice', '语音模式', '开始语音'], // never click these: they open voice mode, not dictation
    composer: '#prompt-textarea, textarea[name="prompt-textarea"], [contenteditable="true"][id*="prompt"], form [contenteditable="true"], form textarea',
    autoSend: true,
    transcriptTimeoutMs: 20000,
    replyStartTimeoutMs: 60000, // sent, but no reply appeared
    replyTimeoutMs: 600000, // a reply that never finishes
    replyThrottleMs: 250,
  }

  const log = (...a) => mic.log('[relay]', ...a)
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  let t0 = 0 // performance.now() at "start", for latency numbers
  const at = () => Math.round(performance.now() - t0)

  function toBridge(msg) {
    window.postMessage('g2>bridge:' + JSON.stringify(msg), '*')
  }
  function status(s, extra = {}) {
    log(`status ${s} at ${at()} ms`, extra)
    toBridge({ t: 'status', s, at: at(), ...extra })
  }

  // --- DOM helpers -------------------------------------------------------
  const visible = el => !!el && el.offsetParent !== null && !el.disabled && el.getAttribute('aria-disabled') !== 'true'
  const labelOf = el => el.getAttribute('aria-label') ?? el.textContent.trim().slice(0, 40)
  const buttons = () =>
    [...document.querySelectorAll('button, [role="button"]')].filter(b => b.offsetParent !== null && !b.closest('nav, aside'))
  function findButton(patterns, { among } = {}) {
    const res = patterns.map(p => new RegExp(p, 'i'))
    const avoid = CFG.voiceMode.map(p => new RegExp(p, 'i'))
    const dictation = patterns === CFG.dictate || patterns === CFG.dictateCancel || patterns === CFG.dictateDone
    const candidates = among ?? (dictation ? document.querySelectorAll('button, [role="button"]') : buttons())
    for (const re of res) {
      for (const b of candidates) {
        const l = labelOf(b)
        if (!l || !re.test(l)) continue
        if (dictation && (b.closest('nav, aside') || !controlVisible(b))) continue
        if (patterns !== CFG.voiceMode && avoid.some(v => v.test(l))) continue
        return b
      }
    }
    return null
  }
  // React listens to pointer and mouse events as well as click.
  function press(el) {
    const o = { bubbles: true, cancelable: true, view: window }
    el.dispatchEvent(new PointerEvent('pointerdown', o))
    el.dispatchEvent(new MouseEvent('mousedown', o))
    el.dispatchEvent(new PointerEvent('pointerup', o))
    el.dispatchEvent(new MouseEvent('mouseup', o))
    el.click()
  }
  async function waitFor(fn, timeoutMs, stepMs = 100) {
    const end = performance.now() + timeoutMs
    for (;;) {
      const v = fn()
      if (v) return v
      if (performance.now() > end) return null
      await sleep(stepMs)
    }
  }
  // chatgpt.com can keep the previous conversation mounted but hidden after a
  // client-side switch, composer included, so only what is laid out counts.
  const shown = el => el.getClientRects().length > 0
  const composer = () => [...document.querySelectorAll(CFG.composer)].find(shown) ?? null
  const composerText = () => {
    const c = composer()
    return c ? (c.value ?? c.innerText ?? '').trim() : ''
  }
  // Selects the composer's own contents rather than selectAll, which picks
  // the whole page when the focus didn't land in the composer.
  function clearComposer() {
    const c = composer()
    if (!c) return
    c.focus()
    if (c.tagName === 'TEXTAREA') {
      c.select()
    } else {
      const range = document.createRange()
      range.selectNodeContents(c)
      const sel = getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
    }
    document.execCommand('delete')
  }
  // Leftover text would ride along with the next transcript (a failed or
  // interrupted turn leaves its transcript there): empty it and check.
  async function emptyComposer(why, id = turnId) {
    const had = composerText().length
    for (let i = 0; id === turnId && i < 3 && composerText(); i++) {
      clearComposer()
      await sleep(150)
    }
    if (had) log(`cleared ${had} characters from the composer (${why}), ${composerText().length} left`)
    return !composerText()
  }
  const labelSet = () => new Set(buttons().map(labelOf).filter(Boolean))
  // Use exactly the same visible generation controls as the reply observer.
  const streaming = () => watch.generating()
  watch.hooks.composerReady = () => !!composer() && !!findButton(CFG.dictate) && !findButton(CFG.dictateCancel)

  // --- turn state machine --------------------------------------------------
  let phase = 'idle'
  let before = null // composer text and button labels before dictation
  let streamOpened = null

  mic.state.onStream = (kind, ctxState) => {
    streamOpened = { kind, ctxState, at: at() }
  }
  // Every start and cancel bumps turnId. A start or stop still waiting on the
  // page when that happens drops out quietly: a double tap reaches us as a
  // start followed half a second later by a cancel, while the start waits.
  let turnId = 0
  let releasedDuringStart = null
  async function start(msg = {}) {
    const requested = turnId
    await pendingNav
    if (requested !== turnId) return
    watch.reconcile()
    // A new turn while a reply streams would take that reply for its own.
    if (phase === 'sending' || phase === 'replying' || streaming()) {
      log('start refused: a reply is still streaming')
      return toBridge({ t: 'status', s: 'error', error: 'reply still in progress', at: at() })
    }
    if (phase !== 'idle' && phase !== 'error') await cancel('new start')
    // The glasses would show this turn under one conversation while it lands
    // in another: send them the page's instead.
    const wrongChat = () => 'chat' in msg && !sameChat(msg.chat)
    function resync() {
      log(`start refused: glasses show ${msg.chat ? 'another chat' : 'a new chat'}, page ${chatId() ? 'a chat' : 'a new chat'}`)
      fail('page shows another chat')
      return sendHistory('resync')
    }
    if (wrongChat()) return resync()
    const id = ++turnId
    const stale = () => id !== turnId
    t0 = performance.now()
    phase = 'starting'
    streamOpened = null
    mic.live.begin() // queue frames from the first one, even before the page opens the mic
    const ctx = mic.audioContext()
    if (ctx.state !== 'running') {
      // The first resume after the app starts can take most of a second.
      await Promise.race([ctx.resume(), sleep(1500)])
      if (stale()) return
      if (ctx.state !== 'running') return fail('audio not armed: tap the chatgpt.com page once', { ctx: ctx.state })
    }
    // Watch for Dictate and Cancel together. A returning Dictate button
    // should not cost a three-second wait for a nonexistent Cancel button.
    const unavailable = 'Dictation unavailable. Check the phone and hold to retry.'
    const interrupted = () => {
      if (stale()) return true
      if (wrongChat()) resync()
      else if (streaming()) fail('reply still in progress')
      else return false
      return true
    }
    let cancelledLeftover = false
    const ready = await waitFor(() => {
      if (interrupted() || findButton(CFG.dictate)) return true
      const c = !cancelledLeftover && findButton(CFG.dictateCancel)
      if (c) {
        cancelledLeftover = true
        press(c)
        log('closed a leftover dictation')
      }
      return false
    }, 6000)
    if (interrupted()) return
    if (!ready) return fail(unavailable)
    // chatgpt.com keeps unsent drafts, e.g. a transcript from a failed turn;
    // the glasses cannot see it, so it must not ride along with this one.
    const cleared = await emptyComposer('before dictation')
    if (interrupted()) return
    if (!cleared) return fail('composer not empty')
    const btn = findButton(CFG.dictate)
    if (!btn) return fail(unavailable)
    before = { text: composerText(), labels: labelSet() }
    press(btn)
    log(`clicked "${labelOf(btn)}"`)
    const opened = await waitFor(() => stale() || streamOpened, 4000)
    if (stale()) return closeDictation(turnId)
    if (!opened) return fail('page did not open the mic after the dictation click')
    phase = 'listening'
    status('listening', { ctx: streamOpened.ctxState })
  }

  // The dictation a cancelled start opened after all.
  async function closeDictation(id) {
    if (phase !== 'idle') return
    const c = await waitFor(() => id !== turnId || findButton(CFG.dictateCancel), 2000)
    if (id !== turnId || phase !== 'idle') return
    if (c) press(c)
    log(`start dropped after a cancel${c ? `, clicked "${labelOf(c)}"` : ''}`)
    if (phase === 'idle') mic.live.close()
  }

  async function stop() {
    const id = turnId
    const stale = () => id !== turnId
    if (phase === 'starting') {
      releasedDuringStart = id
      await waitFor(() => stale() || phase !== 'starting', 4000)
    }
    if (stale()) return
    if (phase === 'starting') return fail('Dictation did not start. Hold to retry.')
    if (phase !== 'listening') return log('stop ignored in phase ' + phase)
    if (mic.state.live?.hasSignal === false) {
      const cancelButton = findButton(CFG.dictateCancel)
      if (cancelButton) press(cancelButton)
      return fail(mic.state.live.samples ? 'No speech detected. Hold to retry.' : 'No audio received. Hold to retry.')
    }
    phase = 'finishing'
    status('finishing')
    await mic.live.end()
    if (stale()) return log('stop: a new turn started, dropped this one')
    const added = buttons().filter(b => !before.labels.has(labelOf(b)))
    const done = findButton(CFG.dictateDone, { among: added }) ?? findButton(CFG.dictateDone)
    if (!done) return fail('dictation done button not found', { added: added.map(labelOf) })
    // Only this release can authorize a send. An empty HTTP 200 is a
    // terminal result, even though the composer never receives a draft.
    let transcribed = null
    const normalize = text => text.replace(/\s+/g, ' ').trim()
    phase = 'transcribing'
    mic.state.onTranscribe = (code, ms, result, expected) => {
      if (!stale() && phase === 'transcribing') {
        transcribed = { ms, result, expected, received: performance.now() }
      }
    }
    status('transcribing')
    press(done)
    const text = await waitFor(() => {
      if (stale()) return true
      if (!transcribed) return null
      const { result, expected, received } = transcribed
      if (result === 'failed' || result === 'empty') return true
      const draft = composerText()
      if (draft && draft !== before.text && (!expected || normalize(draft) === normalize(expected))) return draft
      // A completed response in an unknown format still needs a composer
      // update. Allow the UI to settle without waiting the full network limit.
      if (!expected && performance.now() - received >= 5000) return true
      return null
    }, CFG.transcriptTimeoutMs)
    if (stale()) return log('transcription dropped after a turn change')
    mic.state.onTranscribe = null
    mic.live.close()
    if (transcribed?.result === 'failed') return fail('Transcription failed. Hold to retry.')
    if (transcribed?.result === 'empty') return fail('No speech detected. Hold to retry.')
    if (typeof text !== 'string') return fail(transcribed ? 'No matching transcript. Hold to retry.' : 'no transcribe response')
    toBridge({ t: 'transcript', text, at: at(), transcribeMs: transcribed.ms })
    if (!CFG.autoSend) {
      phase = 'idle'
      payHistory()
      return status('ready to send (autoSend off)')
    }
    const send = await waitFor(() => {
      if (stale()) return true
      const b = findButton(CFG.send) ?? [...document.querySelectorAll(CFG.sendCss)].find(e => !e.closest('nav, aside'))
      return visible(b) ? b : null
    }, 3000)
    if (stale()) return
    if (composerText() !== text) return fail('Draft changed. Check the phone before retrying.')
    if (!send) return fail('send button not found or disabled', { added: [...labelSet()].filter(l => !before.labels.has(l)) })
    phase = 'sending'
    const sentAt = performance.now()
    watch.arm(id)
    press(send)
    if (stale() || phase !== 'sending') return
    log(`clicked "${labelOf(send)}"`)
    status('sent')
    phase = 'replying'
    replyTimer(id, sentAt)
  }

  // A send that never gets a reply (or one that never ends) would leave the
  // page busy, deferring history and refusing turns, until the next refresh.
  function replyTimer(id, sentAt) {
    const tick = setInterval(() => {
      if (id !== turnId || phase !== 'replying') return clearInterval(tick)
      const waited = performance.now() - sentAt
      const last = watch.turns.at(-1)
      const started = last?.relayId === id && (last.text || streaming() || last.state === 'in_progress')
      if (!started && waited > CFG.replyStartTimeoutMs) clearInterval(tick), fail('no reply started')
      else if (waited > CFG.replyTimeoutMs) clearInterval(tick), fail('reply timed out')
    }, 1000)
  }

  function invalidateTurn() {
    turnId++
    mic.state.onTranscribe = null
    watch.disarm()
    clearTimeout(pendingTimer)
  }

  async function cancel(why = 'cancel') {
    invalidateTurn()
    const c = findButton(CFG.dictateCancel)
    if (c) press(c)
    log(`cancelled (${why}) in phase ${phase}${c ? `, clicked "${labelOf(c)}"` : ''}`)
    mic.live.close()
    phase = 'idle'
    status('idle', { why })
    payHistory()
  }

  function fail(error, extra = {}) {
    invalidateTurn()
    // A transcript that never went out stays in the composer otherwise.
    if (phase === 'transcribing' || phase === 'sending') void emptyComposer('failed turn')
    phase = 'error'
    mic.live.close()
    log(`ERROR ${error}`, extra)
    toBridge({ t: 'status', s: 'error', error, at: at(), ...extra })
    payHistory()
  }

  // --- reply forwarding ------------------------------------------------------
  // The glasses get glasses-text.js's plain-text rendering, not innerText.
  const replyText = turn => {
    try {
      return turn.el && window.__glassesText ? window.__glassesText.glassesText(turn.el) : turn.text
    } catch (err) {
      log(`glassesText failed: ${err}`)
      return turn.text
    }
  }
  let lastSent = 0
  let pendingTimer = null
  // A passive browser turn or a delayed update from a previous send must
  // never complete, interrupt or supply text to the current dictation.
  const ownsReply = turn => turn.relayId === turnId && (phase === 'replying' || phase === 'sending')
  watch.hooks.onStart = turn => {
    if (!ownsReply(turn)) return
    toBridge({ t: 'reply', n: turn.n, text: '', done: false, at: at() })
  }
  watch.hooks.onUpdate = turn => {
    if (!ownsReply(turn)) return
    const due = lastSent + CFG.replyThrottleMs - performance.now()
    clearTimeout(pendingTimer)
    const sendNow = () => {
      if (!ownsReply(turn) || turn.done) return
      lastSent = performance.now()
      toBridge({ t: 'reply', n: turn.n, text: replyText(turn), done: false, at: at() })
    }
    if (due <= 0) sendNow()
    else pendingTimer = setTimeout(sendNow, due)
  }
  watch.hooks.onDone = (turn, reason) => {
    if (!ownsReply(turn)) return
    if (!turn.text) return fail('No reply text received. Check this chat on the phone.')
    // A fast first answer can get its URL and finish between the one-second
    // path checks. Pin this job to that URL, not to a later phone navigation.
    if (preparation?.creating && chatId() && !/\/c\//.test(lastPath)) {
      preparation.path = location.pathname
      preparation.creating = false
    }
    clearTimeout(pendingTimer)
    toBridge({ t: 'reply', n: turn.n, text: replyText(turn), done: true, reason, chat: chatId(), at: at() })
    phase = 'idle'
    status('idle', { why: 'reply complete' })
    payHistory()
  }

  // --- conversation history ----------------------------------------------------
  // The whole open conversation, so the glasses can show earlier turns. Sent
  // when the glasses connect, on {t: "get-history"}, and whenever the page
  // switches to another conversation (chatgpt.com is a single-page app).
  const HISTORY_TURNS = 30
  const NEW_CHAT = ['^New chat$', '^新聊天$', '^新对话$']
  const SIDEBAR = [/^(?:Open|Show|Expand) sidebar(?:\s*\([^)]*\))?$/i, /^Open navigation(?: menu)?$/i, /^(?:打开|显示|展开)(?:侧边栏|边栏)$/]
  const CLOSE_SIDEBAR = [/^(?:Close|Hide|Collapse) sidebar(?:\s*\([^)]*\))?$/i, /^Close navigation(?: menu)?$/i, /^(?:关闭|隐藏|收起)(?:侧边栏|边栏)$/]
  const CHAT_LIST = 20
  const IMAGE_REPLY = '[Image]'
  const TURN = '[data-content-search-turn-key], [data-turn-key], [data-testid^="conversation-turn"], article'
  const userText = el => {
    const t = (el.querySelector('.whitespace-pre-wrap') ?? el).innerText.trim()
    return t.replace(/^(You said|你说)[:：]\s*/, '')
  }
  function readHistory() {
    const sel = `${watch.SEL.user}, ${watch.SEL.assistant}`
    const all = [...document.querySelectorAll(sel)].filter(shown)
    // Keep the outermost match only: a message can carry both kinds of marker.
    const nodes = all.filter(el => !all.some(o => o !== el && o.contains(el)))
    const turns = []
    // Scheduled-task chats have replies with no question in front of them: a
    // reply in another turn container than the last one's starts its own turn.
    const turnOf = el => el.closest(TURN)
    let lastBox = null
    for (const el of nodes) {
      if (el.matches(watch.SEL.user)) {
        turns.push({ user: userText(el), reply: '', done: true })
        lastBox = turnOf(el)
        // An image-only reply has no assistant message box, just pictures.
        if (lastBox && [...lastBox.querySelectorAll('img')].some(img => !el.contains(img))) turns[turns.length - 1].reply = IMAGE_REPLY
      } else {
        const box = turnOf(el)
        const prev = turns[turns.length - 1]
        if (prev?.reply === IMAGE_REPLY) prev.reply = ''
        if (!prev || (prev.reply && box !== lastBox)) turns.push({ user: '', reply: '', done: true })
        lastBox = box
        const last = turns[turns.length - 1]
        const text = replyText({ el: el.querySelector(watch.SEL.assistantText) ?? el, text: el.innerText.trim() })
        last.reply = last.reply ? `${last.reply}\n${text}` : text
      }
    }
    return turns.slice(-HISTORY_TURNS)
  }
  const chatId = () => location.pathname.match(/\/c\/([\w-]+)/)?.[1] ?? null
  // The first message of a new chat gives it an id; the glasses may still
  // call it new (null) until the history with that id reaches them.
  let createdChat = null
  const sameChat = want => chatId() === want || (want === null && chatId() === createdChat)
  let owedHistory = null
  function payHistory() {
    if (preparation) return resumePreparation()
    if (!owedHistory) return
    const why = owedHistory
    owedHistory = null
    if (phase === 'error' && why === 'navigated') return
    void settledHistory(why)
  }
  function sendHistory(why, refreshSnapshot = false) {
    if (preparation) return // only publish the result of the shared navigation
    // Mid-turn the DOM holds a half-written reply; the glasses already have it.
    // It goes out when the turn ends instead (see payHistory).
    if (!refreshSnapshot && phase !== 'idle' && phase !== 'error') {
      owedHistory = why
      return log(`history (${why}) deferred in phase ${phase}`)
    }
    owedHistory = null
    const turns = readHistory()
    toBridge({ t: 'history', why, chat: chatId(), title: document.title.replace(/\s*[-|]\s*ChatGPT$/, ''), turns })
    log(`history (${why}): ${turns.length} turns`)
  }
  // Waits until the message list stops changing, so a freshly opened chat is
  // sent complete rather than half rendered.
  // After a switch the message boxes appear first and the replies' text a
  // moment later: wait until the text stops changing, and a little longer
  // while some reply is still empty (it may really be, e.g. an image).
  async function settledHistory(why) {
    const epoch = historyEpoch
    const requested = turnId
    let last = '', same = 0
    for (let i = 0; i < 20 && same < 3; i++) {
      await sleep(300)
      if (epoch !== historyEpoch) return
      const turns = readHistory()
      const sig = `${turns.length}:${turns.reduce((n, t) => n + t.user.length + t.reply.length, 0)}`
      same = sig === last ? same + 1 : 0
      last = sig
      if (same && turns.every(t => t.reply)) break
    }
    // A history response clears the HUD error. Do not let work queued
    // before a failed recording hide its retry hint. A new request or an
    // explicit navigation still gets the current history.
    if (requested !== turnId && why === 'navigated') return
    if (requested !== turnId && phase === 'error' && (why === 'asked' || why === 'glasses connected')) {
      // A reconnecting HUD still needs its initial history. Give the error
      // time to render, unless the user has already started a new turn.
      const failed = turnId
      await sleep(2500)
      if (failed !== turnId) return
    }
    if (epoch === historyEpoch) sendHistory(why)
  }
  let lastPath = location.pathname
  let glassesOn = false
  let navigating = false
  setInterval(() => {
    if (navigating || location.pathname === lastPath) return
    if (!/\/c\//.test(lastPath) && phase !== 'idle') createdChat = chatId()
    lastPath = location.pathname
    void settledHistory('navigated')
  }, 1000)

  // On a phone-width page the new-chat link sits in the collapsed sidebar, so
  // open that first. Never fake it with pushState: the URL changes but React
  // keeps the old conversation and composer, and dictation then goes nowhere.
  // A full page load is no way out either: it drops the audio the user armed.
  function newChatButton() {
    const res = NEW_CHAT.map(p => new RegExp(p, 'i'))
    return [
      ...document.querySelectorAll('[data-testid="create-new-chat-button"]'),
      ...[...document.querySelectorAll('a, button')].filter(e => res.some(re => re.test(e.getAttribute('aria-label') ?? e.textContent.trim()))),
    ].find(visible)
  }
  // Fixed-position mobile controls can have no offsetParent even when visible.
  function controlVisible(el) {
    if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true' || !shown(el)) return false
    if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
    const style = getComputedStyle(el)
    const rect = el.getBoundingClientRect()
    // Closed drawers can remain laid out beyond the left/right edge. Keep
    // below-fold links, though: the history list itself is scrollable.
    return style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.opacity !== '0' &&
      rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < innerWidth
  }
  function sidebarButton(testid, labels) {
    const ids = [testid, `mobile-${testid}`, testid.replace('-sidebar-', '-sidebar-mobile-')]
    const selector = [...ids.map(id => `[data-testid="${id}"]`), 'button', '[role="button"]'].join(', ')
    const candidates = [...document.querySelectorAll(selector)].filter(e => {
      if (!controlVisible(e)) return false
      const rect = e.getBoundingClientRect()
      return rect.bottom > 0 && rect.top < innerHeight
    })
    return candidates.find(e => ids.includes(e.dataset.testid)) ?? candidates.find(e =>
      [e.getAttribute('aria-label'), e.getAttribute('title'), e.textContent]
        .some(label => label && labels.some(re => re.test(label.trim()))))
  }
  // Wait for the control and its content separately. opened means this request
  // expanded the sidebar, so a sidebar the user left open is never closed here.
  async function inSidebar(find, canContinue = () => true) {
    const state = await waitFor(() => {
      if (!canContinue()) return { aborted: true }
      const el = find()
      if (el) return { el }
      if (sidebarButton('close-sidebar-button', CLOSE_SIDEBAR)) return { wasOpen: true }
      const toggle = sidebarButton('open-sidebar-button', SIDEBAR)
      return toggle ? { toggle } : null
    }, 2000)
    if (!state) return { el: null, opened: false, error: 'Sidebar button not found. Open it on the phone.' }
    if (state.aborted || state.el) return { ...state, opened: false }
    if (!canContinue()) return { aborted: true, opened: false }
    if (state.toggle) press(state.toggle)
    let confirmed = !!state.wasOpen
    let aborted = false
    const el = await waitFor(() => {
      if (!canContinue()) return (aborted = true)
      const found = find()
      confirmed ||= !!found || !!sidebarButton('close-sidebar-button', CLOSE_SIDEBAR) || state.toggle?.getAttribute('aria-expanded') === 'true'
      return found
    }, 5000)
    return {
      el: aborted ? null : el,
      opened: !!state.toggle && confirmed,
      aborted,
      error: el ? null : confirmed
        ? 'Sidebar opened, but no chat links loaded. Try again.'
        : 'Sidebar did not open. Open it on the phone.',
    }
  }
  function closeSidebar() {
    const b = sidebarButton('close-sidebar-button', CLOSE_SIDEBAR)
    if (b) return press(b)
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  }

  // Switching chats sends its own history once the new one has settled.
  async function navigation(fn) {
    navigating = true
    try {
      return await fn()
    } finally {
      navigating = false
      lastPath = location.pathname
      resumePreparation()
    }
  }

  let pendingNav = null
  let historyEpoch = 0
  let preparation = null
  const EXIT_GRACE_MS = 5000
  const blankChat = () => chatId() === null && readHistory().length === 0

  function forgetPreparation() {
    if (!preparation) return
    clearTimeout(preparation.timer)
    historyEpoch++
    preparation = null
  }

  // Only a transition from at least one chat plugin to none counts. The
  // broker also sends peer notices on page and debug socket changes.
  function peer(msg) {
    if (glassesOn === !!msg.glasses) return
    glassesOn = !!msg.glasses
    if (!glassesOn) {
      historyEpoch++ // discard snapshots still settling for the previous HUD
      owedHistory = null
      if (preparation) return
      const holding = (phase === 'listening' || phase === 'starting') && releasedDuringStart !== turnId
      const job = preparation = {
        path: location.pathname,
        // A first submitted prompt can acquire its conversation ID after exit.
        creating: !chatId() && !holding && phase !== 'idle' && phase !== 'error',
        running: false,
      }
      job.timer = setTimeout(() => {
        if (preparation !== job) return
        job.timer = null
        resumePreparation()
      }, EXIT_GRACE_MS)
      // A dropped hold cannot resume its audio or authorize submission.
      if (holding) void cancel('plugin disconnected')
      return
    }
    if (preparation?.timer != null) {
      if (msg.sameLaunch) forgetPreparation()
      else {
        clearTimeout(preparation.timer)
        preparation.timer = null // a deliberate relaunch skips the grace period
      }
    }
    if (preparation) return resumePreparation()
    void settledHistory('glasses connected')
  }

  // Called on expiry, a new launch, navigation completion, or a terminal
  // turn event. Never interrupt a submitted turn or poll it from startup.
  function resumePreparation() {
    const job = preparation
    if (!job || job.timer != null || job.running || navigating) return
    if (phase !== 'idle' && phase !== 'error') return
    job.running = true
    pendingNav = navigation(() => newChat(job)).catch(() => {
      log('background new chat failed, keeping launch fallback')
      return false
    }).then(ready => {
      if (preparation !== job) return
      preparation = null
      if (ready) sendHistory('new-chat')
      // The unmodified plugin already handles a nonblank history at launch.
      // A background failure must not put the next HUD into an error state.
      else if (glassesOn) void settledHistory('glasses connected')
    })
  }

  async function newChat(job = null) {
    if (!job && phase !== 'idle' && phase !== 'error') await cancel('new chat')
    const safe = () => !job || (job === preparation && !streaming() && !composerText() &&
      (location.pathname === job.path || (job.creating && chatId() && chatId() === createdChat)))
    if (!safe()) return false
    if (job && blankChat()) {
      createdChat = null
      return true
    }
    const { el, opened } = await inSidebar(newChatButton, safe)
    if (job && (!el || !safe())) {
      if (opened && job === preparation) closeSidebar()
      return false
    }
    if (!el) return fail('new chat button not found')
    press(el)
    log(`new chat: clicked "${labelOf(el)}"`)
    if (!(await waitFor(blankChat, 4000))) {
      if (job) {
        if (opened && job === preparation && sidebarButton('close-sidebar-button', CLOSE_SIDEBAR)) closeSidebar()
        return false
      }
      fail('new chat did not open')
      return sendHistory('resync') // the glasses cleared their view; show what is really open
    }
    createdChat = null
    lastPath = location.pathname
    await settledHistory('new-chat')
    return blankChat()
  }

  // The sidebar's conversation links, newest first, one per conversation.
  function chatLinks(onlyVisible = false) {
    const seen = new Map()
    for (const a of document.querySelectorAll('a[href*="/c/"]')) {
      if (!a.closest('nav, aside, #history')) continue
      if (onlyVisible && !controlVisible(a)) continue
      const id = a.getAttribute('href').match(/\/c\/([\w-]+)/)?.[1]
      if (!id || seen.has(id)) continue
      const title = a.innerText.split('\n').map(l => l.trim()).find(Boolean) ?? a.getAttribute('aria-label') ?? ''
      seen.set(id, { id, title, a })
    }
    return [...seen.values()]
  }
  let listingChats = false
  async function listChats() {
    if (listingChats) return
    watch.reconcile()
    listingChats = true
    let opened = false
    const path = location.pathname
    // A delayed history request must not steal focus from a new dictation or
    // navigation, nor send an error that would stop an active glasses turn.
    const idle = () => (phase === 'idle' || phase === 'error') && !navigating && location.pathname === path
    const canOpen = idle()
    try {
      if (canOpen) {
        const result = await inSidebar(() => chatLinks(true).length ? true : null, idle)
        opened = result.opened
        if (result.aborted || !idle()) return
        if (!result.el) return fail(result.error)
        if (opened) await sleep(300) // let the list fill in past the first few
        if (!idle()) return
      }
      const current = chatId()
      const chats = chatLinks(canOpen).slice(0, CHAT_LIST).map(({ id, title }) => ({ id, title, current: id === current }))
      toBridge({ t: 'chats', chats, at: at() })
      log(`chats: ${chats.length}`)
    } finally {
      listingChats = false
      if (opened && idle()) closeSidebar()
    }
  }
  async function openChat(id) {
    if (phase !== 'idle' && phase !== 'error') await cancel('open chat')
    if (chatId() !== id) {
      const { el } = await inSidebar(() => chatLinks().find(c => c.id === id && visible(c.a))?.a ?? null)
      if (!el) {
        fail('chat not found in the sidebar')
        return sendHistory('resync')
      }
      press(el)
      log('open chat: clicked')
      if (!(await waitFor(() => chatId() === id, 4000))) {
        fail('chat did not open')
        return sendHistory('resync')
      }
      // A phone-width sidebar may stay open over the conversation.
      if (sidebarButton('close-sidebar-button', CLOSE_SIDEBAR)) closeSidebar()
    }
    lastPath = location.pathname
    await waitFor(() => readHistory().length > 0, 4000)
    await settledHistory('open-chat')
  }

  // Gets the page unstuck without reloading it (a reload drops the armed
  // audio): ends whatever turn is open, then sends the conversation as it is
  // now. A reply still streaming keeps going (start refuses until it ends);
  // the history follows again when it is done.
  async function refresh() {
    watch.reconcile()
    const latest = watch.turns.at(-1)
    // Keep ownership of a live reply until its actual completion. The HUD
    // needs a snapshot now to acknowledge Refresh and avoid a page reload.
    if (streaming() || (latest && ownsReply(latest) && !latest.done && watch.inFlight(latest))) {
      sendHistory('refresh', true)
      owedHistory = 'refresh'
      return
    }
    invalidateTurn()
    const id = turnId
    const c = findButton(CFG.dictateCancel)
    if (c) press(c)
    mic.live.close()
    if (sidebarButton('close-sidebar-button', CLOSE_SIDEBAR)) closeSidebar()
    watch.finishTurn('refresh')
    await emptyComposer('refresh')
    if (id !== turnId) return
    phase = 'idle'
    lastPath = location.pathname
    await settledHistory('refresh')
  }

  // --- debugging -----------------------------------------------------------
  function inspect() {
    const c = composer()
    return {
      t: 'inspect',
      url: location.pathname,
      phase,
      ctx: mic.state.ctx?.state ?? 'none',
      composer: c ? `${c.tagName.toLowerCase()}#${c.id}` : null,
      dictate: labelOf(findButton(CFG.dictate) ?? document.createElement('i')) || null,
      send: labelOf(findButton(CFG.send) ?? document.querySelector(CFG.sendCss) ?? document.createElement('i')) || null,
      sendCss: [...document.querySelectorAll(CFG.sendCss)].map(e => `${e.id || '-'} | ${e.dataset.testid ?? '-'} | ${e.getAttribute('aria-label') ?? '-'}`),
      buttons: [...labelSet()],
      composers: [...document.querySelectorAll(CFG.composer)].map(e => `${e.tagName.toLowerCase()}#${e.id} shown=${shown(e)} len=${(e.value ?? e.innerText ?? '').trim().length}`),
      chatLinks: `${chatLinks().length} (${chatLinks().filter(c => visible(c.a)).length} visible)`,
      messages: (els => `${els.filter(shown).length}/${els.length} shown`)([...document.querySelectorAll(`${watch.SEL.user}, ${watch.SEL.assistant}`)]),
    }
  }

  // --- messages from the bridge ----------------------------------------------
  // No e.source check: Firefox hands the page a different window object for
  // messages posted from the isolated world. The string tags tell them apart.
  addEventListener('message', e => {
    const d = e.data
    if (d && typeof d === 'object' && d.g2pcm) return phase === 'listening' || phase === 'starting' ? mic.live.push(d.g2pcm) : undefined
    if (typeof d !== 'string' || !d.startsWith('g2>page:')) return
    const msg = JSON.parse(d.slice(8))
    switch (msg.t) {
      case 'start':
        return start(msg).catch(err => fail(String(err)))
      case 'stop':
        return stop().catch(err => fail(String(err)))
      case 'cancel':
        // A late cancel from a rejected hold cannot own a submitted reply.
        if (phase === 'sending' || phase === 'replying') return
        return cancel()
      case 'clear':
        // Empties the composer (after a dry run with autoSend off).
        return void emptyComposer('asked').then(() => toBridge({ t: 'cleared', left: composerText().length }))
      case 'type':
        // Debugging: leaves a draft in the composer, as a failed turn would.
        composer()?.focus()
        document.execCommand('insertText', false, String(msg.text ?? ''))
        return toBridge({ t: 'typed', len: composerText().length })
      case 'inspect':
        return toBridge(inspect())
      case 'config':
        for (const [k, v] of Object.entries(msg.cfg ?? {})) if (k in CFG) CFG[k] = v
        log('config updated', msg.cfg)
        return toBridge({ t: 'config-ok', cfg: CFG })
      case 'get-history':
        if (!preparation) void settledHistory('asked')
        return
      case 'list-chats':
        return listChats().catch(err => fail(String(err)))
      case 'open-chat':
        forgetPreparation()
        return (pendingNav = navigation(() => openChat(String(msg.id))).catch(err => fail(String(err))))
      case 'new-chat':
        if (preparation) return pendingNav
        return (pendingNav = navigation(() => newChat()).catch(err => fail(String(err))))
      case 'refresh':
        forgetPreparation()
        return (pendingNav = navigation(refresh).catch(err => fail(String(err))))
      case 'peer':
        log(`peers: glasses ${msg.glasses ? 'on' : 'off'}`)
        return peer(msg)
      case 'bridge':
        if (msg.s.startsWith('closed') || msg.s.startsWith('background disconnected')) {
          glassesOn = false
          historyEpoch++
          forgetPreparation()
        }
        return log(`bridge ${msg.s}`)
    }
  })

  // On the local mock, mirror the panel log to the mock server (same origin,
  // so the page CSP allows it) for debugging without devtools.
  if (location.hostname === '127.0.0.1') {
    mic.state.onLog = line => navigator.sendBeacon('/__log', line)
    for (const line of mic.state.events) navigator.sendBeacon('/__log', line)
  }

  window.__relay = { CFG, inspect, start, stop, cancel, readHistory, newChat, get phase() { return phase } }
  log('relay ready')
})()
