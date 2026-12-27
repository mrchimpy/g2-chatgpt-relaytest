// ChatGPT Relay, glasses side (Even Hub plugin): talk to chatgpt.com through
// the G2 Relay Android app on the same phone, read the whole conversation.
//
//   open          prepare a fresh conversation with both inputs idle
//   single tap    start dictation, tap again to send, or select a menu item
//   swipe up/down scroll the conversation by a screen
//   double tap    cancel a recording, back out of a list, or focus the FaceClaw switcher
//   tap then hold FaceClaw window menu with relay actions (stock host: double tap)
//   menu Exit    close the HUD immediately; first item is selected by default
// Talking waits until the reply has finished: a turn started over a streaming
// reply took that reply for its own. Every start carries the conversation the
// glasses show, and the page refuses it if another one is open (then sends
// its own), so a turn never lands in a conversation the glasses don't show.
// Refresh in the menu asks the page to drop a stuck turn and resend the
// conversation; if it doesn't answer, the app reloads chatgpt.com.
// An unsent recording is discarded at 60 seconds.
// FaceClaw recognizes tap-then-hold itself. Never start a timer on a single tap.
//
// The screen has a dim status line and the conversation. Standard also has
// a hint footer. Only the visible screen of the conversation is ever
// sent to the glasses: a container takes ~2 KB per update and less when the
// page is rebuilt, and the firmware ignores partial updates (experiment 6 in
// docs/界面改造方案.md). The body receives swipes directly. Even Hub
// animates them itself. FaceClaw needs the plugin to move the text.
//
// Audio goes to the broker as binary 16 kHz s16le frames, framed by
// {t: "start"} and {t: "stop"}. The page answers with {t: "status"},
// {t: "transcript"}, {t: "reply", text, done} and {t: "history", turns}.
//
// ?broker=127.0.0.1:8777 overrides the broker address; ?calib=1 shows a
// wrapping test card instead (use ?calib=1&lines=8 or &lines=9).
import {
  waitForEvenAppBridge,
  TextContainerProperty,
  ListContainerProperty,
  ListItemContainerProperty,
  MenuContainerProperty,
  MenuItemProperty,
  CreateStartUpPageContainer,
  RebuildPageContainer,
  TextContainerUpgrade,
  OsEventTypeList,
  AudioInputSource,
} from '@evenrealities/even_hub_sdk'
import { BODY_MARGIN, HUD_WIDTH, pageRanges, wrap } from './text-layout.ts'

const params = new URL(location.href).searchParams
const BROKER = `ws://${params.get('broker') ?? '127.0.0.1:8777'}/?role=glasses`
// One identity for this plugin instance, including retries. This is for
// deduplication only. A socket cannot authorize an Android microphone.
const launchId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
let hasConnected = false
const MAX_TALK_MS = 60_000
const PREPARE_MS = 15_000
const BRIDGE_MS = 2_000
const MIN_TALK_MS = 800
const TALK_HINT = 'Tap: send · 2 taps: cancel'
const CACHE_KEY = 'chatrelay.history'
const CACHE_TURNS = 20

const bridge = await waitForEvenAppBridge()

// A FaceClaw window menu is owned by the host. An ordinary Even host
// still needs our list-based menu and the original double-tap binding.
type FaceclawHost = {
  addWindowLifecycleListener?: (cb: (event: { type: string }) => void) => void
  returnToAppSwitcher?: () => void
  createLayout?: (page: ReturnType<typeof mainPage>) => Promise<boolean>
  replaceLayout?: (page: ReturnType<typeof mainPage>) => Promise<boolean>
}
function faceclawHost(): FaceclawHost | undefined {
  try {
    return (globalThis as { getFaceclawExtensions?: () => FaceclawHost }).getFaceclawExtensions?.()
  } catch {
    return undefined
  }
}
const host = faceclawHost()
const nativeMenu = typeof host?.returnToAppSwitcher === 'function'
const canExtend = nativeMenu && typeof host?.createLayout === 'function' && typeof host.replaceLayout === 'function'
const menuHint = nativeMenu ? 'Tap then hold: menu' : '2 taps: menu'

// --- layout ------------------------------------------------------------------
// Measured in the simulator: body lines are ~27.3 px apart; a bare status or
// hint line needs 28 px and clips below that.
const LINE_PX = 28
const DISPLAY_KEY = 'chatrelay.display'
const PROFILES = {
  standard: { name: 'Standard', lines: 8, footer: true },
  compact: { name: 'Compact A', lines: 9, footer: false },
  extended: { name: 'Compact A Extended', lines: 15, footer: false },
} as const
type Profile = keyof typeof PROFILES

async function preferredProfile(): Promise<Profile> {
  if (params.get('lines') === '8') return 'standard'
  if (params.get('lines') === '9') return 'compact'
  if (canExtend && params.get('lines') === '15') return 'extended'
  // A WebView can keep the display choice across a simulator restart that
  // clears the SDK store. The SDK also covers launches on a different port.
  try {
    const local = localStorage.getItem(DISPLAY_KEY)
    if (local === 'standard' || local === 'compact') return local
    if (local === 'extended') return canExtend ? 'extended' : 'compact'
  } catch {
    // Some WebViews do not expose origin storage.
  }
  try {
    const saved = await bridge.getLocalStorage(DISPLAY_KEY)
    if (saved === 'extended' && canExtend) return 'extended'
    return saved === 'standard' ? 'standard' : 'compact'
  } catch {
    return 'compact'
  }
}

let profile = await preferredProfile()
const STATUS = { containerID: 1, containerName: 'status' }
const BODY = { containerID: 2, containerName: 'body' }
const HINT = { containerID: 3, containerName: 'hint' }
const LIST = { containerID: 4, containerName: 'list' }

const box = (ids: { containerID: number; containerName: string }, y: number, h: number, color: number, capture: boolean, content = '', margin = 0) =>
  new TextContainerProperty({
    xPosition: margin,
    yPosition: y,
    width: HUD_WIDTH - 2 * margin,
    height: h,
    borderWidth: 0,
    borderColor: 5,
    paddingLength: 0,
    ...ids,
    content,
    textColor: color,
    isEventCapture: capture ? 1 : 0,
  })

// Share the order, labels and handlers across both menus. The SDK reserves
// item ID zero. Exit stays first, so tap-then-hold followed by tap exits.
const EXIT_MENU_ITEM = { name: 'Exit', run: () => void closeHudImmediately() }
const MENU: ListPage = {
  title: 'Menu',
  items: [
    EXIT_MENU_ITEM,
    { name: 'New chat', run: () => newChat() },
    { name: 'Chat history', run: () => listChats() },
    { name: 'Refresh', run: () => refresh() },
    { name: 'Jump to latest turn', run: () => showLatestTurn() },
    { name: 'Go to beginning', run: () => startReading(0) },
    { name: 'Display', submenu: displayPage },
    { name: 'Back', run: () => {} },
  ],
}

// Stock BLE page builds have a tighter size limit than text upgrades, so
// only FaceClaw's locally rendered swipe frames include their content.
// The simulator moves the text by up to 16 px on a swipe. Use horizontal
// margins instead of all-sided padding to leave 16 px (Standard) or 17 px
// (Compact A) for the bounce within the body, without a scrollbar.
const STATUS_H = LINE_PX
type HudText = { status: string; body: string; hint: string }
function mainPage(mode: Profile, text?: HudText, offset = 0) {
  const { footer } = PROFILES[mode]
  // The extension lifts the stock 288 px height limit. The status row,
  // text width, font and wrapping stay identical to Compact A.
  const bottom = mode === 'extended' ? 452 : footer ? 288 - LINE_PX : 288
  const bodyY = STATUS_H + offset
  const textObject = [
    box(STATUS, 0, STATUS_H, 2, false, text?.status),
    box(BODY, bodyY, bottom - bodyY, 4, true, text?.body, BODY_MARGIN),
  ]
  if (footer) textObject.push(box(HINT, bottom, LINE_PX, 1, false, text?.hint))
  const menuObject = nativeMenu ? new MenuContainerProperty({
    menuItems: MENU.items.map((item, index) => new MenuItemProperty({ itemID: index + 1, itemName: item.name })),
  }) : undefined
  return { containerTotalNum: textObject.length, textObject, menuObject }
}

const createPage = (mode: Profile) => bridge.createStartUpPageContainer(new CreateStartUpPageContainer(mainPage(mode)))
// FaceClaw's layout API accepts the SDK's container shape. Only the tall
// preset uses it. A refused extension must leave an ordinary usable HUD.
async function extendedPage(method: 'createLayout' | 'replaceLayout', page = mainPage('extended')) {
  const apply = host?.[method]
  if (!canExtend || !apply) return false
  return acknowledged(() => apply.call(host, page))
}

if (profile === 'extended' && !await extendedPage('createLayout')) profile = 'compact'
let startupResult = profile === 'extended' ? 0 : await createPage(profile)
// Retry only invalid or oversize layouts. Never start a turn without a HUD.
if (profile === 'compact' && (startupResult === 1 || startupResult === 2)) {
  profile = 'standard'
  startupResult = await createPage(profile)
}
const startupReady = startupResult === 0

// --- state -------------------------------------------------------------------
type Phase = 'idle' | 'starting' | 'listening' | 'waiting' | 'replying' | 'done' | 'error'
type Turn = { user: string; reply: string; done: boolean }
type Chat = { id: string; title: string; current: boolean }
type ListItem = { name: string } & ({ run: () => void } | { display: Profile } | { submenu: () => ListPage })
type ListPage = { title: string; items: ListItem[]; parent?: ListPage }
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
  anchor: 0, // fixed page boundary, even after swiping into older turns
  list: null as ListPage | null, // the list page on screen instead of the conversation
  chats: null as Chat[] | null, // asked for with list-chats, then shown a page at a time
  notice: '', // one-off hint, e.g. why a talk was dropped
}

let closingHud = false
let away = false
let watchesFocus = false
// Synchronizing the browser and selecting an input do not authorize a turn.
// Only a new tap after live history is ready can start one.
type ChatSetup = 'initial' | 'opening' | 'ready' | 'failed'
let chatSetup: ChatSetup = 'initial'
let liveHistoryReceived = false
const NEW_CHAT_TIMEOUT_MS = 20_000
let newChatTimer: ReturnType<typeof setTimeout> | null = null
let capturing = false
let pendingStopIntent: { sendIt: boolean } | null = null
let inputReady = false

function settleChat(confirmed: boolean) {
  if (newChatTimer !== null) clearTimeout(newChatTimer)
  newChatTimer = null
  chatSetup = confirmed ? 'ready' : 'failed'
}

function requestFreshChat() {
  if (chatSetup === 'opening') return
  chatSetup = 'opening'
  newChatTimer = setTimeout(() => {
    settleChat(false)
    render()
  }, NEW_CHAT_TIMEOUT_MS)
  send({ t: 'new-chat' })
}

// The browser outlives the HUD. Ask once per new launch, or reuse a page
// that is already blank. A retry of the socket must not replace an active chat.
function prepareLaunchChat() {
  if (btTest || !startupReady || closingHud || chatSetup !== 'initial' || st.phase !== 'idle') return
  if (st.ws !== 'open' || ws?.readyState !== WebSocket.OPEN || !st.page || !liveHistoryReceived) return
  if (st.chat === null && st.turns.length === 0) settleChat(true)
  else requestFreshChat()
}

// --- short labels (menu titles and status only) ------------------------------
const wide = (ch: string) => /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦　-〿]/.test(ch)
const unitsOf = (ch: string) => (wide(ch) ? 2 : 1)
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

// --- the conversation as lines ---------------------------------------------
// Measuring completed turns again on every partial reply or timer tick
// would make rendering cost grow with the whole chat. Cache by turn so
// changing chats releases the measurements along with the old history.
const measured = new WeakMap<Turn, { user: string; reply: string; lines: string[] }>()
function turnLines(turn: Turn): string[] {
  const { user, reply } = turn
  const saved = measured.get(turn)
  if (saved && saved.user === user && saved.reply === reply) return saved.lines
  const lines = user ? wrap(`› ${user}`) : []
  if (reply) lines.push(...wrap(reply === '[图片]' ? '[Image]' : reply))
  measured.set(turn, { user, reply, lines })
  return lines
}

// Each turn is a blank separator, the user's words after "› ", then the reply.
function transcript() {
  const lines: string[] = []
  let latest = 0
  const all = st.live ? [...st.turns, st.live] : st.turns
  all.forEach((t, i) => {
    if (i > 0) lines.push('')
    latest = lines.length
    if (!t.user && t === st.live && st.phase !== 'replying' && st.phase !== 'done') {
      // Compact has no footer. Use the pending question's existing row.
      lines.push(!PROFILES[profile].footer && capturing ? TALK_HINT : '› …')
    }
    lines.push(...turnLines(t))
  })
  if (st.phase === 'error' && st.detail) lines.push('', ...wrap(`× ${st.detail}`))
  return { lines, latest }
}

// Rendering, page numbers and swipes all use the same actual boundaries.
// A shortened streaming answer can move the last page above the old top.
function readingPage() {
  const { lines, latest } = transcript()
  const pages = pageRanges(lines, PROFILES[profile].lines, st.anchor)
  let index = pages.length - 1
  while (index > 0 && pages[index].start > st.top) index--
  return { lines, latest, pages, index }
}

function startReading(line: number) {
  st.anchor = st.top = line
}

function showLatestTurn() {
  startReading(transcript().latest)
}

// A finished reply often gets a second delivery as history when ChatGPT
// assigns the conversation URL. Explicit navigation still starts at the question.
function sameCompletedTurn(chat: string | null, turns: Turn[], why: string) {
  if (st.phase !== 'done' || st.cached || ['new-chat', 'open-chat', 'resync'].includes(why)) return false
  const prior = st.turns.at(-1)
  const next = turns.at(-1)
  if (!prior || !next) return false
  const question = (t: Turn) => t.user.trim().replace(/\s+/g, ' ')
  if (question(prior) !== question(next)) return false
  // A repeated question in a newly appended turn is a new reading target.
  if (turns.length > st.turns.length) return false
  if (!prior.user && (!prior.reply || prior.reply !== next.reply)) return false
  if (st.chat === chat) return true
  return st.chat === null && typeof chat === 'string' && st.turns.length === 1 &&
    !!prior.reply && !!next.reply && (next.reply.startsWith(prior.reply) || prior.reply.startsWith(next.reply))
}

function restoreReadingPosition(before: ReturnType<typeof transcript>) {
  const { lines, latest } = transcript()
  // Move the page boundary and the visible row together when earlier lines
  // rewrap or drop out of the companion's 30-turn history window.
  const shift = latest - before.latest
  const oldTop = st.top
  st.top = Math.max(0, oldTop + shift)
  st.anchor += shift
  if (st.anchor < 0 || st.anchor >= lines.length) st.anchor = latest

  // Final formatting can insert a heading above the reader. Use a unique
  // visible line as a bookmark. Ambiguous or removed lines keep their offset
  // and readingPage() clamps a shortened answer to its last valid page.
  const row = before.lines[oldTop]
  if (oldTop <= before.latest || !row || lines[st.top] === row) return
  function uniqueIndex(rows: string[], from: number) {
    const first = rows.indexOf(row, from)
    return rows.lastIndexOf(row) === first ? first : -1
  }
  const moved = uniqueIndex(lines, latest)
  if (moved >= 0 && uniqueIndex(before.lines, before.latest) === oldTop) startReading(moved)
}

// --- rendering ---------------------------------------------------------------
const secs = (ms: number) => (ms / 1000).toFixed(1)
const recordingLine = (source: 'G2' | 'BT', startedAt: number) =>
  `● Recording over ${source} · ${secs(performance.now() - startedAt)}s`

function statusLine(at: number, total: number): string {
  const layout = PROFILES[profile]
  const pos = total > 1 ? `  ${at < total ? '↓' : ''}${at}/${total}` : ''
  if (st.list) return st.list.title
  if (btTest) {
    if (btTest === 'standby') return '○ Ready'
    if (btTest === 'active') return recordingLine('BT', btStartedAt)
    if (btTest === 'pending') return '◎ Confirm on phone'
    if (btTest === 'lost') return '× BT mic lost · Cancelled'
    if (btTest === 'blocked') return '× BT mic unavailable'
    return '○ Recording stopped'
  }
  if (st.ws === 'stalled') return 'Open FaceClaw on phone · Tap to retry'
  if (st.ws === 'reconnecting' || (resyncing && st.page && !busy())) return '○ Reconnecting…'
  if (st.ws !== 'open') return `○ G2 Relay offline · ${st.ws}`
  if (!st.page) return '○ ChatGPT page not ready'
  if (!layout.footer && st.phase !== 'starting' && st.phase !== 'listening') {
    const notice = noticeLine()
    if (notice) return notice
  }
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
      if (!layout.footer && !turn && chatSetup === 'ready') return `● New chat · Tap: talk · ${menuHint}`
      return `● ${turn ? `${title}Turn ${turn}` : 'New chat'}${tag}${pos}`
    }
    case 'starting':
      return '◎ Preparing dictation…'
    case 'listening': {
      if (!inputReady) return '◎ Preparing dictation…'
      return recordingLine(useBt ? 'BT' : 'G2', st.talkStartedAt)
    }
    case 'waiting':
      return `… ${st.detail || 'Processing'} ${secs(now - st.stoppedAt)}s`
    case 'replying':
      return `▶ Replying ${secs(now - st.stoppedAt)}s · ${st.live?.reply.length ?? 0} ch${pos}`
    case 'error':
      return `× Error · Tap to retry${pos}`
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

function noticeLine(): string {
  if (st.notice) return st.notice
  if (chatSetup === 'failed') return 'New chat not confirmed · Menu > New chat'
  if (chatSetup === 'opening') return 'Opening new chat…'
  if (st.page && !liveHistoryReceived && st.phase === 'idle') return 'Loading chat…'
  return ''
}

function hintLine(): string {
  if (st.list) return 'Swipe: select · Tap: open · 2 taps: back'
  if (btTest) return btTest === 'active' ? 'Tap: stop · 2 taps: cancel'
    : btTest === 'pending' ? '2 taps: cancel' : menuHint
  const notice = noticeLine()
  if (notice) return notice
  switch (st.phase) {
    case 'starting':
    case 'listening':
      return TALK_HINT
    case 'waiting':
    case 'replying':
      return `Swipe: scroll · ${menuHint}`
    default:
      return `Tap: talk · Swipe: scroll · ${menuHint}`
  }
}

// Focus changes can leave an SDK call without a completion. A late result
// must not block later writes or authorize a late send.
async function acknowledged(operation: () => Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([operation(), new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), BRIDGE_MS)
    })])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

// In FaceClaw a fitting text box receives boundary events without any motion.
// Move just the body, including on the first/last page. Keep its bottom fixed
// and use less travel toward the header than toward the spare space below.
const SWIPE_FRAMES = [
  { until: 45, scale: 0.6 },
  { until: 95, scale: 1 },
  { until: 160, scale: 0.5 },
]
let bounce: { started: number; peak: number } | null = null

function replaceChat(mode: Profile, text?: HudText, offset = 0) {
  const page = mainPage(mode, text, offset)
  // Calling replaceLayout on a short page would permanently enlarge the
  // window for this launch. Keep Standard and Compact A on the stock API.
  return mode === 'extended' ? extendedPage('replaceLayout', page)
    : acknowledged(() => bridge.rebuildPageContainer(new RebuildPageContainer(page)))
}

const shown = { status: '', body: '', hint: '' }
let renderEpoch = 0
function redraw() {
  // A callback still waiting on the old window no longer owns the renderer.
  renderEpoch++
  rendering = false
  shown.status = shown.body = shown.hint = '\0'
  render()
}
let pageRevision = 0
let rendering = false
let dirty = false
function render() {
  dirty = true
  if (rendering || away) return
  rendering = true
  const epoch = renderEpoch
  void (async () => {
    let retries = 0
    while (dirty && !away && epoch === renderEpoch) {
      dirty = false
      if (st.list) break
      const revision = pageRevision
      const layout = PROFILES[profile]
      const { lines, pages, index } = readingPage()
      const { start, end } = pages[index]
      st.top = start
      const next = {
        status: statusLine(index + 1, pages.length),
        body: btTest && !layout.footer ? hintLine() : lines.slice(start, end).join('\n'),
        hint: layout.footer ? hintLine() : '',
      }
      if (bounce) {
        // Send a complete page in one call. Never blank the screen between
        // frames. Re-read current text each time so a live reply stays live.
        const { started, peak } = bounce
        const elapsed = performance.now() - started
        const frame = SWIPE_FRAMES.find(f => elapsed < f.until)
        const offset = frame ? Math.round(peak * frame.scale) : 0
        const ok = await replaceChat(profile, next, offset)
        if (epoch !== renderEpoch || revision !== pageRevision || away || closingHud) break
        if (ok) {
          Object.assign(shown, next)
          if (!frame) bounce = null
          else {
            // Skip missed frames when the WebView wakes up late.
            const wait = started + frame.until - performance.now()
            if (wait > 0) await new Promise(r => setTimeout(r, wait))
            if (epoch !== renderEpoch || revision !== pageRevision || away || closingHud) break
            dirty = true
          }
          continue
        }
        // A refused frame must not strand the page at an offset. Restore
        // ordinary geometry and fall back to individual text updates.
        bounce = null
        await replaceChat(profile)
        if (epoch !== renderEpoch || revision !== pageRevision || away || closingHud) break
        shown.status = shown.body = shown.hint = '\0'
      }
      for (const [key, ids] of [['body', BODY], ['status', STATUS], ['hint', HINT]] as const) {
        if (revision !== pageRevision) break // a menu replaced this page during a BLE update
        if (key === 'hint' && !layout.footer) continue
        if (next[key] === shown[key]) continue
        const ok = await acknowledged(() =>
          bridge.textContainerUpgrade(new TextContainerUpgrade({ ...ids, content: next[key] || ' ' })))
        if (epoch !== renderEpoch || away || revision !== pageRevision) break
        if (ok) shown[key] = next[key]
        else if (retries++ < 2) dirty = true
      }
      await new Promise(r => setTimeout(r, 120)) // the BLE link is the bottleneck; don't queue updates
    }
  })().finally(() => {
    if (epoch !== renderEpoch) return
    rendering = false
    if (dirty && !away) render()
  })
}

// --- menu and chat list ------------------------------------------------------
function displayPage(): ListPage {
  const modes: Profile[] = ['standard', 'compact']
  if (canExtend) modes.push('extended')
  const items: ListItem[] = modes.map(display => ({
    name: `${profile === display ? '● ' : ''}${PROFILES[display].name} (${PROFILES[display].lines} lines)`,
    display,
  }))
  items.push({ name: 'Back', submenu: () => MENU })
  return { title: 'Display', items, parent: MENU }
}

async function openList(page: ListPage) {
  bounce = null
  pageRevision++
  st.list = page
  await bridge.rebuildPageContainer(
    new RebuildPageContainer({
      containerTotalNum: 3,
      textObject: [box(STATUS, 0, STATUS_H, 2, false, page.title), box(HINT, 288 - STATUS_H, STATUS_H, 1, false, hintLine())],
      listObject: [
        new ListContainerProperty({
          xPosition: 0,
          yPosition: STATUS_H,
          width: HUD_WIDTH,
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

async function rememberProfile(mode: Profile) {
  let local = false
  try {
    localStorage.setItem(DISPLAY_KEY, mode)
    local = true
  } catch {
    // The SDK store works independently of origin storage.
  }
  try {
    const saved = await bridge.setLocalStorage(DISPLAY_KEY, mode)
    if (local || saved || await bridge.getLocalStorage(DISPLAY_KEY) === mode) return
  } catch {
    // The layout is already active. A failed save only affects relaunch.
  }
  if (!local && mode === profile) flash('Display changed for this session only')
}

async function closeList(pick?: number) {
  const selected = pick === undefined ? undefined : st.list?.items[pick]
  if (selected && 'submenu' in selected) return openList(selected.submenu())
  if (pick === undefined && st.list?.parent) return openList(st.list.parent)
  // Exit directly from the list instead of spending a BLE rebuild on a page
  // we are about to close. Keep the list available if the SDK rejects exit.
  if (selected === EXIT_MENU_ITEM) {
    selected.run()
    return
  }
  const requested = selected && 'display' in selected ? selected.display : profile
  const revision = ++pageRevision
  // Keep the list active while rebuilding so a streaming reply cannot send
  // body updates to a menu. Commit the preference only after the SDK accepts it.
  let next = requested
  while (!await replaceChat(next)) {
    if (revision !== pageRevision || next === 'standard') return
    next = next === 'extended' ? 'compact' : 'standard'
  }
  if (revision !== pageRevision) return
  if (next !== profile) {
    const { lines, latest, pages, index } = readingPage()
    const top = pages[index].start
    const wasAtEnd = top > st.anchor && index === pages.length - 1
    profile = next
    // Keep a scrolled reader at the end. Otherwise start the new layout
    // at exactly the same line, including a question pinned at the top.
    if (wasAtEnd) {
      // Don't carry a mid-page layout switch into a new last-page grid.
      if (st.anchor !== latest) st.anchor = 0
      st.top = pageRanges(lines, PROFILES[profile].lines, st.anchor).at(-1)!.start
    } else startReading(top)
  }
  if (selected && 'display' in selected && next === requested) void rememberProfile(profile)
  st.list = null
  shown.status = shown.body = shown.hint = ''
  if (selected && 'run' in selected) selected.run()
  if (next !== requested) flash(`${PROFILES[requested].name} unavailable · Using ${PROFILES[next].name}`)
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
  if (busy()) return flash('Finish current turn before switching')
  // Selecting a chat is an explicit override of the initial blank page.
  settleChat(true)
  if (c.current) return showLatestTurn()
  liveHistoryReceived = false
  // Show nothing of the old conversation meanwhile; its history follows.
  st.turns = []
  st.live = null
  st.title = c.title
  st.chat = c.id
  st.cached = false
  startReading(0)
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
// Keep the ordinary connection on the page. If the page can still send but
// sees no inbound events, try the same loopback broker on a separate Web
// Worker event loop. Signing, pairing, audio ownership and UI stay here.
type Link = {
  readyState: number
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  send(data: string | BufferSource): void
  close(): void
}

// Self-contained because it is compiled into the EHPK as a blob worker.
function runRelaySocket() {
  let socket: WebSocket | null = null
  globalThis.onmessage = ({ data }) => {
    if (!socket) {
      socket = new WebSocket(data)
      socket.onopen = () => globalThis.postMessage({ open: true })
      socket.onmessage = e => {
        if (typeof e.data === 'string') globalThis.postMessage({ message: e.data })
      }
      socket.onclose = e => globalThis.postMessage({ closed: e.code })
    } else if (socket.readyState === WebSocket.OPEN) socket.send(data)
  }
}

function recoveryLink(url: string): Link {
  if (!watchesFocus || typeof Worker === 'undefined' || !BROKER.startsWith('ws://127.0.0.1:8777/')) {
    return new WebSocket(url)
  }
  let source: string | undefined
  try {
    source = URL.createObjectURL(new Blob(['(', runRelaySocket.toString(), ')()'], { type: 'text/javascript' }))
    const worker = new Worker(source)
    function finish(code: number) {
      if (link.readyState === WebSocket.CLOSED) return
      link.readyState = WebSocket.CLOSED
      worker.terminate()
      link.onclose?.(new CloseEvent('close', { code }))
    }
    const link: Link = {
      readyState: WebSocket.CONNECTING,
      onopen: null, onclose: null, onmessage: null,
      send: data => worker.postMessage(data),
      close: () => finish(1000),
    }
    worker.onerror = event => { event.preventDefault(); finish(1006) }
    worker.onmessage = ({ data }) => {
      if (link.readyState === WebSocket.CLOSED) return
      if (data.open) {
        link.readyState = WebSocket.OPEN
        link.onopen?.(new Event('open'))
      } else if (data.closed !== undefined) finish(data.closed)
      else link.onmessage?.(new MessageEvent('message', { data: data.message }))
    }
    worker.postMessage(url)
    return link
  } catch {
    return new WebSocket(url)
  } finally {
    if (source) URL.revokeObjectURL(source)
  }
}

let ws: Link | null = null
let replacement: Link | null = null
let recoveringReply = false
let resyncing = false
let syncDeadline: ReturnType<typeof setTimeout> | null = null

function endResync() {
  if (syncDeadline !== null) clearTimeout(syncDeadline)
  syncDeadline = null
  resyncing = false
  recoveringReply = false
}

function expectResync() {
  endResync()
  resyncing = true
  liveHistoryReceived = false
  recoveringReply = st.phase === 'waiting' || st.phase === 'replying'
  // During generation the browser deliberately defers the history. An
  // idle page must actually send its snapshot before enabling another tap.
  if (!recoveringReply) {
    syncDeadline = setTimeout(() => {
      endResync()
      if (!liveHistoryReceived && st.ws === 'open' && st.page) {
        st.ws = 'stalled'
        render()
      }
    }, 8000)
  }
}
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
// The pairing offer belongs to one socket. The selected input belongs to
// one recording. A G2 fallback must not permanently turn off a paired offer.
let btOffered = false
let perTurn = false
let useBt = false
let btTurn = 0
const IDENTITY_KEY = 'chatrelay.bt-key-v1'

// Only the local companion can ask for this proof, once before the first peer.
// A private key stays in the plugin's storage, outside the connection URL.
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
async function provePlugin(socket: Link, nonce: string) {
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
  if ((socket === replacement || (socket === ws && !chatSocket)) && !closingHud && !btTest &&
      socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(response))
}

function liveAudio(msg: any) {
  if (!useBt || msg.turn !== btTurn || !st.live) return
  if (msg.t === 'bt-abort') {
    if (st.phase !== 'waiting' && !capturing) return
    clearCapture()
    pendingStopIntent = null
    st.live = null
    st.phase = 'idle'
    return flash('BT mic lost · Cancelled', 5000)
  }
  if (!capturing || !Array.isArray(msg.levels)) return
  // The existing companion still includes window levels. Only the first
  // verified packet and the frame count matter for tap-to-talk.
  if (!inputReady) {
    inputReady = true
    st.talkStartedAt = performance.now()
    render()
  }
  st.frames++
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
    const ready = startupReady && !params.get('calib') && !st.list && st.phase === 'idle'
    btTest = event
    st.turns = []
    st.live = null
    startReading(0)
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

let probeId = 0
let probeTimer: ReturnType<typeof setTimeout> | null = null
let focusSentAt = 0
let idleScheduled = false
let idleSentAt: number | null = null
let originalAnswered = false

// Phone console only. Use fixed event names and elapsed times, never payloads,
// URLs, account identifiers, pairing material or conversation text.
function traceFocus(event: string, since?: number) {
  if (!watchesFocus || closingHud) return
  const elapsed = since === undefined ? '' : ` ms=${Math.round(performance.now() - since)}`
  console.log(`[G2Focus] ${event}${elapsed} visibility=${globalThis.document?.visibilityState ?? 'unknown'} away=${away}`)
}

// FaceClaw drives timers from native code. Compare a browser-queued local
// message with the socket round trip, even when the host timer still works.
function checkQueue(label: 'focus' | 'idle', since: number) {
  if (!watchesFocus || typeof MessageChannel === 'undefined') return
  try {
    const { port1, port2 } = new MessageChannel()
    const close = () => { port1.close(); port2.close() }
    const cleanup = setTimeout(close, 90_000)
    port1.onmessage = () => {
      clearTimeout(cleanup)
      close()
      traceFocus(`${label} queue`, since)
    }
    port2.postMessage(0)
  } catch { /* An optional timing check must never block input. */ }
}

// Take one control sample with no switcher activity required. No retries,
// microphone access, focus flags, history requests or connection changes.
function scheduleIdleSample() {
  if (!watchesFocus || idleScheduled) return
  idleScheduled = true
  traceFocus('ready')
  setTimeout(() => {
    if (closingHud || btTest || busy() || replacement || resyncing || probeTimer !== null ||
        st.ws !== 'open' || ws?.readyState !== WebSocket.OPEN || !chatSocket) return
    idleSentAt = performance.now()
    traceFocus('idle ping')
    send({ t: 'ping', ts: 'idle-check' })
    checkQueue('idle', idleSentAt)
  }, 70_000)
}

function clearProbe() {
  if (probeTimer !== null) clearTimeout(probeTimer)
  probeTimer = null
}

// A tap gets its own budget from the instant it starts, even if the earlier
// two-second focus check was about to expire. Never cancel a different turn.
function armProbe(socket: Link, turn?: Turn) {
  clearProbe()
  const timer = setTimeout(() => {
    if (timer !== probeTimer) return
    probeTimer = null
    if (ws !== socket || away || closingHud || socket.readyState !== WebSocket.OPEN) return
    if (capturing || pendingStopIntent) {
      if (!turn || turn !== st.live) return
      traceFocus('turn unanswered', captureStartedAt)
      void stopTalk(false)
    }
    traceFocus('focus timeout', focusSentAt)
    connect(true)
  }, turn ? 3000 : 2000)
  probeTimer = timer
}

function restoreOriginal() {
  if (closingHud || replacement || st.ws !== 'stalled' || ws?.readyState !== WebSocket.OPEN) return
  traceFocus('original resync')
  st.ws = 'open'
  expectResync()
  send({ t: 'get-history' })
  render()
}

// The switcher can blur a visible window without sending FOREGROUND_EXIT.
// Keep the session and submitted replies alive. Never replay a tap on return.
function loseFocus() {
  if (closingHud || away) return
  away = true
  // Restore the resting layout on return without replaying the gesture.
  if (bounce) bounce.started = -Infinity
  traceFocus('blur')
  clearProbe()
  if (btTest) finishBtTest('ended', true)
  else if (capturing || pendingStopIntent) void stopTalk(false)
}

function regainFocus() {
  if (closingHud || !away) return
  away = false
  traceFocus('focus')
  redraw()
  if (replacement) return
  if (st.ws === 'stalled') return connect(true)
  const socket = ws
  if (btTest || !chatSocket || socket?.readyState !== WebSocket.OPEN) return
  // A healthy return never waits for this probe before accepting a tap.
  const ts = ++probeId
  focusSentAt = performance.now()
  armProbe(socket)
  send({ t: 'ping', ts, focus: true })
  checkQueue('focus', focusSentAt)
}

function retryLater() {
  endResync()
  liveHistoryReceived = false
  st.ws = `retry in ${backoff / 1000}s`
  st.page = false
  if (chatSetup === 'opening') settleChat(false)
  if (busy()) pageLost()
  render()
  setTimeout(() => connect(), backoff)
  backoff = Math.min(backoff * 2, 10_000)
}

function connect(handover = false) {
  if (closingHud || replacement) return
  clearProbe()
  const url = `${BROKER}&bt=1&route=turn&launch=${launchId}&resume=${hasConnected ? 1 : 0}`
  const socket: Link = handover ? recoveryLink(url) : new WebSocket(url)
  let challenged = false
  let offered = false
  let dynamic = false
  // Never let a socket waiting for onopen, proof or peer monopolize the HUD.
  // During recovery the original stays joined until the new peer is admitted.
  // Closing the last socket would start the companion's fresh-chat timer.
  if (handover) {
    traceFocus('backup start')
    originalAnswered = false
    replacement = socket
    st.ws = 'reconnecting'
    render()
  } else {
    liveHistoryReceived = false
    chatSocket = btOffered = perTurn = useBt = false
    ws = socket
  }
  function failed() {
    if (closingHud) return
    if (replacement === socket) {
      traceFocus('backup failed')
      replacement = null
      if (ws?.readyState === WebSocket.OPEN) {
        st.ws = 'stalled'
        if (originalAnswered) return restoreOriginal()
        render()
        return
      }
    } else if (ws === socket) {
      ws = null
      clearProbe()
      if (btTest) return finishBtTest('lost')
      if (replacement) return
    } else return
    retryLater()
  }
  const deadline = setTimeout(() => {
    failed()
    socket.close()
  }, handover ? 3500 : 9000)
  socket.onopen = () => {
    if (replacement === socket) traceFocus('backup open')
    if (ws !== socket) return
    hasConnected = true
    st.ws = 'open'
    render()
  }
  socket.onclose = () => {
    clearTimeout(deadline)
    failed()
  }
  socket.onmessage = ev => {
    const pending = replacement === socket
    if ((!pending && ws !== socket) || socket.readyState !== WebSocket.OPEN || closingHud || typeof ev.data !== 'string') return
    const msg = JSON.parse(ev.data)
    if (msg.t === 'bt-check') {
      if (!pending && msg.launch === launchId) {
        clearTimeout(deadline)
        testUpdate(msg.event)
      }
      return
    }
    if (btTest) return
    if (msg.t === 'bt-challenge') {
      if ((pending || !chatSocket) && !challenged && msg.launch === launchId) {
        if (pending) traceFocus('backup challenge')
        challenged = true
        void provePlugin(socket, msg.nonce)
      }
      return
    }
    if (msg.t === 'bt-input') {
      if (challenged && (pending || !chatSocket) && msg.launch === launchId) {
        offered = true
        dynamic = msg.perTurn === true
      }
      return
    }
    if (pending) {
      // Only the broker admits the replacement. A challenge, TCP open or
      // delayed frame is not enough. Retire the old link after changing owner.
      if (msg.t !== 'peer') return
      traceFocus('backup admitted')
      const previous = ws
      ws = socket
      replacement = null
      chatSocket = false
      st.ws = 'open'
      st.page = false
      expectResync()
      previous?.close()
    }
    if (msg.t === 'pong') {
      if (msg.ts === 'idle-check' && idleSentAt !== null) {
        traceFocus('idle pong', idleSentAt)
        idleSentAt = null
      } else if (msg.ts === probeId) {
        traceFocus('focus pong', focusSentAt)
        clearProbe()
        if (replacement) originalAnswered = true
        else restoreOriginal()
      }
      return
    }
    if (msg.t === 'peer') {
      clearTimeout(deadline)
      scheduleIdleSample()
      backoff = 1000
      if (!chatSocket) {
        btOffered = offered
        perTurn = dynamic
      }
    }
    if (msg.t === 'reply' || msg.t === 'status' ||
        ((msg.t === 'bt-audio' || msg.t === 'bt-abort') && msg.turn === btTurn && useBt)) clearProbe()
    if (msg.t === 'bt-fallback') {
      // The signed companion can decline BEFORE it starts dictation. Once
      // either input is active, a route loss always cancels that turn.
      if (perTurn && useBt && msg.turn === btTurn && capturing && !inputReady && st.phase === 'starting' && st.live) {
        clearProbe()
        useBt = false
        void startGlasses(st.live)
      }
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
// Older companions include hold-to-talk guidance in some error messages.
const errorText = (e: string) => ERRORS.find(([re]) => re.test(e))?.[1] ??
  e.replace('Hold to retry.', 'Tap to retry.').replace('hold to retry.', 'tap to retry.')

const busy = () => st.phase === 'starting' || st.phase === 'listening' || st.phase === 'waiting' || st.phase === 'replying'

function onMessage(msg: any) {
  switch (msg.t) {
    case 'peer':
      if (msg.page && !st.page) send({ t: 'get-history' })
      if (!msg.page) {
        endResync()
        liveHistoryReceived = false
        if (chatSetup === 'opening') settleChat(false)
      }
      // A reload or crash mid-turn: no reply is coming.
      if (!msg.page && st.page && busy()) pageLost()
      st.page = !!msg.page
      break
    case 'history': {
      // Android defers asked history until a submitted turn finishes. If its
      // final event was missed during a handover, adopt the matching snapshot.
      let recovered: ReturnType<typeof transcript> | null = null
      if (busy()) {
        if (!recoveringReply || msg.why !== 'asked' || !st.live ||
            (st.phase !== 'waiting' && st.phase !== 'replying')) break
        const last = msg.turns?.at(-1)
        if (!last?.reply || (st.chat && msg.chat !== st.chat) ||
            (st.live.user ? last.user !== st.live.user : msg.turns.length <= st.turns.length)) break
        recovered = transcript()
        st.phase = 'done'
        st.live = null
      }
      if (resyncing) traceFocus('history restored')
      endResync()
      if (refreshTimer) clearTimeout(refreshTimer)
      refreshTimer = null
      st.notice = ''
      const turns = (msg.turns as Turn[]).map(t => ({ user: t.user ?? '', reply: t.reply ?? '', done: true }))
      const reading = recovered ?? (sameCompletedTurn(msg.chat, turns, msg.why) ? transcript() : null)
      st.turns = turns
      st.live = null
      st.title = msg.title ?? ''
      st.chat = msg.chat ?? null
      st.cached = false
      liveHistoryReceived = msg.chat === null || typeof msg.chat === 'string'
      if (chatSetup === 'opening' && msg.why === 'new-chat') {
        settleChat(msg.chat === null && st.turns.length === 0)
      }
      if (st.phase === 'error') st.phase = 'idle'
      if (reading) restoreReadingPosition(reading)
      else showLatestTurn()
      void saveCache()
      if (msg.why === 'resync') flash('Chat resynced to phone. Please repeat.', 5000)
      else if (msg.why === 'refresh') flash('Refreshed', 2000)
      break
    }
    case 'chats':
      st.chats = msg.chats as Chat[]
      st.notice = ''
      if (!st.chats.length) flash('No chats in sidebar')
      else if (!st.list && !busy()) void openList(chatsPage(0))
      break
    case 'status':
      if (msg.s === 'error') {
        if (chatSetup === 'opening') settleChat(false)
        interruptCapture()
        if (recoveringReply) {
          endResync()
          liveHistoryReceived = true
        }
        st.notice = ''
        st.phase = 'error'
        st.detail = errorText(String(msg.error ?? 'Unknown error'))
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
    case 'reply': {
      if (st.phase === 'listening' || st.phase === 'starting' || !st.live) break
      if (!st.firstReplyAt && msg.text) {
        st.firstReplyAt = performance.now()
        send({ t: 'metric', firstTextAfterStopMs: Math.round(st.firstReplyAt - st.stoppedAt) })
      }
      const reading = msg.done && st.top > 0 && st.live.reply !== msg.text ? transcript() : null
      st.live.reply = msg.text
      st.phase = msg.done ? 'done' : 'replying'
      if (msg.done) {
        if (recoveringReply) {
          // The new link delivered completion itself. The reply has the live
          // chat ID even if the deferred history has not arrived yet.
          endResync()
          liveHistoryReceived = true
        }
        if ('chat' in msg) st.chat = msg.chat
        send({ t: 'metric', doneAfterStopMs: Math.round(performance.now() - st.stoppedAt), replyChars: msg.text.length, lines: wrap(msg.text).length })
        st.live.done = true
        st.doneAt = performance.now()
        st.turns.push(st.live)
        st.live = null
        if (reading) restoreReadingPosition(reading)
        void saveCache()
      }
      break
    }
  }
  prepareLaunchChat()
  render()
}

function pageLost() {
  interruptCapture()
  st.live = null
  st.phase = 'error'
  st.detail = 'ChatGPT page disconnected. Message or reply may not have been delivered.'
}

function newChat() {
  if (chatSetup === 'opening') return
  liveHistoryReceived = false
  st.turns = []
  st.live = null
  startReading(0)
  st.title = ''
  st.chat = null
  st.cached = false
  st.firstReplyAt = 0
  st.phase = 'idle'
  requestFreshChat()
  void saveCache()
}

// --- tap-to-talk ----------------------------------------------------------
let talkTimer: ReturnType<typeof setInterval> | null = null
let captureLimit: ReturnType<typeof setTimeout> | null = null
let captureStartedAt = 0

function clearCapture() {
  capturing = false
  if (talkTimer !== null) clearInterval(talkTimer)
  if (captureLimit !== null) clearTimeout(captureLimit)
  talkTimer = captureLimit = null
}

function interruptCapture() {
  const wasCapturing = capturing
  clearCapture()
  pendingStopIntent = null
  if (wasCapturing && !useBt) void acknowledged(() => bridge.audioControl(false))
}

async function startTalk() {
  if (!startupReady || btTest || closingHud || away || st.list || busy() || capturing) return
  if (st.ws !== 'open' || ws?.readyState !== WebSocket.OPEN || !st.page) return render()
  if (chatSetup !== 'ready' || !liveHistoryReceived || st.chat === undefined) return render()

  endResync()
  capturing = true
  useBt = btOffered
  inputReady = false
  st.phase = 'starting'
  st.live = { user: '', reply: '', done: false }
  st.frames = 0
  st.firstReplyAt = 0
  st.doneAt = 0
  st.detail = st.notice = ''
  captureStartedAt = st.talkStartedAt = performance.now()
  showLatestTurn()
  render()
  const turn = st.live

  if (probeTimer !== null) {
    traceFocus('tap during probe', focusSentAt)
    armProbe(ws, turn)
  }

  // Bound the whole recording, including microphone startup.
  captureLimit = setTimeout(() => {
    if (capturing && st.live === turn) void stopTalk(false)
  }, MAX_TALK_MS)
  talkTimer = setInterval(() => {
    if (!capturing || st.live !== turn) return
    if ((!inputReady || st.phase === 'starting') && performance.now() - captureStartedAt >= PREPARE_MS) {
      void stopTalk(false)
      return flash(useBt ? 'BT mic unavailable · Cancelled' : 'Dictation timed out · Tap to retry', 4000)
    }
    if (useBt) send({ t: 'bt-alive', turn: btTurn })
    render()
  }, 500)
  if (useBt) send({ t: 'bt-start', turn: ++btTurn, chat: st.chat })
  else await startGlasses(turn)
}

async function startGlasses(turn: Turn) {
  st.talkStartedAt = performance.now()
  send({ t: 'start', chat: st.chat })
  const ok = await bridge.audioControl(true, AudioInputSource.Glasses).catch(() => false)
  // An older async mic request cannot stop a newer turn or rearm a cancelled one.
  if (st.live !== turn && capturing && !useBt) return
  if (!capturing || st.live !== turn) {
    if (ok) void acknowledged(() => bridge.audioControl(false))
    return
  }
  if (!ok) {
    clearCapture()
    st.phase = 'error'
    st.detail = 'Glasses microphone did not start.'
    st.live = null
    send({ t: 'cancel' })
    return render()
  }
  inputReady = true
  render()
}

async function stopTalk(submit: boolean) {
  // A focus loss or double tap can still revoke a send during SDK shutdown.
  // Cancel immediately even if the host never acknowledges the mic close.
  if (!capturing && (submit || !pendingStopIntent)) return
  const live = st.live
  const end = performance.now()
  // A send tap can reach us before a throttled timeout. Check both paths.
  const expired = end - captureStartedAt >= MAX_TALK_MS
  const tooShort = !inputReady || st.phase !== 'listening' || end - st.talkStartedAt < MIN_TALK_MS
  const intent = { sendIt: submit && !expired && !tooShort }
  const needsClose = capturing && !useBt
  pendingStopIntent = intent
  clearCapture()
  if (needsClose) {
    const closed = acknowledged(() => bridge.audioControl(false))
    if (intent.sendIt && !await closed) intent.sendIt = false
  }
  if (pendingStopIntent !== intent) return
  pendingStopIntent = null
  if (st.live !== live || (st.phase !== 'starting' && st.phase !== 'listening')) return
  st.stoppedAt = performance.now()
  if (intent.sendIt) {
    send(useBt ? { t: 'bt-stop', turn: btTurn }
      : { t: 'stop', frames: st.frames, talkMs: Math.round(end - st.talkStartedAt) })
    st.phase = 'waiting'
    st.detail = 'Finishing dictation'
    const tick = setInterval(() => (st.phase === 'waiting' || st.phase === 'replying' ? render() : clearInterval(tick)), 500)
  } else {
    send(useBt ? { t: 'bt-cancel', turn: btTurn } : { t: 'cancel' })
    st.live = null
    st.phase = 'idle'
    if (expired) flash('Recording timed out · Cancelled', 4000)
    else if (submit && tooShort) flash('Too short · Cancelled', 2500)
    else if (submit) flash('Mic did not close · Cancelled', 3000)
  }
  render()
}

function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

function scroll(dir: 1 | -1) {
  const { lines, pages, index } = readingPage()
  const next = pages[index + dir]
  if (next) st.top = next.start
  if (nativeMenu && lines.length && !btTest) {
    bounce = { started: performance.now(), peak: dir === 1 ? -6 : 10 }
    // A second swipe immediately supersedes the old animation or BLE wait.
    redraw()
  } else if (next) render()
}

// The private beta can use immediate exit. Do not send a new turn or cancel
// an already submitted reply; the companion browser keeps running.
async function closeHudImmediately() {
  if (closingHud) return
  closingHud = true
  try {
    const closed = await bridge.shutDownPageContainer(0)
    if (closed) return
  } catch {
    // If the SDK refuses to close, leave the plugin usable.
  }
  closingHud = false
  if (st.list) await closeList()
  flash('Could not close HUD · Try again', 3000)
}

// FaceClaw also emits hidden/visible on screen changes. Only focused means
// the app owns input again. Stock hosts keep using the regular SDK events.
try {
  if (host?.addWindowLifecycleListener) {
    host.addWindowLifecycleListener(({ type }) => {
      if (type === 'blurred' || type === 'hidden') loseFocus()
      else if (type === 'focused') regainFocus()
    })
    watchesFocus = true
    for (const event of ['visibilitychange', 'freeze', 'resume']) {
      globalThis.document?.addEventListener?.(event, () => {
        traceFocus(event)
        if (!away && (event === 'resume' || (event === 'visibilitychange' && document.visibilityState === 'visible'))) {
          restoreOriginal()
        }
      })
    }
  }
} catch {
  // The SDK foreground events still work without optional extensions.
}

function leaveConversation() {
  if (host?.returnToAppSwitcher) {
    try {
      host.returnToAppSwitcher()
      return
    } catch {
      // If the host bridge is unavailable, keep Exit and the other actions accessible.
    }
  }
  void openList(btTest ? { title: 'Menu', items: [EXIT_MENU_ITEM, { name: 'Back', run: () => {} }] } : MENU)
}

bridge.onEvenHubEvent(event => {
  if (closingHud) return
  const system = eventTypeOf(event.sysEvent)
  if (system === OsEventTypeList.FOREGROUND_EXIT_EVENT || system === OsEventTypeList.SYSTEM_EXIT_EVENT ||
      system === OsEventTypeList.ABNORMAL_EXIT_EVENT) return loseFocus()
  if (system === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
    if (!watchesFocus) regainFocus()
    return
  }
  if (away) return
  // Tap-then-hold also emits long-press and release events. FaceClaw
  // already shows the menu. Act only on a confirmed selection, never on
  // either raw gesture or on a stale selection during capture.
  const talking = st.phase === 'listening' || st.phase === 'starting'
  if (event.menuItemClickEvent) {
    const id = event.menuItemClickEvent.itemID
    if (!nativeMenu || st.list || talking || capturing || pendingStopIntent ||
        btTest === 'pending' || btTest === 'active' || !id || !Number.isInteger(id)) return
    const item = MENU.items[id - 1]
    if (!item || (btTest && item !== EXIT_MENU_ITEM)) return
    if ('submenu' in item) return void openList(item.submenu())
    if ('run' in item) item.run()
    if (!closingHud) render()
    return
  }
  if (btTest && !st.list) {
    if (event.audioEvent) return
    const type = eventTypeOf(event.sysEvent) ?? eventTypeOf(event.textEvent)
    if (btTest === 'pending' || btTest === 'active') {
      if (type === OsEventTypeList.DOUBLE_CLICK_EVENT ||
          (btTest === 'active' && type === OsEventTypeList.CLICK_EVENT)) finishBtTest('ended', true)
    } else if (type === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      leaveConversation()
    }
    return
  }
  if (event.audioEvent) {
    if (useBt) return
    if (capturing && ws?.readyState === WebSocket.OPEN) {
      st.frames++
      ws.send(new Uint8Array(event.audioEvent.audioPcm))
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
  switch (type) {
    case OsEventTypeList.DOUBLE_CLICK_EVENT:
      return talking ? void stopTalk(false) : leaveConversation()
    case OsEventTypeList.CLICK_EVENT:
      if (st.ws === 'stalled') return connect(true)
      // The host already distinguishes single and double taps. While the SDK
      // closes the mic the phase still says talking, but capture has ended.
      if (talking) {
        if (capturing) void stopTalk(true)
      } else if (st.phase === 'waiting' || st.phase === 'replying') {
        flash('Wait for reply · Stuck? Menu > Refresh', 4000)
      } else void startTalk()
      return
    case OsEventTypeList.SCROLL_BOTTOM_EVENT:
      return scroll(1)
    case OsEventTypeList.SCROLL_TOP_EVENT:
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

