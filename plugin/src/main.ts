// ChatGPT Relay, glasses side (Even Hub plugin): talk to chatgpt.com through
// the G2 Relay Android app on the same phone, read the whole conversation.
//
//   open          fresh conversation, then one automatic recording
//   silence       submit the launch recording after six seconds of quiet
//   tap           submit the automatic recording immediately
//   hold          subsequent turns: talk while pressed, release to submit
//   swipe up/down scroll the conversation by a screen
//   double tap    menu (while talking: cancel)
//   menu Exit    close the HUD immediately; first item is selected by default
// Talking waits until the reply has finished: a turn started over a streaming
// reply took that reply for its own. Every start carries the conversation the
// glasses show, and the page refuses it if another one is open (then sends
// its own), so a turn never lands in a conversation the glasses don't show.
// Refresh in the menu asks the page to drop a stuck turn and resend the
// conversation; if it doesn't answer, the app reloads chatgpt.com.
// A tap also ends a held recording whose release got lost.
// Leave tap-then-hold to the firmware's native contextual menu.
//
// The screen has three text containers: a dim status line, the conversation
// and a dimmer hint line. Only the visible screen of the conversation is ever
// sent to the glasses: a container takes ~2 KB per update and less when the
// page is rebuilt, and the firmware ignores partial updates (experiment 6 in
// docs/界面改造方案.md). Keeping the body within one screen also stops the
// firmware scrolling it on its own, so every swipe reaches us.
//
// Audio goes to the broker as binary 16 kHz s16le frames, framed by
// {t: "start"} and {t: "stop"}. The page answers with {t: "status"},
// {t: "transcript"}, {t: "reply", text, done} and {t: "history", turns}.
//
// ?broker=127.0.0.1:8777 overrides the broker address; ?calib=1 shows a
// wrapping test card instead (for tuning LINE_UNITS / BODY_LINES).
import {
  waitForEvenAppBridge,
  TextContainerProperty,
  ListContainerProperty,
  ListItemContainerProperty,
  CreateStartUpPageContainer,
  RebuildPageContainer,
  TextContainerUpgrade,
  OsEventTypeList,
  AudioInputSource,
} from '@evenrealities/even_hub_sdk'

const params = new URL(location.href).searchParams
const BROKER = `ws://${params.get('broker') ?? '127.0.0.1:8777'}/?role=glasses`
// One identity for this plugin instance, including retries. This is for
// deduplication only. A socket cannot authorize an Android microphone.
const launchId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
let hasConnected = false
// Wrapping budget for the 576 px container, in "units": a CJK or full-width
// character counts 2, anything else 1. Simulator calibration (?calib=1): 50
// digits or 24 CJK characters per line, about 28 px per line.
const LINE_UNITS = Number(params.get('units') ?? 48)
const BODY_LINES = Number(params.get('lines') ?? 8)
const MAX_TALK_MS = 60_000
const MIN_TALK_MS = 800
const AUTO_SEND_SILENCE_MS = 6_000
const CACHE_KEY = 'chatrelay.history'
const CACHE_TURNS = 20

const bridge = await waitForEvenAppBridge()

// --- layout ------------------------------------------------------------------
// Measured in the simulator: body lines are ~27.3 px apart; a bare status or
// hint line needs 28 px and clips below that.
const LINE_PX = 28
const BODY_LINE_PX = 27.4
const STATUS = { containerID: 1, containerName: 'status' }
const BODY = { containerID: 2, containerName: 'body' }
const HINT = { containerID: 3, containerName: 'hint' }
const LIST = { containerID: 4, containerName: 'list' }

const box = (ids: { containerID: number; containerName: string }, y: number, h: number, color: number, capture: boolean, content = '', pad = 4) =>
  new TextContainerProperty({
    xPosition: 0,
    yPosition: y,
    width: 576,
    height: h,
    borderWidth: 0,
    borderColor: 5,
    paddingLength: pad,
    ...ids,
    content,
    textColor: color,
    isEventCapture: capture ? 1 : 0,
  })

// Body content stays empty in create/rebuild: those calls fail well below the
// 2 KB an update accepts, so the text follows in a separate update.
// Status and hint are one unpadded line each; the body gets the rest.
const STATUS_H = LINE_PX
const BODY_H = Math.ceil(BODY_LINES * BODY_LINE_PX) + 8
const mainPage = () => ({
  containerTotalNum: 3,
  textObject: [
    box(STATUS, 0, STATUS_H, 2, false, '', 0),
    box(BODY, STATUS_H, BODY_H, 4, true),
    box(HINT, STATUS_H + BODY_H, 288 - STATUS_H - BODY_H, 1, false, '', 0),
  ],
})

const startupResult = await bridge.createStartUpPageContainer(new CreateStartUpPageContainer(mainPage()))
const startupReady = startupResult === 0 // SDK result code 0 means the HUD was created.

// --- state -------------------------------------------------------------------
type Phase = 'idle' | 'starting' | 'listening' | 'waiting' | 'replying' | 'done' | 'error'
type Turn = { user: string; reply: string; done: boolean }
type Chat = { id: string; title: string; current: boolean }
// A page of the system list: the menu, or a page of the chat list.
type ListPage = { title: string; items: { name: string; run: () => void }[] }
const st = {
  ws: 'connecting' as string,
  page: false,
  phase: 'idle' as Phase,
  detail: '',
  talkStartedAt: 0,
  stoppedAt: 0,
  firstReplyAt: 0,
  doneAt: 0,
  frames: 0,
  turns: [] as Turn[], // finished turns of the open conversation
  live: null as Turn | null, // the turn being talked or answered
  title: '',
  // The conversation shown: its id, null for a new one, undefined if unknown.
  chat: undefined as string | null | undefined,
  cached: false, // turns came from local storage, not yet from the page
  top: 0, // first visible line of the conversation
  pinned: false, // the last turn may scroll to the top of the screen
  list: null as ListPage | null, // the list page on screen instead of the conversation
  chats: null as Chat[] | null, // asked for with list-chats, then shown a page at a time
  notice: '', // one-off hint, e.g. why a talk was dropped
}

let closingHud = false
// This opportunity belongs to a new plugin launch, not reconnects, history
// updates, or the native contextual menu's foreground events.
let launchPending = startupReady && !params.get('calib')
let liveHistoryReceived = false
let launchAwaitingNewChat = false
const LAUNCH_NEW_CHAT_TIMEOUT_MS = 20_000
let launchNewChatTimer: ReturnType<typeof setTimeout> | null = null
let recordingOrigin: 'launch' | 'hold' | null = null
let launchSilence: LaunchSilenceDetector | null = null
let pendingStopIntent: { sendIt: boolean } | null = null
let inputReady = false

function clearLaunchNewChatWait() {
  launchAwaitingNewChat = false
  if (launchNewChatTimer !== null) clearTimeout(launchNewChatTimer)
  launchNewChatTimer = null
}

function cancelLaunchStart() {
  launchPending = false
  clearLaunchNewChatWait()
}

function maybeStartLaunchRecording() {
  if (btTest || !launchPending || !startupReady || closingHud || st.list || st.phase !== 'idle') return
  if (st.ws !== 'open' || ws?.readyState !== WebSocket.OPEN || !st.page || !liveHistoryReceived || st.chat === undefined) return
  // The browser persists across HUD closes. Never auto-record in an existing
  // conversation. Wait for a specifically acknowledged, empty new chat.
  if (launchAwaitingNewChat) return
  if (st.chat !== null || st.turns.length !== 0) {
    launchAwaitingNewChat = true
    launchNewChatTimer = setTimeout(() => {
      cancelLaunchStart()
      flash('New chat not confirmed · Menu > New chat', 6000)
    }, LAUNCH_NEW_CHAT_TIMEOUT_MS)
    send({ t: 'new-chat' })
    render()
    return
  }
  // A genuinely blank live page needs no navigation. Consume the opportunity
  // before the async microphone request to prevent duplicate recordings.
  cancelLaunchStart()
  void startTalk('launch')
}

// --- wrapping ----------------------------------------------------------------
const wide = (ch: string) => /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦　-〿]/.test(ch)
const unitsOf = (ch: string) => (wide(ch) ? 2 : 1)
// Punctuation that must not start a line: it takes the previous character along.
const noStart = (ch: string) => /[，。、；：！？）》」』”’,.;:!?)]/.test(ch)

// Cuts text to one line of at most `width` units, marking the cut with …
function clip(text: string, width: number): string {
  const chars = [...text.replace(/\s+/g, ' ')]
  if (chars.reduce((n, ch) => n + unitsOf(ch), 0) <= width) return chars.join('')
  let units = 1 // the …
  let out = ''
  for (const ch of chars) {
    if ((units += unitsOf(ch)) > width) break
    out += ch
  }
  return out + '…'
}

function wrap(text: string, width = LINE_UNITS): string[] {
  const lines: string[] = []
  for (const para of text.split('\n')) {
    if (!para) {
      lines.push('')
      continue
    }
    let line = ''
    let units = 0
    for (const ch of para) {
      const u = unitsOf(ch)
      if (units + u > width) {
        // Break latin words at the last space if it is close enough.
        const sp = line.lastIndexOf(' ')
        if (!wide(ch) && ch !== ' ' && sp > 0 && line.length - sp < 12) {
          lines.push(line.slice(0, sp))
          line = line.slice(sp + 1)
          units = [...line].reduce((n, c) => n + unitsOf(c), 0)
        } else if (noStart(ch) && [...line].length > 1) {
          const chars = [...line]
          const carry = chars.pop()!
          lines.push(chars.join(''))
          line = carry
          units = unitsOf(carry)
        } else {
          lines.push(line)
          line = ''
          units = 0
        }
        if (ch === ' ') continue
      }
      line += ch
      units += u
    }
    lines.push(line)
  }
  // Runs of blank lines waste a screen that only holds a few.
  return lines.filter((l, i) => l !== '' || (i > 0 && lines[i - 1] !== ''))
}

// --- the conversation as lines ---------------------------------------------
// Each turn is a blank separator, the user's words after "› ", then the reply.
// starts[i] is the first line of turn i (the live turn is last).
function transcript(): { lines: string[]; starts: number[] } {
  const lines: string[] = []
  const starts: number[] = []
  const all = st.live ? [...st.turns, st.live] : st.turns
  all.forEach((t, i) => {
    if (i > 0) lines.push('')
    starts.push(lines.length)
    if (t.user) lines.push(...wrap(`› ${t.user}`))
    else if (t === st.live && st.phase !== 'replying' && st.phase !== 'done') lines.push('› …')
    if (t.reply) lines.push(...wrap(t.reply === '[图片]' ? '[Image]' : t.reply).filter((l, j) => j > 0 || l !== ''))
  })
  if (st.phase === 'error' && st.detail) lines.push('', ...wrap(`× ${st.detail}`))
  return { lines, starts }
}

// The view may sit below the last full screen while a new turn is pinned to
// the top, the way chat apps scroll a new message up: its reply then streams
// into the empty space under the question instead of below the fold.
function maxTop(): number {
  const { lines, starts } = transcript()
  const full = Math.max(0, lines.length - BODY_LINES)
  return st.pinned ? Math.max(full, starts[starts.length - 1] ?? 0) : full
}
// Moves the view to the start of the live turn (or the last one).
function showLatestTurn() {
  const { starts } = transcript()
  st.pinned = true
  st.top = Math.min(starts[starts.length - 1] ?? 0, maxTop())
}

// --- rendering ---------------------------------------------------------------
const secs = (ms: number) => (ms / 1000).toFixed(1)
const recordingLine = (source: 'G2' | 'BT', startedAt: number) =>
  `● Recording over ${source} · ${secs(performance.now() - startedAt)}s`

function statusLine(lines: number): string {
  const step = BODY_LINES - 1
  const last = maxTop()
  const total = Math.ceil(last / step) + 1
  // Screen numbers are approximate (screens overlap by a line); only the last
  // screen shows total/total, and ↓ means more below.
  const at = st.top >= last ? total : Math.min(total - 1, Math.ceil(st.top / step) + 1)
  const pos = lines > BODY_LINES || last > 0 ? `  ${st.top < last ? '↓' : ''}${at}/${total}` : ''
  if (st.list) return st.list.title
  if (btTest) {
    if (btTest === 'standby') return '○ Ready'
    if (btTest === 'active') return recordingLine('BT', btStartedAt)
    if (btTest === 'pending') return '◎ Confirm on phone'
    if (btTest === 'lost') return '× BT mic lost · Cancelled'
    if (btTest === 'blocked') return '× BT mic unavailable'
    return '○ Recording stopped'
  }
  if (st.ws !== 'open') return `○ G2 Relay offline · ${st.ws}`
  if (!st.page) return '○ ChatGPT page not ready'
  const turn = st.turns.length + (st.live ? 1 : 0)
  const now = performance.now()
  switch (st.phase) {
    case 'idle':
    case 'done': {
      const tag = st.cached ? ' (cached)' : ''
      if (st.phase === 'done' && st.live === null && st.doneAt) {
        const last = st.turns[st.turns.length - 1]
        return `■ #${turn} done · ${last?.reply.length ?? 0} ch · ${secs(st.doneAt - st.stoppedAt)}s${tag}${pos}`
      }
      const title = st.title && st.title !== 'ChatGPT' ? `${clip(st.title, 20)} · ` : ''
      return `● ${turn ? `${title}Turn ${turn}` : 'New chat'}${tag}${pos}`
    }
    case 'starting':
      return '◎ Preparing dictation…'
    case 'listening': {
      if (!inputReady) return '◎ Preparing dictation…'
      const remaining = launchSilence?.remainingMs(now)
      if (remaining != null) return `● Auto-send in ${Math.max(1, Math.ceil(remaining / 1000))}s`
      if (launchSilence?.audioInterrupted(now)) return '○ Audio interrupted · Tap to send'
      return recordingLine(useBt ? 'BT' : 'G2', st.talkStartedAt)
    }
    case 'waiting':
      return `… ${st.detail || 'Processing'} ${secs(now - st.stoppedAt)}s`
    case 'replying':
      return `▶ Replying ${secs(now - st.stoppedAt)}s · ${st.live?.reply.length ?? 0} ch${pos}`
    case 'error':
      return `× Error · Hold to retry${pos}`
  }
}

// Shows a one-off hint instead of the usual one until it times out or is replaced.
function flash(text: string, ms = 2500) {
  st.notice = text
  render()
  setTimeout(() => {
    if (st.notice === text) (st.notice = ''), render()
  }, ms)
}

function hintLine(): string {
  if (st.list) return 'Swipe: select · Tap: open · 2 taps: back'
  if (btTest) return btTest === 'active' ? 'Tap: stop · 2 taps: cancel'
    : btTest === 'pending' ? '2 taps: cancel' : '2 taps: menu'
  if (st.notice) return st.notice
  if (launchAwaitingNewChat) return 'Opening new chat · 2 taps: cancel'
  if (launchPending) return 'Starting voice · 2 taps: cancel'
  switch (st.phase) {
    case 'starting':
    case 'listening':
      return recordingOrigin === 'launch' ? 'Tap: send · 2 taps: cancel' : 'Release: send · 2 taps: cancel'
    case 'waiting':
    case 'replying':
      return 'Swipe: scroll · 2 taps: menu'
    default:
      return 'Hold: talk · Swipe: scroll · 2 taps: menu'
  }
}

const shown = { status: '', body: '', hint: '' }
let rendering = false
let dirty = false
function render() {
  dirty = true
  if (rendering) return
  rendering = true
  void (async () => {
    while (dirty) {
      dirty = false
      if (st.list) break
      const { lines } = transcript()
      st.top = Math.max(0, Math.min(st.top, maxTop()))
      const next = {
        status: statusLine(lines.length),
        body: lines.slice(st.top, st.top + BODY_LINES).join('\n'),
        hint: hintLine(),
      }
      for (const [key, ids] of [['body', BODY], ['status', STATUS], ['hint', HINT]] as const) {
        if (next[key] === shown[key]) continue
        shown[key] = next[key]
        await bridge.textContainerUpgrade(new TextContainerUpgrade({ ...ids, content: next[key] || ' ' }))
      }
      await new Promise(r => setTimeout(r, 120)) // the BLE link is the bottleneck; don't queue updates
    }
    rendering = false
  })()
}

// --- menu and chat list ------------------------------------------------------
// Keep the relay's double-tap menu separate from the firmware's contextual
// menu. Put Exit first so a single tap on the default selection closes it.
const EXIT_MENU_ITEM = { name: 'Exit', run: () => void closeHudImmediately() }
const MENU: ListPage = {
  title: 'Menu',
  items: [
    EXIT_MENU_ITEM,
    { name: 'New chat', run: () => newChat() },
    { name: 'Chat history', run: () => listChats() },
    { name: 'Refresh', run: () => refresh() },
    { name: 'Jump to latest turn', run: () => showLatestTurn() },
    { name: 'Go to beginning', run: () => void ((st.top = 0), (st.pinned = false)) },
    { name: 'Back', run: () => {} },
  ],
}

async function openList(page: ListPage) {
  cancelLaunchStart()
  st.list = page
  await bridge.rebuildPageContainer(
    new RebuildPageContainer({
      containerTotalNum: 3,
      textObject: [box(STATUS, 0, STATUS_H, 2, false, page.title, 0), box(HINT, 288 - STATUS_H, STATUS_H, 1, false, hintLine(), 0)],
      listObject: [
        new ListContainerProperty({
          xPosition: 0,
          yPosition: STATUS_H,
          width: 576,
          height: 288 - 2 * STATUS_H,
          borderWidth: 0,
          borderColor: 5,
          paddingLength: 4,
          ...LIST,
          isEventCapture: 1,
          itemContainer: new ListItemContainerProperty({
            itemCount: page.items.length,
            itemWidth: 560,
            isItemSelectBorderEn: 1,
            itemName: page.items.map(i => i.name),
          }),
        }),
      ],
    }),
  )
}

async function closeList(pick?: number) {
  const selected = pick === undefined ? undefined : st.list?.items[pick]
  // Exit directly from the list instead of spending a BLE rebuild on a page
  // we are about to close. Keep the list available if the SDK rejects exit.
  if (selected === EXIT_MENU_ITEM) {
    selected.run()
    return
  }
  st.list = null
  await bridge.rebuildPageContainer(new RebuildPageContainer(mainPage()))
  shown.status = shown.body = shown.hint = ''
  selected?.run()
  render()
}

// The page answers list-chats with {t: "chats"}; the list then opens. A rebuild
// over about 1 KB fails on the glasses (experiment 6), so it goes a few short
// titles at a time.
const CHATS_PER_PAGE = 8
const CHAT_TITLE_UNITS = 24
function listChats() {
  if (st.ws !== 'open' || !st.page) return flash('ChatGPT page is disconnected')
  st.chats = null
  send({ t: 'list-chats' })
  flash('Loading chats…', 6000)
}

function chatsPage(n: number): ListPage {
  const chats = st.chats ?? []
  const pages = Math.max(1, Math.ceil(chats.length / CHATS_PER_PAGE))
  const items = chats.slice(n * CHATS_PER_PAGE, (n + 1) * CHATS_PER_PAGE).map(c => ({
    name: `${c.current ? '● ' : ''}${clip(c.title || '(Untitled)', CHAT_TITLE_UNITS)}`,
    run: () => openChat(c),
  }))
  if (pages > 1) items.push({ name: n + 1 < pages ? 'More…' : 'First page', run: () => void openList(chatsPage((n + 1) % pages)) })
  items.push({ name: 'Back', run: () => {} })
  return { title: `Chat history ${n + 1}/${pages} · ${chats.length} chats`, items }
}

function openChat(c: Chat) {
  if (c.current) return showLatestTurn()
  if (busy()) return flash('Finish current turn before switching')
  // Show nothing of the old conversation meanwhile; its history follows.
  st.turns = []
  st.live = null
  st.title = c.title
  st.chat = c.id
  st.cached = false
  st.top = 0
  send({ t: 'open-chat', id: c.id })
  flash(`Opening: ${clip(c.title, 30)}`, 8000)
}

// Asks the page to drop whatever turn is stuck and resend the conversation;
// a page that doesn't answer in time gets reloaded by the app.
const REFRESH_MS = 10_000
let refreshTimer: ReturnType<typeof setTimeout> | null = null
function refresh() {
  if (st.ws !== 'open') return flash('G2 Relay is disconnected')
  if (st.phase === 'listening' || st.phase === 'starting') void stopTalk(false)
  st.live = null
  st.phase = 'idle'
  st.detail = ''
  if (refreshTimer) clearTimeout(refreshTimer)
  if (!st.page) return reloadPage()
  send({ t: 'refresh' })
  flash('Refreshing…', REFRESH_MS)
  refreshTimer = setTimeout(reloadPage, REFRESH_MS)
}
function reloadPage() {
  refreshTimer = null
  send({ t: 'reload' })
  flash('Page unresponsive; reloading…', 20_000)
}

// --- local cache -------------------------------------------------------------
// The last turns, so reopening the plugin shows the conversation at once.
async function saveCache() {
  const turns = st.turns.slice(-CACHE_TURNS).map(t => ({ ...t, reply: t.reply.slice(0, 4000) }))
  await bridge.setLocalStorage(CACHE_KEY, JSON.stringify({ title: st.title, chat: st.chat, turns }))
}

async function loadCache() {
  try {
    const raw = await bridge.getLocalStorage(CACHE_KEY)
    if (!raw || st.turns.length) return
    const c = JSON.parse(raw)
    if (!Array.isArray(c.turns)) return
    st.turns = c.turns
    st.title = c.title ?? ''
    st.chat = c.chat
    st.cached = true
    showLatestTurn()
    render()
  } catch {
    // A broken cache only costs the instant start.
  }
}

// --- broker connection -----------------------------------------------------
let ws: WebSocket | null = null
let backoff = 1000
const send = (obj: Record<string, unknown>) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(obj))

// A one-shot local check uses a separate session with no browser peer, audio
// transport or SDK mic. A regular chat can never be converted into a test.
type BtTest = 'standby' | 'pending' | 'active' | 'lost' | 'blocked' | 'ended'
let btTest: BtTest | null = null
let btStartedAt = 0
let btTimer: ReturnType<typeof setInterval> | null = null
let btDeadline: ReturnType<typeof setTimeout> | null = null
let chatSocket = false
let useBt = false
let btTurn = 0
const IDENTITY_KEY = 'chatrelay.bt-key-v1'

// Only the local companion can ask for this proof, once before the first peer.
// A private key stays in the plugin's storage, outside the connection URL.
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
async function provePlugin(socket: WebSocket, nonce: string) {
  if (!/^[a-f0-9]{48}$/.test(nonce) || !BROKER.startsWith('ws://127.0.0.1:8777/')) return
  let response: Record<string, unknown> = { t: 'bt-proof' }
  try {
    const ec = { name: 'ECDSA', namedCurve: 'P-256' }
    const raw = await bridge.getLocalStorage(IDENTITY_KEY)
    let privateKey: CryptoKey
    let key: string
    if (raw) {
      const data = JSON.parse(raw)
      privateKey = await crypto.subtle.importKey('jwk', data.privateKey, ec, false, ['sign'])
      key = data.key
    } else {
      const pair = await crypto.subtle.generateKey(ec, true, ['sign', 'verify'])
      privateKey = pair.privateKey
      key = hex(await crypto.subtle.exportKey('spki', pair.publicKey))
      const data = JSON.stringify({ key, privateKey: await crypto.subtle.exportKey('jwk', privateKey) })
      const saved = await bridge.setLocalStorage(IDENTITY_KEY, data)
      if (!saved && await bridge.getLocalStorage(IDENTITY_KEY) !== data) throw new Error('storage unavailable')
    }
    const bytes = new TextEncoder().encode(`g2-bt-v1|${launchId}|${nonce}`)
    const proof = hex(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, bytes))
    response = { t: 'bt-proof', key, proof }
  } catch {
    // Unavailable crypto or storage keeps this launch on the normal G2 path.
  }
  if (socket === ws && !closingHud && !chatSocket && !btTest) send(response)
}

function liveAudio(msg: any) {
  if (!useBt || msg.turn !== btTurn || !st.live) return
  if (msg.t === 'bt-abort') {
    if (st.phase !== 'waiting' && recordingOrigin === null) return
    if (talkTimer) clearInterval(talkTimer)
    talkTimer = null
    pendingStopIntent = null
    recordingOrigin = null
    launchSilence = null
    st.live = null
    st.phase = 'idle'
    return flash('BT mic lost · Cancelled', 5000)
  }
  if (!recordingOrigin || !Array.isArray(msg.levels)) return
  const now = performance.now()
  if (!inputReady) {
    inputReady = true
    st.talkStartedAt = now
    render()
  }
  st.frames++
  if (st.phase === 'listening' && recordingOrigin === 'launch' && now - st.talkStartedAt < MAX_TALK_MS &&
      msg.levels.length && launchSilence?.pushLevels(msg.levels, now)) void stopTalk(true)
}

function finishBtTest(result: 'lost' | 'blocked' | 'ended', notify = false) {
  if (btTest !== 'active' && btTest !== 'pending') return
  btTest = result
  if (btTimer) clearInterval(btTimer)
  if (btDeadline) clearTimeout(btDeadline)
  btTimer = btDeadline = null
  if (notify) send({ t: 'bt-end' })
  render()
}

function testUpdate(event: string) {
  if (closingHud || chatSocket) return
  if ((event === 'pending' || event === 'standby') && !btTest) {
    const ready = launchPending && !st.list && st.phase === 'idle'
    cancelLaunchStart()
    btTest = event
    st.turns = []
    st.live = null
    st.top = 0
    if (event === 'standby') return render()
    if (!ready) return finishBtTest('ended', true)
    btDeadline = setTimeout(() => finishBtTest('blocked', true), 75_000)
  } else if (event === 'active' && btTest === 'pending') {
    btTest = 'active'
    btStartedAt = performance.now()
    btTimer = setInterval(render, 500)
  } else if (event === 'ended' || event === 'lost' || event === 'blocked') {
    return finishBtTest(event)
  }
  render()
}

function connect() {
  liveHistoryReceived = false
  const socket = new WebSocket(`${BROKER}&bt=1&launch=${launchId}&resume=${hasConnected ? 1 : 0}`)
  let challenged = false
  ws = socket
  socket.binaryType = 'arraybuffer'
  socket.onopen = () => {
    if (ws !== socket) return
    hasConnected = true
    backoff = 1000
    st.ws = 'open'
    render()
    maybeStartLaunchRecording()
  }
  socket.onclose = ev => {
    if (ws !== socket || closingHud) return
    if (btTest) return finishBtTest('lost')
    cancelLaunchStart()
    liveHistoryReceived = false
    st.ws = `retry in ${backoff / 1000}s`
    console.debug(`[relay] broker closed ${ev.code}`)
    st.page = false
    // A closed socket cannot deliver cancel. Invalidate the local turn so a
    // pending microphone-stop call cannot leave us waiting after reconnect.
    if (busy()) pageLost()
    render()
    setTimeout(connect, backoff)
    backoff = Math.min(backoff * 2, 10_000)
  }
  socket.onmessage = ev => {
    if (ws !== socket || socket.readyState !== WebSocket.OPEN || closingHud || typeof ev.data !== 'string') return
    const msg = JSON.parse(ev.data)
    if (msg.t === 'bt-check') {
      if (msg.launch === launchId) testUpdate(msg.event)
      return
    }
    if (btTest) return
    if (msg.t === 'bt-challenge') {
      if (!chatSocket && !challenged && msg.launch === launchId) {
        challenged = true
        void provePlugin(socket, msg.nonce)
      }
      return
    }
    if (msg.t === 'bt-input') {
      if (challenged && !chatSocket && msg.launch === launchId) useBt = true
      return
    }
    if (msg.t === 'bt-audio' || msg.t === 'bt-abort') return liveAudio(msg)
    chatSocket = true
    onMessage(msg)
  }
}

// The page reports errors in English; the common ones get a concise English line.
const ERRORS: [RegExp, string][] = [
  [/^audio not armed/, 'Audio not ready. Tap the ChatGPT page on your phone once.'],
  [/^dictation button not found/, 'Dictation button not found. Check login or page changes.'],
  [/^page did not open the mic/, 'ChatGPT did not open the microphone.'],
  [/^dictation done button not found/, 'Cannot find the end-dictation button.'],
  [/^transcript empty/, 'Empty transcript. No audio may have been recorded.'],
  [/^no transcribe response/, 'ChatGPT returned no transcription.'],
  [/^send button not found/, 'Cannot find the Send button.'],
  [/^new chat button not found/, 'Cannot find the New chat button.'],
  [/^new chat did not open/, 'New chat did not open.'],
  [/^chat not found in the sidebar/, 'Chat not found in the sidebar.'],
  [/^chat did not open/, 'Chat did not open.'],
  [/^page shows another chat/, 'Phone showed another chat. Resynced; please repeat.'],
  [/^reply still in progress/, 'ChatGPT is still replying. Wait for it to finish.'],
  [/^no reply started/, 'No reply in 60 seconds. Open Menu > Refresh.'],
  [/^reply timed out/, 'Reply timed out. Open Menu > Refresh.'],
  [/^composer not empty/, 'Old draft could not be cleared; not sent. Clear it on your phone.'],
]
const errorText = (e: string) => ERRORS.find(([re]) => re.test(e))?.[1] ?? e

const busy = () => st.phase === 'starting' || st.phase === 'listening' || st.phase === 'waiting' || st.phase === 'replying'

function onMessage(msg: any) {
  switch (msg.t) {
    case 'peer':
      if (msg.page && !st.page) send({ t: 'get-history' })
      if (!msg.page) {
        liveHistoryReceived = false
        if (st.page) cancelLaunchStart()
      }
      // A reload or crash mid-turn: no reply is coming.
      if (!msg.page && st.page && busy()) pageLost()
      st.page = !!msg.page
      break
    case 'history':
      // Mid-turn the live turn is newer than the page's DOM; it arrives again later.
      if (busy()) break
      if (refreshTimer) clearTimeout(refreshTimer)
      refreshTimer = null
      st.notice = ''
      st.turns = (msg.turns as Turn[]).map(t => ({ user: t.user ?? '', reply: t.reply ?? '', done: true }))
      st.live = null
      st.title = msg.title ?? ''
      st.chat = msg.chat ?? null
      st.cached = false
      liveHistoryReceived = msg.chat === null || typeof msg.chat === 'string'
      if (launchAwaitingNewChat && msg.why === 'new-chat') {
        if (msg.chat === null && st.turns.length === 0) clearLaunchNewChatWait()
        else {
          cancelLaunchStart()
          flash('New chat not confirmed · Menu > New chat', 6000)
        }
      }
      if (st.phase === 'error') st.phase = 'idle'
      showLatestTurn()
      void saveCache()
      if (msg.why === 'resync') flash('Chat resynced to phone. Please repeat.', 5000)
      else if (msg.why === 'refresh') flash('Refreshed', 2000)
      break
    case 'chats':
      st.chats = msg.chats as Chat[]
      st.notice = ''
      if (!st.chats.length) flash('No chats in sidebar')
      else if (!st.list && !busy()) void openList(chatsPage(0))
      break
    case 'status':
      if (msg.s === 'error') {
        cancelLaunchStart()
        recordingOrigin = null
        launchSilence = null
        pendingStopIntent = null
        st.notice = ''
        st.phase = 'error'
        st.detail = errorText(String(msg.error ?? 'Unknown error'))
        if (talkTimer) clearInterval(talkTimer)
        talkTimer = null
        if (!useBt) void bridge.audioControl(false)
        showLatestTurn()
      } else if (msg.s === 'listening' && st.phase === 'starting') {
        st.phase = 'listening'
      } else if (st.phase === 'waiting') {
        st.detail = { finishing: 'Finishing dictation', transcribing: 'Transcribing', sent: 'Waiting for reply' }[msg.s as string] ?? msg.s
      }
      break
    case 'transcript':
      if (st.live) st.live.user = msg.text
      break
    case 'reply':
      if (st.phase === 'listening' || st.phase === 'starting' || !st.live) break
      if (!st.firstReplyAt && msg.text) {
        st.firstReplyAt = performance.now()
        send({ t: 'metric', firstTextAfterStopMs: Math.round(st.firstReplyAt - st.stoppedAt) })
      }
      st.live.reply = msg.text
      st.phase = msg.done ? 'done' : 'replying'
      if (msg.done) {
        if ('chat' in msg) st.chat = msg.chat
        send({ t: 'metric', doneAfterStopMs: Math.round(performance.now() - st.stoppedAt), replyChars: msg.text.length, lines: wrap(msg.text).length })
        st.live.done = true
        st.doneAt = performance.now()
        st.turns.push(st.live)
        st.live = null
        void saveCache()
      }
      break
  }
  render()
  maybeStartLaunchRecording()
}

function pageLost() {
  cancelLaunchStart()
  recordingOrigin = null
  launchSilence = null
  pendingStopIntent = null
  if (talkTimer) clearInterval(talkTimer)
  talkTimer = null
  if (!useBt) void bridge.audioControl(false)
  st.live = null
  st.phase = 'error'
  st.detail = 'ChatGPT page disconnected. Message or reply may not have been delivered.'
}

function newChat() {
  cancelLaunchStart()
  st.turns = []
  st.live = null
  st.top = 0
  st.title = ''
  st.chat = null
  st.cached = false
  st.firstReplyAt = 0
  st.phase = 'idle'
  send({ t: 'new-chat' })
  void saveCache()
}

// --- launch-only audio endpoint detection -----------------------------------
// The Even SDK supplies signed 16-bit little-endian PCM at 16 kHz. Analyze
// 20 ms windows, without changing or retaining the audio sent to the broker.
// This is an adaptive energy detector, not a speech-recognition model. Its
// conservative thresholds favor continued listening over premature submission.
const PCM_SAMPLES_PER_MS = 16
const PCM_WINDOW_MS = 20
const PCM_WINDOW_SAMPLES = PCM_SAMPLES_PER_MS * PCM_WINDOW_MS
const PCM_GAP_MS = 500
const SPEECH_ARM_MS = 200
const SPEECH_RESUME_MS = 200
const MIN_SPEECH_DBFS = -44
const MIN_RESUME_DBFS = -46
// Start with the proven G2 settings. Earbud gain can be tuned independently.
const BT_SPEECH_DBFS = -44
const BT_RESUME_DBFS = -46

class LaunchSilenceDetector {
  private readonly speechFloor: number
  private readonly resumeFloor: number

  constructor(bluetooth = false) {
    this.speechFloor = bluetooth ? BT_SPEECH_DBFS : MIN_SPEECH_DBFS
    this.resumeFloor = bluetooth ? BT_RESUME_DBFS : MIN_RESUME_DBFS
  }

  private noiseDb = -58
  private evidenceMs = 0
  private resumeEvidenceMs = 0
  private armed = false
  private quietMs = 0
  private quietSince: number | null = null
  private lastAudioAt: number | null = null
  private samples = 0
  private sum = 0
  private sumSquares = 0

  private resetQuiet() {
    this.quietMs = 0
    this.quietSince = null
  }

  private resetWindow() {
    this.samples = this.sum = this.sumSquares = 0
  }

  private interrupt() {
    // A lost/delayed audio event is not evidence of quiet. Require a fresh,
    // continuous quiet interval after a gap, and discard incomplete windows.
    this.resetQuiet()
    this.resetWindow()
    this.evidenceMs = 0
    this.resumeEvidenceMs = 0
    this.lastAudioAt = null
  }

  audioInterrupted(now: number): boolean {
    return this.lastAudioAt !== null && now - this.lastAudioAt > PCM_GAP_MS
  }

  remainingMs(now: number): number | null {
    if (!this.armed || this.quietSince === null || this.lastAudioAt === null || this.audioInterrupted(now)) return null
    // Require both actual received quiet audio and elapsed time; timers or
    // a burst of buffered events cannot invent missing seconds of silence.
    const observedMs = Math.min(this.quietMs, Math.max(0, now - this.quietSince))
    return Math.max(0, AUTO_SEND_SILENCE_MS - observedMs)
  }

  push(pcm: Uint8Array, now: number): boolean {
    if (!pcm.length || pcm.length % 2 !== 0 || pcm.length / 2 / PCM_SAMPLES_PER_MS > PCM_GAP_MS) {
      this.interrupt()
      return false
    }
    if (this.audioInterrupted(now)) this.interrupt()
    this.lastAudioAt = now
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    const count = pcm.length / 2
    for (let i = 0; i < count; i++) {
      const sample = view.getInt16(i * 2, true) / 32768
      this.sum += sample
      this.sumSquares += sample * sample
      if (++this.samples < PCM_WINDOW_SAMPLES) continue
      const mean = this.sum / this.samples
      const variance = Math.max(1e-12, this.sumSquares / this.samples - mean * mean)
      const db = 10 * Math.log10(variance)
      this.resetWindow()

      this.observe(db, now - (count - i - 1) / PCM_SAMPLES_PER_MS)
    }
    return this.shouldSend(now)
  }

  // Bluetooth PCM stays in the companion. Each number represents exactly
  // one complete 320-sample window, even when Android reads a partial frame.
  pushLevels(levels: number[], now: number): boolean {
    if (!levels.length || levels.length > PCM_GAP_MS / PCM_WINDOW_MS ||
        levels.some(db => !Number.isFinite(db) || db < -120.01 || db > 0.01)) {
      this.interrupt()
      return false
    }
    if (this.audioInterrupted(now)) this.interrupt()
    this.lastAudioAt = now
    levels.forEach((db, i) => this.observe(db, now - (levels.length - i - 1) * PCM_WINDOW_MS))
    return this.shouldSend(now)
  }

  private observe(db: number, endAt: number) {
    const speechDb = Math.max(this.speechFloor, this.noiseDb + 12)
    const resumeDb = Math.max(this.resumeFloor, this.noiseDb + 8)
    const backgroundDb = resumeDb
    if (db < backgroundDb || (!this.armed && db < speechDb)) {
      const target = Math.max(-80, Math.min(-35, db))
      this.noiseDb += (target - this.noiseDb) * (target < this.noiseDb ? 0.05 : 0.015)
    }

    if (!this.armed) {
      if (db >= speechDb) this.evidenceMs += PCM_WINDOW_MS
      else this.evidenceMs = Math.max(0, this.evidenceMs - PCM_WINDOW_MS)
      if (this.evidenceMs >= SPEECH_ARM_MS) this.armed = true
      this.resetQuiet()
      return
    }

    if (db >= resumeDb) {
      // A breath, click or other brief loud event pauses the countdown,
      // but only 200 ms of consecutive qualifying windows resets it.
      // Do not submit while a possible speech onset is being evaluated.
      this.resumeEvidenceMs = Math.min(SPEECH_RESUME_MS, this.resumeEvidenceMs + PCM_WINDOW_MS)
      if (this.resumeEvidenceMs >= SPEECH_RESUME_MS) this.resetQuiet()
      return
    }

    // Brief activity did not qualify as resumed speech. Preserve the
    // accumulated quiet time, excluding the louder candidate windows.
    this.resumeEvidenceMs = 0
    if (this.quietSince === null) this.quietSince = endAt - PCM_WINDOW_MS
    this.quietMs += PCM_WINDOW_MS
  }

  private shouldSend(now: number): boolean {
    // Evaluate only after the entire packet. A candidate onset at the
    // deadline must either resolve as brief noise or reset the countdown.
    return this.resumeEvidenceMs === 0 && this.remainingMs(now) === 0
  }
}

// --- talking ---------------------------------------------------------------
let talkTimer: ReturnType<typeof setInterval> | null = null

async function startTalk(origin: 'launch' | 'hold' = 'hold') {
  cancelLaunchStart()
  if (btTest) return
  if (st.ws !== 'open' || !st.page) return render()
  if (closingHud || st.list || busy()) return
  recordingOrigin = origin
  inputReady = false
  launchSilence = origin === 'launch' ? new LaunchSilenceDetector(useBt) : null
  st.phase = 'starting'
  st.live = { user: '', reply: '', done: false }
  st.frames = 0
  st.firstReplyAt = 0
  st.doneAt = 0
  st.detail = ''
  st.talkStartedAt = performance.now()
  showLatestTurn()
  render()
  const start = useBt ? { t: 'bt-start', turn: ++btTurn } : { t: 'start' }
  send(st.chat === undefined ? start : { ...start, chat: st.chat })
  // Never leave a second timer running (a leaked one kept sending "stop" every 500 ms).
  if (talkTimer) clearInterval(talkTimer)
  if (useBt) {
    // No SDK microphone request at any point on the Bluetooth path.
    talkTimer = setInterval(() => {
      if (!recordingOrigin) return
      const elapsed = performance.now() - st.talkStartedAt
      if ((!inputReady || st.phase === 'starting') && elapsed >= 15_000) {
        void stopTalk(false)
        return flash('BT mic unavailable · Cancelled', 4000)
      }
      if (elapsed >= MAX_TALK_MS) {
        const submit = recordingOrigin === 'hold'
        void stopTalk(submit)
        if (!submit) flash('Recording timed out · Hold to talk', 4000)
        return
      }
      send({ t: 'bt-alive', turn: btTurn })
      render()
    }, 500)
    return
  }
  const turn = st.live
  const ok = await bridge.audioControl(true, AudioInputSource.Glasses)
  if (st.live !== turn && recordingOrigin !== null) return
  // The page may already have refused the turn (another chat, a reply still going).
  if (recordingOrigin === null || (st.phase !== 'starting' && st.phase !== 'listening')) return void bridge.audioControl(false)
  if (!ok) {
    recordingOrigin = null
    launchSilence = null
    st.phase = 'error'
    st.detail = 'Glasses microphone did not start.'
    st.live = null
    send({ t: 'cancel' })
    return render()
  }
  inputReady = true
  render()
  talkTimer = setInterval(() => {
    if (st.phase !== 'listening' && st.phase !== 'starting') {
      if (talkTimer) clearInterval(talkTimer)
      talkTimer = null
    } else if (performance.now() - st.talkStartedAt > MAX_TALK_MS) {
      // An unattended launch should not submit a minute of ambient audio.
      // Held recordings keep their existing maximum-duration submission.
      const sendIt = recordingOrigin === 'hold'
      void stopTalk(sendIt)
      if (!sendIt) flash('Recording timed out · Hold to talk', 4000)
    }
    else render()
  }, 500)
}

async function stopTalk(sendIt: boolean) {
  if (recordingOrigin === null) {
    // Honor cancellation until the pending microphone shutdown actually
    // sends the stop command; a concurrent tap cannot submit a second turn.
    if (!sendIt && pendingStopIntent) pendingStopIntent.sendIt = false
    return
  }
  const live = st.live
  const intent = { sendIt }
  pendingStopIntent = intent
  recordingOrigin = null
  launchSilence = null
  if (talkTimer) clearInterval(talkTimer)
  talkTimer = null
  if (!useBt) await bridge.audioControl(false)
  // A disconnect/error or a different turn may arrive while the bridge stops
  // capture. Do not overwrite that state or submit the stale turn afterward.
  if (pendingStopIntent !== intent) return
  pendingStopIntent = null
  if (st.live !== live || (st.phase !== 'starting' && st.phase !== 'listening')) return
  sendIt = intent.sendIt
  st.stoppedAt = performance.now()
  // A brush of the touchpad records next to nothing, and ChatGPT answers that
  // with an empty transcript: drop it instead.
  if (sendIt && ((useBt && (!inputReady || st.phase !== 'listening')) || st.stoppedAt - st.talkStartedAt < MIN_TALK_MS)) {
    sendIt = false
    flash('Too short; cancelled · Hold to talk')
  }
  if (sendIt) {
    send(useBt ? { t: 'bt-stop', turn: btTurn }
      : { t: 'stop', frames: st.frames, talkMs: Math.round(st.stoppedAt - st.talkStartedAt) })
    st.phase = 'waiting'
    st.detail = 'Finishing dictation'
    // Ticks the waiting/replying clock on the status line only.
    const tick = setInterval(() => (st.phase === 'waiting' || st.phase === 'replying' ? render() : clearInterval(tick)), 500)
  } else {
    send(useBt ? { t: 'bt-cancel', turn: btTurn } : { t: 'cancel' })
    st.live = null
    st.phase = 'idle'
  }
  render()
}

function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

function scroll(dir: 1 | -1) {
  // Scrolling back releases the pin; the conversation then ends at the bottom edge.
  if (dir < 0) st.pinned = false
  st.top = Math.max(0, Math.min(st.top + dir * (BODY_LINES - 1), maxTop()))
  render()
}

// The private beta can use immediate exit. Do not send a new turn or cancel
// an already submitted reply; the companion browser keeps running.
async function closeHudImmediately() {
  cancelLaunchStart()
  if (closingHud) return
  closingHud = true
  try {
    const closed = await bridge.shutDownPageContainer(0)
    if (closed) return
  } catch {
    // If the SDK refuses to close, leave the plugin usable.
  }
  closingHud = false
  await closeList()
  flash('Could not close HUD · Try again', 3000)
}

bridge.onEvenHubEvent(event => {
  if (closingHud) return
  if (btTest && !st.list) {
    if (event.audioEvent) return
    const type = eventTypeOf(event.sysEvent) ?? eventTypeOf(event.textEvent)
    if (btTest === 'pending' || btTest === 'active') {
      if (type === OsEventTypeList.DOUBLE_CLICK_EVENT ||
          (btTest === 'active' && type === OsEventTypeList.CLICK_EVENT)) finishBtTest('ended', true)
    } else if (type === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      void openList({ title: 'Menu', items: [EXIT_MENU_ITEM, { name: 'Back', run: () => {} }] })
    }
    return
  }
  if (event.audioEvent) {
    if (useBt) return
    if (recordingOrigin !== null && (st.phase === 'starting' || st.phase === 'listening')) {
      st.frames++
      const pcm = new Uint8Array(event.audioEvent.audioPcm)
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(pcm)
        const now = performance.now()
        if (st.phase === 'listening' && recordingOrigin === 'launch' && now - st.talkStartedAt < MAX_TALK_MS &&
            launchSilence?.push(pcm, now)) {
          void stopTalk(true)
        }
      }
    }
    return
  }
  if (st.list) {
    // The list moves its own selection; only a click reaches us. The first
    // item's index is left out of the event, so a missing one means 0.
    if (event.listEvent && eventTypeOf(event.listEvent) === OsEventTypeList.CLICK_EVENT) void closeList(event.listEvent.currentSelectItemIndex ?? 0)
    else if (eventTypeOf(event.sysEvent) === OsEventTypeList.DOUBLE_CLICK_EVENT) void closeList()
    return
  }
  const type = eventTypeOf(event.sysEvent) ?? eventTypeOf(event.textEvent)
  const talking = st.phase === 'listening' || st.phase === 'starting'
  switch (type) {
    case OsEventTypeList.DOUBLE_CLICK_EVENT:
      if (launchPending) {
        cancelLaunchStart()
        return flash('Auto recording cancelled · Hold to talk')
      }
      return void (talking ? stopTalk(false) : openList(MENU))
    case OsEventTypeList.CLICK_EVENT:
      // Submit the launch recording, or a held turn whose release was lost.
      if (talking) void stopTalk(true)
      return
    case OsEventTypeList.LONG_PRESS_EVENT:
      // A custom launch shortcut can deliver its press/release to the new
      // plugin. Wait for the automatic path; do not relabel it as held.
      if (launchPending) return
      if (st.phase === 'waiting' || st.phase === 'replying') flash('Wait for reply · Stuck? Menu > Refresh', 4000)
      else if (!talking) void startTalk()
      return
    case OsEventTypeList.LONG_PRESS_RELEASE_EVENT:
      if (talking && recordingOrigin === 'hold') void stopTalk(true)
      return
    case OsEventTypeList.SCROLL_BOTTOM_EVENT:
      cancelLaunchStart()
      return scroll(1)
    case OsEventTypeList.SCROLL_TOP_EVENT:
      cancelLaunchStart()
      return scroll(-1)
  }
})

if (params.get('calib')) {
  // Each line should fill the width exactly; the last visible line shows how many fit.
  const rows = ['1234567890'.repeat(5), '中'.repeat(23) + '|', '中'.repeat(24) + '|', 'Mixed 中英 text with spaces 混排测试'.repeat(2)]
  for (let i = 1; i <= 10; i++) rows.push(`line ${i} ` + '一二三四五六七八九十'.repeat(2))
  void bridge.textContainerUpgrade(new TextContainerUpgrade({ ...BODY, content: rows.join('\n') }))
} else {
  await loadCache()
  connect()
  render()
}

