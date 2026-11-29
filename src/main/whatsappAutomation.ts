/**
 * whatsappAutomation — open a WhatsApp chat and send a message through
 * WhatsApp Desktop's keyboard, CHECKING each step instead of assuming it.
 *
 * WHY THIS EXISTS. The old flow pressed Down/Enter after typing into the search
 * box and then typed the message — with no check that a chat had opened. When
 * the open step missed (results still rendering, nothing matched, focus taken
 * by another window) the message went into the search box or nowhere, and the
 * tool still reported "Sent". Owner report from the packaged Windows build:
 * "it is opening whatsapp, searching the name, but can't open the chat or can't
 * send messages." Every way that flow can stop after the search step is now a
 * loud error the user sees, never a silent success.
 *
 * HOW A STEP IS CHECKED, without depending on OCR. tesseract.js has crashed in
 * the packaged app ("Only absolute URLs are supported"), so OCR is a fallback
 * here, never a requirement:
 *
 *   1. UI Automation (Windows). One read-only snapshot: which element has
 *      keyboard focus (the message box, the search box, a list row, or
 *      something outside WhatsApp altogether) and the text names in the open
 *      chat's header. No pixels, no OCR.
 *   2. OCR of the header strip, only when UI Automation could not read a name.
 *   3. Neither available (macOS/Linux, or both failed): the keyboard path runs
 *      exactly as before and the result says it could not be confirmed.
 *
 * Signals are used ASYMMETRICALLY: only positive evidence of a failure blocks a
 * send (focus still in the search box, a different name in the header, the text
 * still sitting in the message box after Enter). Missing evidence never blocks,
 * so a probe that reads nothing degrades to the old behaviour instead of
 * breaking sending outright.
 *
 * Nothing here asks for approval or bypasses it: send_whatsapp_message is in
 * DESTRUCTIVE_TOOLS, so by the time any of this runs the user has already
 * clicked Allow on a card naming the chat and showing the message.
 *
 * Pure orchestration over an injected WhatsAppDriver, so every path is
 * unit-tested with a simulated WhatsApp (whatsappAutomation.test.ts). The real
 * driver (nut-js keys, PowerShell UI Automation, tesseract) lives in tools.ts.
 */

/** The only keystrokes the flow uses. */
export type WaKey = 'Escape' | 'Enter' | 'Down' | 'Delete' | 'Ctrl+F' | 'Ctrl+A' | 'Shift+Enter'

/** The focused element, as UI Automation reports it. */
export interface WhatsAppFocusInfo {
  name: string
  /** UIA ProgrammaticName, e.g. "ControlType.Edit". */
  controlType: string
  automationId: string
  className: string
  /** ValuePattern text when the element exposes one, else null. */
  value: string | null
}

/** One read-only UI Automation snapshot of WhatsApp. */
export interface WhatsAppUiProbe {
  /** A top-level WhatsApp window exists. */
  windowFound: boolean
  /** The keyboard-focused element is inside that window. */
  focusInWindow: boolean
  focused: WhatsAppFocusInfo | null
  /** Text names found in the open chat's header strip. */
  header: string[]
  /**
   * The open chat's message-box text, read from the box itself; null/absent
   * when it could not be read. On WhatsApp 2.2646 this is the only reliable
   * sign that typed text arrived: focus inside the web view reads as a pane.
   */
  composerValue?: string | null
}

export interface WhatsAppDriver {
  /** Launch WhatsApp or bring it to the front. */
  focusApp(): Promise<void>
  press(key: WaKey): Promise<void>
  type(text: string): Promise<void>
  wait(ms: number): Promise<void>
  /** UI Automation snapshot, or null when unavailable (not Windows, script failed). */
  probe(): Promise<WhatsAppUiProbe | null>
  /** OCR of the open chat's header strip, or null when OCR is unavailable. */
  ocrHeader(): Promise<string[] | null>
  /** OCR of the search results, or null when OCR is unavailable. */
  ocrSearchResults(): Promise<string[] | null>
  /**
   * Open the search result whose row names one of `names`, directly (UI
   * Automation Invoke, or a click on that exact row), instead of pressing
   * Down/Enter and hoping the top row is the right one.
   *
   * 'opened'   — a matching row was found and activated.
   * 'no_match' — the result rows were readable but none named the chat.
   * null       — not available (not Windows, no UI Automation, script failed).
   *
   * Optional: a driver without it uses the keyboard path only.
   */
  openSearchResult?(names: readonly string[]): Promise<'opened' | 'no_match' | null>
  /**
   * Put keyboard focus in the open chat's message box and check it took.
   * Needed because on WhatsApp 2.2646 a chat opened from search leaves focus on
   * a pane, so typed text would go nowhere (measured on the owner's machine).
   *
   * true  — the focused element is now the message box.
   * false — UI Automation works but the message box could not be focused
   *         (no chat open, WhatsApp covered, focus did not move).
   * null  — not available; the caller keeps its older checks.
   */
  focusComposer?(): Promise<boolean | null>
}

// ── Picking the right search result ───────────────────────────────────────────

/**
 * Rows in WhatsApp's left pane that are section titles or filter chips, never a
 * chat. WhatsApp Desktop 2.24+ (the WebView2 build) shows filter chips under the
 * search box, and a keyboard Down can land on them instead of the first chat —
 * one reason the Down/Enter path "types the name but never opens the chat".
 */
const RESULT_CHROME_RE =
  /^(chats|messages|contacts|groups in common|other contacts|all|unread|favou?rites|groups|archived|search results?|no (chats|results)( found)?\b.*|looking for chats.*|searching.*)$/i

/**
 * Index of the search-result row that names one of `names`, or -1.
 *
 * Score per row (best wins; ties go to the row nearest the top, which is where
 * WhatsApp lists chats before message hits):
 *   4 — the row is exactly the name
 *   3 — the row starts with the name, then more text (time, last message)
 *   2 — every word of the name appears among the row's first words
 * A row must score at least 2. Message-search hits ("Mom: running late")
 * usually also start with the name, but they are listed BELOW the chats, so
 * the top-most tie is the chat itself.
 */
export function pickSearchResult(rows: readonly string[], names: readonly string[]): number {
  const targets = [...new Set(names.map(normName).filter((t) => t.length >= 2))]
  let best = -1
  let bestScore = 0
  rows.forEach((raw, i) => {
    const row = raw.trim()
    if (!row || RESULT_CHROME_RE.test(row)) return
    const r = normName(row)
    if (r.length < 2) return
    const rWords = r.split(' ')
    let score = 0
    for (const t of targets) {
      const tWords = t.split(' ')
      let s = 0
      if (r === t) s = 4
      else if (r.startsWith(t + ' ')) s = 3
      else {
        const head = rWords.slice(0, tWords.length + 3)
        if (tWords.every((w) => head.includes(w))) s = 2
      }
      if (s > score) score = s
    }
    if (score >= 2 && score > bestScore) {
      best = i
      bestScore = score
    }
  })
  return best
}

export interface WhatsAppTimings {
  /** After Ctrl+F, before typing. */
  searchMs: number
  /** After typing the query, for the results list to filter. */
  filterMs: number
  /** Around the Down/Enter that opens a result. */
  selectMs: number
}

// ── Reading the probe ─────────────────────────────────────────────────────────

/** Where keyboard focus is, which says whether a chat is open. */
export type FocusKind = 'composer' | 'search' | 'list' | 'outside' | 'other' | 'unknown'

/**
 * Search boxes, in the languages WhatsApp ships most. Matched against the
 * focused element's name, automation id and class.
 */
const SEARCH_RE = /search|buscar|pesquisar|rechercher|suche|cerca|zoeken|ara\b|搜索|検索|खोज/i

/**
 * Classify the focused element. An editable element that is not the search box
 * is the message composer: when no chat is open, WhatsApp has no other editable
 * field. List/tree rows mean a result is highlighted but not opened.
 */
export function classifyFocus(probe: WhatsAppUiProbe | null): FocusKind {
  if (!probe || !probe.windowFound) return 'unknown'
  if (!probe.focused) return 'unknown'
  if (!probe.focusInWindow) return 'outside'
  const f = probe.focused
  const type = f.controlType.replace(/^ControlType\./, '').toLowerCase()
  const isSearch = SEARCH_RE.test(f.name) || SEARCH_RE.test(f.automationId) || SEARCH_RE.test(f.className)
  if (type === 'edit' || type === 'document') return isSearch ? 'search' : 'composer'
  if (isSearch) return 'search'
  if (type === 'listitem' || type === 'dataitem' || type === 'treeitem' || type === 'list') return 'list'
  return 'other'
}

/**
 * Header text that is WhatsApp's own UI, never a chat name: presence lines,
 * call/search/menu buttons, the window's caption buttons, and the left pane's
 * title row (which a loose header strip can also catch).
 */
const HEADER_CHROME_RE =
  /^(online|offline|typing\b.*|recording audio\b.*|last seen\b.*|click here\b.*|tap here\b.*|contact info|group info|business account|official business account|video call|voice call|call|calls|search|search\b.*|menu|more options|new chat|chats|filter\b.*|archived|status|channels|communities|meta ai|starred( messages)?|settings|profile|profile photo|profile picture|default profile( picture| photo)?|minimi[sz]e|maximi[sz]e|restore|close|back|whatsapp|whatsapp beta|you|mute|unmute|disappearing messages|end-to-end encrypted|\(\d+\) whatsapp)$/i

function normName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Header lines that could be a chat's name. */
export function headerNameCandidates(lines: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of lines) {
    const line = raw.trim()
    if (line.length < 2 || line.length > 80) continue
    if (!/\p{L}/u.test(line)) continue
    if (/^\d{1,2}[:.]\d{2}/.test(line)) continue
    if (HEADER_CHROME_RE.test(line)) continue
    out.push(line)
  }
  return out
}

/** Does one header line name the chat we wanted (any of `names`)? */
function lineMatches(line: string, names: readonly string[]): boolean {
  const l = normName(line)
  if (l.length < 2) return false
  return names.some((n) => {
    const t = normName(n)
    if (t.length < 2) return false
    if (l === t || l.includes(t) || (t.length >= 3 && t.includes(l) && l.length >= 3)) return true
    // "Ashu Kumar" saved, user said "kumar ashu": every word present.
    const words = t.split(' ').filter((w) => w.length > 1)
    return words.length > 1 && words.every((w) => l.split(' ').includes(w))
  })
}

export type Identity = 'match' | 'mismatch' | 'unknown'

/**
 * Whether the open chat is the one we wanted. "mismatch" needs a name-like
 * header line AND no line matching — an empty or unreadable header is
 * "unknown", never a mismatch.
 */
export function headerIdentity(lines: readonly string[] | null, names: readonly string[]): {
  identity: Identity
  shown: string | null
} {
  if (!lines) return { identity: 'unknown', shown: null }
  const candidates = headerNameCandidates(lines)
  if (candidates.length === 0) return { identity: 'unknown', shown: null }
  const hit = candidates.find((c) => lineMatches(c, names))
  if (hit) return { identity: 'match', shown: hit }
  return { identity: 'mismatch', shown: candidates[0] }
}

/**
 * The names to try in WhatsApp's search, best first. "Family group" also tries
 * "Family"; WhatsApp's search matches word prefixes, so a name the user padded
 * with "group"/"chat" can otherwise find nothing at all.
 */
export function contactSearchVariants(contact: string): string[] {
  const base = contact.replace(/\s+/g, ' ').trim()
  const out = [base]
  const add = (v: string): void => {
    const t = v.trim()
    if (t.length >= 2 && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t)
  }
  add(base.replace(/^(?:the|my)\s+/i, ''))
  add(base.replace(/^(?:the|my)\s+/i, '').replace(/\s+(?:group(?:\s+chat)?|chat)$/i, ''))
  return out
}

interface ChatState {
  focus: FocusKind
  identity: Identity
  shown: string | null
}

async function readChatState(driver: WhatsAppDriver, names: readonly string[]): Promise<ChatState> {
  let probe: WhatsAppUiProbe | null = null
  try {
    probe = await driver.probe()
  } catch {
    probe = null
  }
  const focus = classifyFocus(probe)
  let { identity, shown } = headerIdentity(probe?.header ?? null, names)
  // OCR only fills a gap UI Automation left, and only when it could matter: a
  // focus already proving the chat did not open needs no header read.
  if (identity === 'unknown' && focus !== 'search' && focus !== 'list' && focus !== 'outside') {
    let lines: string[] | null = null
    try {
      lines = await driver.ocrHeader()
    } catch {
      lines = null
    }
    ;({ identity, shown } = headerIdentity(lines, names))
  }
  return { focus, identity, shown }
}

// ── Search, resolve, open ─────────────────────────────────────────────────────

/**
 * Focus WhatsApp's chat search (Escape first clears an open menu so Ctrl+F lands
 * on the top-level search field), replace its text with `query`, and let the
 * results filter. Nothing is selected yet.
 */
export async function searchWhatsApp(driver: WhatsAppDriver, query: string, t: WhatsAppTimings): Promise<void> {
  await driver.press('Escape')
  await driver.wait(200)
  await driver.press('Ctrl+F')
  await driver.wait(t.searchMs)
  await driver.press('Ctrl+A')
  await driver.press('Delete')
  await driver.type(query)
  await driver.wait(t.filterMs)
}

export type OpenChatResult =
  | {
      status: 'opened'
      /**
       * confirmed — the header names the chat we searched for.
       * chat_open — a chat is open (the message box has focus) but its name
       *   could not be read back.
       * unverified — no UI Automation and no OCR: the keyboard path ran, nothing
       *   could be checked.
       */
      confidence: 'confirmed' | 'chat_open' | 'unverified'
      searched: string
      shown: string | null
    }
  | { status: 'wrong_chat'; searched: string; shown: string }
  | { status: 'not_found'; tried: string[]; reason: string }

/**
 * Launch/focus WhatsApp and open the chat named `contact` (a person or a group —
 * WhatsApp's search treats them the same), verifying the result.
 *
 * Per search variant: Down+Enter opens the top result (the old flow). If focus
 * is then still in the search box or on a list row, one more Enter — WhatsApp
 * opens the top/highlighted result on Enter. If that still leaves focus there,
 * the name found nothing openable and the next variant is tried.
 *
 * Stops on the FIRST attempt when there is no evidence either way (no UI
 * Automation, no OCR): pressing more keys blind could only make things worse.
 */
export async function openWhatsAppChat(
  driver: WhatsAppDriver,
  contact: string,
  t: WhatsAppTimings
): Promise<OpenChatResult> {
  const variants = contactSearchVariants(contact)
  const names = [contact, ...variants]
  await driver.focusApp()

  const tried: string[] = []
  let lastFocus: FocusKind = 'unknown'
  for (const query of variants) {
    tried.push(query)
    await searchWhatsApp(driver, query, t)
    // Wait for the list to settle: acting on an empty, still-loading list opens
    // nothing.
    await driver.wait(t.selectMs)

    // Preferred: open the row that names the chat, directly. This does not
    // depend on what Down/Enter do in this WhatsApp build (filter chips, a
    // message hit ranked above the chat), which is how the keyboard path ends
    // up "typing the name but never opening the chat".
    let openedDirectly = false
    if (driver.openSearchResult) {
      let direct: 'opened' | 'no_match' | null = null
      try {
        direct = await driver.openSearchResult(names)
      } catch {
        direct = null
      }
      if (direct === 'opened') {
        openedDirectly = true
        await driver.wait(t.selectMs)
      }
    }

    // Fallback (no UI Automation, or no row matched): the keyboard path. The
    // checks below still stop a wrong or unopened chat from receiving a send.
    if (!openedDirectly) {
      await driver.press('Down')
      await driver.wait(t.selectMs)
      await driver.press('Enter')
      await driver.wait(t.selectMs)
    }

    let state = await readChatState(driver, names)
    if (state.focus === 'search' || state.focus === 'list') {
      await driver.press('Enter')
      await driver.wait(t.selectMs)
      state = await readChatState(driver, names)
    }
    lastFocus = state.focus

    if (state.focus === 'outside') {
      return {
        status: 'not_found',
        tried,
        reason:
          'WhatsApp lost keyboard focus to another window while I was opening the chat, so I stopped. ' +
          'Keep WhatsApp in front and try again.'
      }
    }
    if (state.identity === 'mismatch' && state.focus !== 'search' && state.focus !== 'list') {
      return { status: 'wrong_chat', searched: query, shown: state.shown ?? 'another chat' }
    }
    if (state.focus === 'composer') {
      return {
        status: 'opened',
        confidence: state.identity === 'match' ? 'confirmed' : 'chat_open',
        searched: query,
        shown: state.shown
      }
    }
    if (state.identity === 'match') {
      return { status: 'opened', confidence: 'confirmed', searched: query, shown: state.shown }
    }
    if (state.focus === 'unknown' || state.focus === 'other') {
      // No evidence either way — the keyboard path is all there is.
      return { status: 'opened', confidence: 'unverified', searched: query, shown: null }
    }
    // Focus is still in the search box / on a row: nothing opened for this name.
  }

  // Leave WhatsApp tidy: clear the search rather than leave a stray query.
  await driver.press('Escape')
  return {
    status: 'not_found',
    tried,
    reason:
      lastFocus === 'list'
        ? `WhatsApp highlighted a search result for "${tried[0]}" but would not open it.`
        : `WhatsApp's search for ${tried.map((q) => `"${q}"`).join(' / ')} didn't open any chat — ` +
          `check the name is exactly as it appears in WhatsApp.`
  }
}

export interface ContactResolution {
  /** Set only when a single candidate is confidently the best match. */
  resolved: string | null
  /** Ranked candidates (best first, capped at 5), for the picker. */
  candidates: string[]
  /** OCR could not run at all — distinct from "OCR ran and matched nothing". */
  ocrUnavailable: boolean
}

/**
 * Phase 1 of send_whatsapp_message: search, then read the results back (OCR)
 * and score them, BEFORE anything is selected. Leaves the search filtered.
 * `score` is injected so this module needs no app-resolver import.
 */
export async function resolveWhatsAppContact(
  driver: WhatsAppDriver,
  contact: string,
  t: WhatsAppTimings,
  score: (contact: string, lines: string[]) => { resolved: string | null; candidates: string[] }
): Promise<ContactResolution> {
  await driver.focusApp()
  await searchWhatsApp(driver, contact, t)
  let lines: string[] | null
  try {
    lines = await driver.ocrSearchResults()
  } catch {
    lines = null
  }
  if (lines === null) return { resolved: null, candidates: [], ocrUnavailable: true }
  return { ...score(contact, lines), ocrUnavailable: false }
}

// ── Send ──────────────────────────────────────────────────────────────────────

export type SendResult =
  | { status: 'sent'; confirmed: boolean; open: Extract<OpenChatResult, { status: 'opened' }> }
  | { status: 'not_opened'; open: Exclude<OpenChatResult, { status: 'opened' }> }
  | { status: 'not_sent'; reason: string; open: Extract<OpenChatResult, { status: 'opened' }> }

function flat(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** The message box still holds what we typed — Enter did not send it. */
export function composerStillHolds(value: string | null, message: string): boolean {
  if (value === null) return false
  const v = flat(value)
  if (!v) return false
  const firstLine = message.split(/\r?\n/).find((l) => l.trim()) ?? ''
  const probe = flat(firstLine).slice(0, 24)
  return probe.length > 0 && v.includes(probe)
}

/**
 * Open the chat (verified), type the message, send it with one Enter, and
 * check it left the message box.
 *
 * Multi-line text is composed with Shift+Enter between lines (a bare Enter is
 * WhatsApp's send), so a newline can never fire the message off half-written.
 */
export async function sendWhatsAppMessage(
  driver: WhatsAppDriver,
  contact: string,
  message: string,
  t: WhatsAppTimings
): Promise<SendResult> {
  const open = await openWhatsAppChat(driver, contact, t)
  if (open.status !== 'opened') return { status: 'not_opened', open }

  // Let the chat-open transition finish so the first keystrokes are not
  // swallowed, then put the cursor in the message box explicitly.
  await driver.wait(600)
  let composerFocused: boolean | null = null
  if (driver.focusComposer) {
    try {
      composerFocused = await driver.focusComposer()
    } catch {
      composerFocused = null
    }
    if (composerFocused === false) {
      return {
        status: 'not_sent',
        open,
        reason: 'I opened the chat but could not put the cursor in its message box, so I typed and sent nothing'
      }
    }
  }
  // A draft already in the box would be sent along with our text. Leave it
  // alone and say so (only when the box's text can be read).
  try {
    const pre = await driver.probe()
    if (typeof pre?.composerValue === 'string' && pre.composerValue.replace(/[\s\u200b-\u200d\ufeff]+/g, '') !== '') {
      return {
        status: 'not_sent',
        open,
        reason: 'the message box already has a draft in it, so I left it untouched and sent nothing'
      }
    }
  } catch {
    /* unreadable: carry on, the pre-Enter check still guards the send */
  }
  const lines = message.replace(/\r\n/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) await driver.press('Shift+Enter')
    if (lines[i]) await driver.type(lines[i])
  }
  await driver.wait(300)

  // Last look before the irreversible key: if the text went anywhere but the
  // message box, do not press Enter.
  let before: WhatsAppUiProbe | null = null
  try {
    before = await driver.probe()
  } catch {
    before = null
  }
  const beforeFocus = classifyFocus(before)
  if (beforeFocus === 'search' || beforeFocus === 'list') {
    // It landed in the search box (or a row): clear it so nothing lingers.
    await driver.press('Ctrl+A')
    await driver.press('Delete')
    await driver.press('Escape')
    return {
      status: 'not_sent',
      open,
      reason: 'the text went into WhatsApp’s search box instead of the message box, so I cleared it and sent nothing'
    }
  }
  // The keys can be lost even with the message box focused (measured on
  // WhatsApp 2.2646: focus set, typing went nowhere, an empty box got Enter,
  // and the flow reported "sent"). The box's own text is the best evidence;
  // the focused element's text is next. Readable and not holding the message
  // means nothing would be sent: say so instead of pressing Enter.
  const boxText =
    typeof before?.composerValue === 'string'
      ? before.composerValue
      : beforeFocus === 'composer' && typeof before?.focused?.value === 'string'
        ? before.focused.value
        : null
  const textInBox = boxText !== null && composerStillHolds(boxText, message)
  if (boxText !== null && !textInBox) {
    return {
      status: 'not_sent',
      open,
      reason: 'the text did not reach the message box, so I did not press Enter'
    }
  }
  // Focus on something that is not a text box (a pane, a button) means the text
  // is not in the message box: pressing Enter would send nothing and we would
  // wrongly report "sent", or Enter would activate whatever has focus. And when
  // the message box was focused on purpose, an unreadable focus is no better.
  if (!textInBox && (beforeFocus === 'other' || (composerFocused === true && beforeFocus === 'unknown'))) {
    return {
      status: 'not_sent',
      open,
      reason: 'the cursor left the message box while I was typing, so I did not press Enter'
    }
  }
  // Another window has the keyboard: Enter would go there, whatever the box holds.
  if (beforeFocus === 'outside') {
    return {
      status: 'not_sent',
      open,
      reason:
        'another window took keyboard focus before I could press Enter, so I did not send. ' +
        'Some of the text may have been typed into that window'
    }
  }

  await driver.press('Enter')
  await driver.wait(800)

  let after: WhatsAppUiProbe | null = null
  try {
    after = await driver.probe()
  } catch {
    after = null
  }
  // Still in the box after Enter = not sent. The box's own text first (2.2646),
  // else the focused message box's text.
  const stillInBox = (p: WhatsAppUiProbe | null): boolean =>
    typeof p?.composerValue === 'string'
      ? composerStillHolds(p.composerValue, message)
      : classifyFocus(p) === 'composer' && composerStillHolds(p?.focused?.value ?? null, message)
  if (stillInBox(after)) {
    // Give a slow window one more beat before calling it unsent.
    await driver.wait(1000)
    try {
      after = await driver.probe()
    } catch {
      after = null
    }
    if (stillInBox(after)) {
      return {
        status: 'not_sent',
        open,
        reason: 'I pressed Enter but the text is still in the message box, so it does not look sent'
      }
    }
  }
  // Confirmed: the right chat, the text was seen in the box before Enter (or
  // the focused box was readable after it) and it has left the box.
  const confirmed =
    open.confidence !== 'unverified' &&
    (textInBox ||
      (classifyFocus(after) === 'composer' && after?.focused?.value !== null && after?.focused?.value !== undefined))
  return { status: 'sent', confirmed, open }
}
