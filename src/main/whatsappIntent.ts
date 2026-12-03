/**
 * whatsappIntent — read "open <chat> on WhatsApp and send <message>" out of the
 * user's own words, so the agent loop can route it to the WhatsApp tools even
 * when the model reaches for the wrong one.
 *
 * WHY THIS EXISTS. The owner's live test on the packaged Windows build
 * (2026-11): "open <name> on WhatsApp and send <message>" opened WhatsApp and
 * then stopped. The run log for those turns held exactly one tool call —
 * `open_app "Open WhatsApp"` — and the run ended "success". Two things in the
 * prompt pulled the model there: the open-an-app rule names "open WhatsApp" as
 * an open_app example, and the planner's own rule says to prefer the desktop app
 * ("WhatsApp Desktop before WhatsApp Web"), so the first plan step became
 * "Open WhatsApp". open_app launches the app and does nothing else, so the chat
 * never opened and nothing was sent.
 *
 * Prompt wording alone has a poor record on the small local models (see the
 * Splen fixes: rules made no measurable difference), so the loop also corrects
 * the call deterministically: when the user's message clearly names a chat (and
 * optionally a message) on WhatsApp, an `open_app WhatsApp` call becomes
 * send_whatsapp_message / open_whatsapp_chat. The corrected call goes through
 * the SAME approval card and send guards as a call the model made itself —
 * nothing here can send; it only picks which tool asks.
 *
 * Deliberately conservative: only explicit WhatsApp phrasings are recognised,
 * the contact must be a real-looking name (not a pronoun), and anything the
 * patterns do not cover returns null so the model's own choice stands.
 *
 * Pure: no Electron, no I/O. Unit-tested in whatsappIntent.test.ts.
 */

export interface WhatsAppIntent {
  /** The chat (contact or group) to open, as the user named it. */
  contact: string
  /** The text to send, verbatim from the user, or null to only open the chat. */
  message: string | null
}

const WA = String.raw`whats\s?app?`
const THEN = String.raw`\s*(?:,|\band\b|&|\bthen\b|\band then\b)\s*(?:then\s+)?`
const SEND_VERB = String.raw`(?:send|text|message|tell|write|type)`
// "send him", "send them a message saying", "tell her that"
const SEND_TAIL = String.raw`(?:(?:him|her|them|it|this)\s+)?(?:(?:a\s+)?(?:message|msg|text)\s+)?(?:(?:saying|that|:)\s*)?`
const CHAT_OF = String.raw`(?:(?:the\s+|my\s+)?(?:chat|conversation)\s+(?:with|of)\s+)?`

/** Ordered patterns: each yields named groups `contact` and (optionally) `message`. */
const PATTERNS: readonly RegExp[] = [
  // open Ashu on WhatsApp and send hi / open the Family group in whatsapp, then send "dinner at 8"
  new RegExp(
    String.raw`^open\s+${CHAT_OF}(?<contact>.+?)(?:'s\s+chat)?\s+(?:on|in)\s+(?:my\s+)?${WA}(?:\s+chat)?${THEN}${SEND_VERB}\s+${SEND_TAIL}(?<message>.+)$`,
    'i'
  ),
  // open WhatsApp and send hi to Ashu
  new RegExp(String.raw`^open\s+${WA}${THEN}${SEND_VERB}\s+(?<message>.+)\s+to\s+(?<contact>.+)$`, 'i'),
  // open WhatsApp, open/find Ashu('s chat) and send hi
  new RegExp(
    String.raw`^open\s+${WA}${THEN}(?:open|go\s+to|find|search(?:\s+for)?)\s+${CHAT_OF}(?<contact>.+?)(?:'s\s+chat)?${THEN}${SEND_VERB}\s+${SEND_TAIL}(?<message>.+)$`,
    'i'
  ),
  // send hi to Ashu on WhatsApp
  new RegExp(String.raw`^send\s+(?<message>.+)\s+to\s+(?<contact>.+?)\s+(?:on|in|via|over)\s+${WA}$`, 'i'),
  // message Ashu on WhatsApp saying hi / text Mom on whatsapp: running late
  new RegExp(
    String.raw`^(?:message|text|tell)\s+(?<contact>.+?)\s+(?:on|in|via|over)\s+${WA}\s*(?:saying|that|:)\s*(?<message>.+)$`,
    'i'
  ),
  // send a WhatsApp message to Ashu saying hi
  new RegExp(
    String.raw`^send\s+(?:a\s+)?${WA}\s+(?:message|msg|text)\s+to\s+(?<contact>.+?)\s*(?:saying|that|:)\s*(?<message>.+)$`,
    'i'
  ),
  // open Ashu on WhatsApp / open my chat with Mom on whatsapp
  new RegExp(String.raw`^open\s+${CHAT_OF}(?<contact>.+?)(?:'s\s+chat)?\s+(?:on|in)\s+(?:my\s+)?${WA}(?:\s+chat)?$`, 'i'),
  // open my WhatsApp chat with Mom
  new RegExp(String.raw`^open\s+(?:my\s+|the\s+)?${WA}\s+(?:chat|conversation)\s+(?:with|of)\s+(?<contact>.+)$`, 'i'),
  // open WhatsApp and open Ashu('s chat)
  new RegExp(
    String.raw`^open\s+${WA}${THEN}(?:open|go\s+to)\s+${CHAT_OF}(?<contact>.+?)(?:'s\s+chat)?$`,
    'i'
  )
]

/** Words that are never a chat name on their own. */
const NOT_A_NAME = new Set([
  'him', 'her', 'them', 'it', 'me', 'us', 'you', 'someone', 'somebody', 'everyone', 'everybody',
  'the chat', 'a chat', 'chat', 'whatsapp', 'whats app', 'the app', 'app', 'it up'
])

/** Strip one layer of matching quotes: "hi" → hi. */
function unquote(s: string): string {
  const t = s.trim()
  const m = /^(["'“‘`])([\s\S]*)(["'”’`])$/.exec(t)
  return m ? m[2].trim() : t
}

/**
 * Turn the phrase the user used for a chat into the name to search for.
 * "the Family group" names a group called "Family"; a bare "Study Group" is
 * left alone because that may be the group's actual name.
 */
export function cleanContactName(raw: string): string {
  let name = unquote(raw).replace(/\s+/g, ' ').trim()
  const described = /^(?:the|my|our)\s+(.+?)\s+(?:group|group chat)$/i.exec(name)
  if (described) name = described[1]
  name = name.replace(/^(?:the|my)\s+chat\s+(?:with|of)\s+/i, '')
  name = name.replace(/'s\s+chat$/i, '')
  return unquote(name).trim()
}

/**
 * Parse an explicit WhatsApp open/send request. Returns null for anything the
 * patterns do not clearly cover — the caller then trusts the model's choice.
 */
export function parseWhatsAppIntent(text: string): WhatsAppIntent | null {
  if (typeof text !== 'string') return null
  // One request per message: a multi-line paste is not a quick command.
  const line = text.trim()
  if (!line || line.length > 600 || /\n/.test(line)) return null
  if (!new RegExp(String.raw`\b${WA}\b`, 'i').test(line)) return null
  const body = line
    .replace(/^(?:hey\s+splen[,\s]+|splen[,\s]+)/i, '')
    .replace(/^(?:please\s+|pls\s+|can you\s+|could you\s+|would you\s+)+/i, '')
    .replace(/[.!]+$/, '')
    .replace(/\s+please$/i, '')
    .trim()
  for (const re of PATTERNS) {
    const m = re.exec(body)
    if (!m?.groups) continue
    const contact = cleanContactName(m.groups.contact ?? '')
    if (!contact || contact.length > 64 || NOT_A_NAME.has(contact.toLowerCase())) continue
    if (new RegExp(String.raw`\b${WA}\b`, 'i').test(contact)) continue
    const rawMessage = m.groups.message
    if (rawMessage === undefined) return { contact, message: null }
    const message = unquote(rawMessage)
    if (!message) continue
    return { contact, message }
  }
  return null
}

/** A tool call as the agent loop parses it. */
export interface RoutableToolCall {
  tool: string
  args: Record<string, unknown>
}

function sameChat(a: string, b: string): boolean {
  const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const x = norm(a)
  const y = norm(b)
  return x.length > 0 && y.length > 0 && (x === y || x.includes(y) || y.includes(x))
}

/**
 * The WhatsApp tool call the user actually asked for, when the model picked a
 * call that cannot carry it out. Returns null to keep the model's call.
 *
 *   • `open_app WhatsApp` — launches the app and opens no chat. Becomes
 *     send_whatsapp_message (a message was given) or open_whatsapp_chat.
 *   • `open_whatsapp_chat X` when the user also gave a message — opens the chat
 *     and stops, so nothing is sent. Becomes send_whatsapp_message.
 *
 * Both replacements are approval-gated exactly like a direct model call; the
 * message is the user's own text, never the model's.
 */
export function redirectWhatsAppToolCall(call: RoutableToolCall, userText: string): RoutableToolCall | null {
  const intent = parseWhatsAppIntent(userText)
  if (!intent) return null

  if (call.tool === 'open_app') {
    const app = String(call.args.appName ?? call.args.name ?? '')
    if (!new RegExp(String.raw`^\s*${WA}(?:\s+desktop)?\s*$`, 'i').test(app)) return null
    return intent.message
      ? { tool: 'send_whatsapp_message', args: { contact: intent.contact, message: intent.message } }
      : { tool: 'open_whatsapp_chat', args: { contact: intent.contact } }
  }

  if (call.tool === 'open_whatsapp_chat' && intent.message) {
    const contact = String(call.args.contact ?? call.args.name ?? '').trim()
    if (contact && !sameChat(contact, intent.contact)) return null
    return { tool: 'send_whatsapp_message', args: { contact: contact || intent.contact, message: intent.message } }
  }

  return null
}

// ── catch-up questions ──────────────────────────────────────────────────────
//
// "what's the update on WhatsApp", "any pending task of today", "any imp
// message I am missing". The model tends to answer these with summarize_inbox
// (a raw dump the small model then summarises badly) or with open_app. When the
// question is about WhatsApp, whatsapp_catch_up answers it: ranked, with tasks
// and who is waiting. Read-only, so a redirect here can never send anything.

export interface CatchUpIntent {
  focus: 'all' | 'tasks' | 'important'
}

const CATCH_UP_TASKS =
  /\b(pending|todo|to-?dos?|to do)\b|\btasks?\b[^.?!]{0,30}\b(today|pending|for me|aaj)\b|\bwhat (do|should) i (need|have) to do\b|\bkya karna hai\b|\bkaam (kya|baaki)\b/i
const CATCH_UP_IMPORTANT =
  /\b(imp|important|urgent|priority)\b[^.?!]{0,30}\b(messages?|msgs?|chats?|texts?)\b|\bmissing\b|\bwaiting (on|for) (me|my reply)\b|\bneeds? (me|my attention|my reply)\b|\bwho (is|are) waiting\b|\bhaven'?t replied\b/i
const CATCH_UP_ALL =
  /\b(updates?|catch me up|catch.?up|what'?s new|what is new|what did i miss|anything new|summar\w+|kya naya|naya kya|latest)\b/i
const OTHER_CHANNEL = /\btelegram\b|\bslack\b|\bgmail\b|\be-?mails?\b|\bmail\b|(?:^|[\s(])#[a-z]/i
const WA_NAMED = new RegExp(String.raw`\b${WA}\b|\bwa\b`, 'i')

/** The catch-up question in the user's words, or null. Pure. */
export function parseCatchUpIntent(text: string): CatchUpIntent | null {
  const t = text.trim()
  if (!t) return null
  if (CATCH_UP_TASKS.test(t)) return { focus: 'tasks' }
  if (CATCH_UP_IMPORTANT.test(t)) return { focus: 'important' }
  if (CATCH_UP_ALL.test(t)) return { focus: 'all' }
  return null
}

/** True when the user asked about WhatsApp and no other channel. */
export function asksAboutWhatsAppOnly(text: string): boolean {
  return WA_NAMED.test(text) && !OTHER_CHANNEL.test(text)
}

/**
 * Swap a weaker read for whatsapp_catch_up when the user asked a catch-up
 * question about WhatsApp. Returns null to keep the model's call.
 *
 *   • summarize_inbox on WhatsApp only (named by the user, or channels
 *     ["whatsapp"]) → whatsapp_catch_up (a named chat becomes `chat`).
 *   • open_app WhatsApp → whatsapp_catch_up (opening the app answers nothing).
 */
export function redirectCatchUpToolCall(call: RoutableToolCall, userText: string): RoutableToolCall | null {
  const intent = parseCatchUpIntent(userText)
  if (!intent || OTHER_CHANNEL.test(userText)) return null
  const waNamed = WA_NAMED.test(userText)

  if (call.tool === 'summarize_inbox') {
    const channels = Array.isArray(call.args.channels) ? call.args.channels.map((c) => String(c).toLowerCase()) : []
    const whatsappOnly = channels.length === 1 && channels[0] === 'whatsapp'
    if (!waNamed && !whatsappOnly) return null
    const contact = typeof call.args.contact === 'string' ? call.args.contact.trim() : ''
    if (contact && !WA_NAMED.test(contact) && !/^(all|everything|everyone|inbox)$/i.test(contact)) {
      return { tool: 'whatsapp_catch_up', args: { chat: contact } }
    }
    return { tool: 'whatsapp_catch_up', args: { focus: intent.focus } }
  }

  if (call.tool === 'open_app' && waNamed) {
    const app = String(call.args.appName ?? call.args.name ?? '')
    if (!new RegExp(String.raw`^\s*${WA}(?:\s+desktop)?\s*$`, 'i').test(app)) return null
    return { tool: 'whatsapp_catch_up', args: { focus: intent.focus } }
  }
  return null
}
