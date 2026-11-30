/**
 * whatsappBrief — turn what Splen saw on WhatsApp into a catch-up brief:
 * who is waiting on you, what you were asked to do today, what is important,
 * and a one-line gist of everything else.
 *
 * WHY THIS IS NOT LEFT TO THE MODEL. "What did I miss?" used to hand the model
 * a pile of raw lines and hope. The on-device model is small (Splen 4B), and a
 * small model asked to find the one message that matters in two hundred tends
 * to summarise the loudest group instead. So the finding happens here, in
 * plain code that runs in microseconds and can be tested: every incoming line
 * is scored for the things a person actually needs to act on (a request, a
 * question, a deadline, money, a meeting, an @mention, urgency) in English and
 * in Hinglish ("kal tak bhej do", "jaldi call karo"), and the model only has to
 * phrase the result. Nothing here leaves the computer.
 *
 * WHAT COUNTS AS INCOMING. A chat's unread messages are by definition from
 * other people, so when a chat was opened, only its last `unread` lines are
 * analysed as "new for you". A line from the user's own side never becomes a
 * task for the user that way. Chats that were not opened contribute their
 * list preview only, and the brief says so.
 *
 * Pure: no Electron, no I/O. Unit-tested in whatsappBrief.test.ts.
 */

export type SignalKind = 'urgent' | 'mention' | 'request' | 'question' | 'deadline' | 'money' | 'meeting' | 'noise'

/** When something is due, as far as the words say. */
export type DueWhen = 'now' | 'tonight' | 'today' | 'tomorrow' | 'this_week' | null

export interface LineAnalysis {
  kinds: SignalKind[]
  due: DueWhen
  /** The words that set `due` ("by 5pm", "kal"), for the user to check. */
  dueText: string | null
  score: number
}

// ── lexicons ────────────────────────────────────────────────────────────────
// Lowercase, matched against normalised text. Hinglish forms are the
// romanised spellings people actually type, including the common misspellings.

const URGENT_RE =
  /\b(urgent|urgently|asap|emergency|immediately|right now|very important|call me|call back|pick up|please call|jaldi|jldi|turant|fatafat)\b|!{2,}/
const REQUEST_RE = new RegExp(
  [
    String.raw`\b(can|could|would|will) (you|u)\b`,
    String.raw`\b(please|pls|plz|plss|kindly)\b`,
    String.raw`^(send|share|call|check|review|confirm|update|reply|pay|transfer|book|bring|forward|sign|submit|fill|approve|remind|ping|text|email|mail|buy|get|order)\b`,
    String.raw`\b(let me know|lmk|get back to me|need you to|you need to|don'?t forget|make sure)\b`,
    String.raw`\b(bhej|bhejo|bhejna|bhej do|bhej dena|kar do|kardo|kar dena|karo|bata do|batao|bata dena|de do|dedo|de dena|dekh lo|dekhlo|call karo|call kar|send karo|send kar|share karo|reply karo|le aana|le aao|yaad se)\b`
  ].join('|')
)
const QUESTION_RE =
  /\?\s*$|^(what|when|where|who|why|how|which|is|are|do|does|did|can|could|will|would|should|have|has|shall)\b|\b(kya|kab|kaha|kahan|kaise|kitna|kitne|kyu|kyun|kaun|hai kya|ho kya)\b/
const MONEY_RE =
  /₹|\brs\.?\s?\d|\binr\b|\$\s?\d|\b(payment|paid|pay|invoice|upi|gpay|google pay|phonepe|paytm|transfer|transferred|bill|amount|refund|salary|emi|rent|fees?|paise|paisa)\b/
const MEETING_RE =
  /\b(meet|meeting|zoom|gmeet|google meet|teams call|interview|appointment|call at|schedule|reschedule|standup|milte|milo|milna)\b|meet\.google\.com|zoom\.us/

const MEDIA_ONLY_RE =
  /^(photo|image|video|sticker|gif|audio|voice message|voice call|video call|document|contact card|location|poll|this message was deleted|you deleted this message|missed (voice|video) call|waiting for this message[^]*)$/
const SMALL_TALK_RE =
  /^(good (morning|night|evening|afternoon)|gm|gn|hi+|hello+|hey+|hii+|ok+|okay|okk+|k|kk|thanks?|thank you|thnx|thx|ty|haha+|hahaha+|lol|nice|cool|great|done|sure|hmm+|yes|no|yeah|yup|nope|accha|acha|theek hai|thik hai)[\s!.,]*$/
const PROMO_RE =
  /\b(\d{1,2}% off|flat \d+|sale|offer|discount|coupon|cashback|unsubscribe|limited time|deal of the day|shop now|order now)\b/
const OTP_RE = /\b(otp|one[- ]time password|verification code|login code)\b/

const DUE_RULES: Array<{ due: Exclude<DueWhen, null>; re: RegExp }> = [
  { due: 'now', re: /\b(right now|asap|immediately|turant|abhi)\b/ },
  { due: 'tonight', re: /\b(tonight|tonite|aaj raat)\b/ },
  { due: 'today', re: /\b(today|tdy|eod|end of (the )?day|this (morning|afternoon|evening)|aaj)\b/ },
  { due: 'tomorrow', re: /\b(tomorrow|tmrw|tmr|tomo|kal)\b/ },
  {
    due: 'this_week',
    re: /\b(this week|by (mon|tues|wednes|thurs|fri|satur|sun)day|(mon|tues|wednes|thurs|fri|satur|sun)day|parso|weekend)\b/
  }
]
/** A clock time ("5pm", "5:30", "6 baje", "by 4"), which on its own means today. */
const CLOCK_RE = /\b(?:(?:by|before|at|till|until)\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm|baje)\b|\b(?:by|before|till|until)\s+\d{1,2}(?::\d{2})?\b/

const WEIGHTS: Record<Exclude<SignalKind, 'deadline' | 'noise'>, number> = {
  urgent: 4,
  mention: 4,
  request: 3,
  question: 2,
  money: 2,
  meeting: 2
}
const DUE_WEIGHT: Record<Exclude<DueWhen, null>, number> = {
  now: 4,
  tonight: 3,
  today: 3,
  tomorrow: 1,
  this_week: 1
}

/** Strip the "[21:04] " stamp the exact reader puts in front of each line. */
export function splitStamp(line: string): { time: string | null; text: string } {
  const m = /^\s*\[(\d{1,2}[:.]\d{2}(?:\s?[ap]\.?m\.?)?)\]\s*(.*)$/i.exec(line)
  return m ? { time: m[1], text: m[2] } : { time: null, text: line }
}

function normalise(text: string): string {
  return text.toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim()
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Score one message. `selfNames` are the user's own names, for @mentions in
 * groups; names shorter than three letters are ignored (too many false hits).
 */
export function analyzeText(raw: string, selfNames: readonly string[] = []): LineAnalysis {
  const text = normalise(splitStamp(raw).text)
  const kinds: SignalKind[] = []
  if (!text) return { kinds: ['noise'], due: null, dueText: null, score: -3 }

  // Emoji and punctuation do not change what a message asks for ("Good morning 🌹").
  const bare = text.replace(/[^\p{L}\p{N}\s?]/gu, '').trim()
  if (!bare || MEDIA_ONLY_RE.test(text) || SMALL_TALK_RE.test(bare) || PROMO_RE.test(text) || OTP_RE.test(text)) {
    return { kinds: ['noise'], due: null, dueText: null, score: -3 }
  }

  if (URGENT_RE.test(text)) kinds.push('urgent')
  for (const name of selfNames) {
    const n = normalise(name)
    if (n.length < 3) continue
    if (new RegExp(String.raw`(^|[\s@(])@?${escapeRe(n)}\b`).test(text)) {
      kinds.push('mention')
      break
    }
  }
  if (REQUEST_RE.test(text)) kinds.push('request')
  if (QUESTION_RE.test(text)) kinds.push('question')
  if (MONEY_RE.test(text)) kinds.push('money')
  if (MEETING_RE.test(text)) kinds.push('meeting')

  let due: DueWhen = null
  let dueText: string | null = null
  for (const rule of DUE_RULES) {
    const m = rule.re.exec(text)
    if (m) {
      due = rule.due
      dueText = m[0]
      break
    }
  }
  if (!due) {
    const m = CLOCK_RE.exec(text)
    if (m) {
      due = 'today'
      dueText = m[0].trim()
    }
  } else if (due === 'today' || due === 'tomorrow') {
    // "tomorrow at 5pm": keep the day, show the time too.
    const m = CLOCK_RE.exec(text)
    if (m) dueText = `${dueText} ${m[0].trim()}`
  }
  // A date on its own ("see you tomorrow") is not a deadline; a date on
  // something to do, answer, pay or attend is.
  const actionable = kinds.some((k) => k === 'request' || k === 'question' || k === 'money' || k === 'meeting')
  if (due && actionable) kinds.push('deadline')

  let score = 0
  for (const k of kinds) if (k !== 'deadline' && k !== 'noise') score += WEIGHTS[k]
  if (due && kinds.includes('deadline')) score += DUE_WEIGHT[due]
  return { kinds, due, dueText, score }
}

// ── chats ───────────────────────────────────────────────────────────────────

/** One chat as the brief sees it. */
export interface BriefChatInput {
  name: string
  /** WhatsApp's own unread count for the chat. */
  unread: number
  /** The chat-list preview (latest message). */
  preview: string
  /** Lines read from the open chat, oldest first. Undefined when it was not opened. */
  lines?: string[]
  /** Previews the background log saw for this chat, oldest first (epoch seconds). */
  seen?: Array<{ text: string; at: number; unread: number }>
}

export interface BriefContext {
  now: Date
  /** The user's own names, for @mentions. */
  selfNames?: string[]
  /** Lowercased chat name → how often the user has messaged it (from memory). */
  knownContacts?: Record<string, number>
}

export interface BriefMessage {
  text: string
  time: string | null
  kinds: SignalKind[]
  due: DueWhen
  dueText: string | null
  score: number
}

export interface BriefTask {
  chat: string
  task: string
  due: DueWhen
  dueText: string | null
  time: string | null
}

export interface BriefChat {
  name: string
  unread: number
  isGroup: boolean
  /** How the chat was read: opened (exact text) or from its list preview only. */
  source: 'opened' | 'preview'
  score: number
  tier: 'needs_you' | 'worth_a_look' | 'fyi'
  /** Why it ranks where it does, in plain words. */
  reasons: string[]
  /** The single most important new message. */
  top: BriefMessage | null
  /** A one-line gist of what is new. */
  gist: string
  /** First time the background log saw the current unread streak (epoch s). */
  waitingSince: number | null
}

export interface BriefData {
  generatedAt: string
  chats: BriefChat[]
  needsYou: BriefChat[]
  tasks: BriefTask[]
  updates: BriefChat[]
  fyi: BriefChat[]
  totals: { chatsWithNews: number; unreadMessages: number; opened: number }
}

/** "Ravi: can you send it" → sender "Ravi" (group preview), else null. */
export function previewSender(preview: string): { sender: string | null; text: string } {
  const m = /^([^:\n]{1,40}):\s+(.+)$/s.exec(preview.trim())
  if (!m) return { sender: null, text: preview.trim() }
  const sender = m[1].trim()
  // "Note: ..." / "Reminder: ..." / "Re: ..." are labels, not senders.
  if (/^(note|reminder|re|fwd|update|important|imp|todo|ps|p\.s\.|edit)$/i.test(sender)) {
    return { sender: null, text: preview.trim() }
  }
  return { sender, text: m[2].trim() }
}

const REASON_LABEL: Record<Exclude<SignalKind, 'noise' | 'deadline'>, string> = {
  urgent: 'marked urgent',
  mention: 'mentions you',
  request: 'asks you to do something',
  question: 'asks you a question',
  money: 'about money',
  meeting: 'about a meeting'
}

const DUE_LABEL: Record<Exclude<DueWhen, null>, string> = {
  now: 'now',
  tonight: 'tonight',
  today: 'today',
  tomorrow: 'tomorrow',
  this_week: 'this week'
}

const DUE_ORDER: Record<string, number> = { now: 0, today: 1, tonight: 2, tomorrow: 3, this_week: 4, none: 5 }

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`
}

/**
 * The new-for-you messages of one chat, oldest first. Opened chats: the last
 * `unread` lines (unread messages are all incoming). Not opened: the preview,
 * plus whatever the background log saw arrive while unread.
 */
function newMessages(chat: BriefChatInput): Array<{ raw: string; time: string | null }> {
  if (chat.lines && chat.lines.length > 0) {
    const take = chat.unread > 0 ? Math.min(chat.unread, 20) : Math.min(3, chat.lines.length)
    return chat.lines.slice(-take).map((l) => {
      const s = splitStamp(l)
      return { raw: s.text, time: s.time }
    })
  }
  const out: Array<{ raw: string; time: string | null }> = []
  for (const s of chat.seen ?? []) {
    if (s.unread > 0 && s.text.trim()) out.push({ raw: previewSender(s.text).text, time: clock(s.at) })
  }
  const latest = previewSender(chat.preview).text
  if (latest && !out.some((o) => o.raw === latest)) out.push({ raw: latest, time: null })
  return out
}

function clock(epochSeconds: number): string {
  const d = new Date(epochSeconds * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** "Can you send the invoice by 5pm?" → "Send the invoice by 5pm". */
export function asTask(text: string): string {
  let t = text.trim().replace(/\s+/g, ' ')
  t = t.replace(/^(hey|hi|hello|bro|bhai|yaar|dear)[\s,!]+/i, '')
  t = t.replace(/^(please|pls|plz|kindly)\s+/i, '')
  t = t.replace(/^(can|could|would|will)\s+(you|u)\s+(please\s+|pls\s+)?/i, '')
  t = t.replace(/\s+(please|pls|plz)\s*([?.!]*)$/i, '$2')
  t = t.replace(/[?!.\s]+$/, '')
  return clip(t.charAt(0).toUpperCase() + t.slice(1), 140)
}

function waitingSince(chat: BriefChatInput): number | null {
  const seen = chat.seen ?? []
  if (chat.unread <= 0 || seen.length === 0) return null
  let start: number | null = null
  for (const s of seen) {
    if (s.unread > 0) start = start ?? s.at
    else start = null
  }
  return start
}

/** Rank and explain one chat. */
export function analyzeChat(chat: BriefChatInput, ctx: BriefContext): BriefChat {
  const sender = previewSender(chat.preview).sender
  const isGroup = sender !== null
  const messages = newMessages(chat).map((m) => {
    const a = analyzeText(m.raw, ctx.selfNames ?? [])
    return { text: clip(m.raw, 200), time: m.time, ...a }
  })
  const signal = messages.filter((m) => !m.kinds.includes('noise'))
  const top = signal.length > 0 ? signal.reduce((best, m) => (m.score > best.score ? m : best)) : null

  let score = top ? top.score : 0
  const reasons: string[] = []
  if (top) {
    for (const k of top.kinds) if (k !== 'noise' && k !== 'deadline') reasons.push(REASON_LABEL[k])
    if (top.due && top.kinds.includes('deadline')) reasons.push(`due ${DUE_LABEL[top.due]}`)
  }
  if (chat.unread > 0) score += Math.min(2, Math.log2(chat.unread + 1) / 2)
  // Group chatter with nothing aimed at the user should not outrank a person.
  if (!isGroup && chat.unread > 0) {
    score += 1.5
    reasons.push('direct chat')
  }
  if (isGroup && top && !top.kinds.includes('mention')) score -= 1
  // In a group, words about a meeting or money on their own are usually an
  // announcement or an ad (measured on the owner's WhatsApp: a job post with
  // "interview" and "80 Lakhs" ranked above real chats). Only an ask, a
  // question, urgency or a mention makes a group message the user's business.
  const groupNeedsYou = top?.kinds.some((k) => k === 'mention' || k === 'request' || k === 'question' || k === 'urgent') ?? false
  if (isGroup && !groupNeedsYou) score = Math.min(score, 2.5)
  const known = ctx.knownContacts?.[chat.name.toLowerCase()] ?? 0
  if (known > 0) {
    score += Math.min(2, 0.5 + known / 4)
    reasons.push('someone you message')
  }
  if (!top) score = Math.min(score, 1)

  const tier: BriefChat['tier'] = score >= 6 && top ? 'needs_you' : score >= 3 && top ? 'worth_a_look' : 'fyi'

  const n = chat.unread
  const lead = n > 0 ? `${n} new` : 'recent'
  const keyLines = [...signal].sort((a, b) => b.score - a.score).slice(0, 2)
  const gistBody =
    keyLines.length > 0
      ? keyLines.map((m) => `"${clip(m.text, 90)}"`).join(' · ')
      : messages.length > 0
        ? `latest: "${clip(messages[messages.length - 1].text, 90)}" (nothing that needs you)`
        : `latest: "${clip(previewSender(chat.preview).text, 90)}"`

  return {
    name: chat.name,
    unread: n,
    isGroup,
    source: chat.lines && chat.lines.length > 0 ? 'opened' : 'preview',
    score: Math.round(score * 10) / 10,
    tier,
    reasons,
    top: top ? { text: top.text, time: top.time, kinds: top.kinds, due: top.due, dueText: top.dueText, score: top.score } : null,
    gist: `${lead}: ${gistBody}`,
    waitingSince: waitingSince(chat)
  }
}

/** Every task-shaped incoming message across the chats, soonest first. */
export function extractTasks(chats: BriefChatInput[], ctx: BriefContext, max = 12): BriefTask[] {
  const tasks: Array<BriefTask & { score: number }> = []
  const seen = new Set<string>()
  for (const chat of chats) {
    for (const m of newMessages(chat)) {
      const a = analyzeText(m.raw, ctx.selfNames ?? [])
      if (!a.kinds.includes('request') && !(a.kinds.includes('deadline') && a.due !== null)) continue
      const task = asTask(m.raw)
      const key = `${chat.name.toLowerCase()}::${task.toLowerCase()}`
      if (!task || seen.has(key)) continue
      seen.add(key)
      tasks.push({ chat: chat.name, task, due: a.due, dueText: a.dueText, time: m.time, score: a.score })
    }
  }
  tasks.sort((a, b) => DUE_ORDER[a.due ?? 'none'] - DUE_ORDER[b.due ?? 'none'] || b.score - a.score)
  return tasks.slice(0, max).map(({ score: _score, ...t }) => t)
}

/** Build the whole brief. Chats with nothing new are left out. */
export function buildBrief(input: BriefChatInput[], ctx: BriefContext): BriefData {
  const withNews = input.filter((c) => c.unread > 0 || (c.seen?.some((s) => s.unread > 0) ?? false) || (c.lines?.length ?? 0) > 0)
  const chats = withNews.map((c) => analyzeChat(c, ctx)).sort((a, b) => b.score - a.score)
  return {
    generatedAt: ctx.now.toISOString(),
    chats,
    needsYou: chats.filter((c) => c.tier === 'needs_you'),
    tasks: extractTasks(withNews, ctx),
    updates: chats.filter((c) => c.tier === 'worth_a_look'),
    fyi: chats.filter((c) => c.tier === 'fyi'),
    totals: {
      chatsWithNews: chats.length,
      unreadMessages: withNews.reduce((sum, c) => sum + Math.max(0, c.unread), 0),
      opened: chats.filter((c) => c.source === 'opened').length
    }
  }
}

export type BriefFocus = 'all' | 'tasks' | 'important'

function ago(fromEpoch: number, now: Date): string {
  const mins = Math.max(0, Math.round((now.getTime() / 1000 - fromEpoch) / 60))
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m ? `${h} h ${m} min` : `${h} h`
}

function dueSuffix(due: DueWhen, dueText: string | null): string {
  if (!due) return ''
  return dueText ? ` (due ${DUE_LABEL[due]}: "${dueText}")` : ` (due ${DUE_LABEL[due]})`
}

/**
 * The brief as plain text, already in the order a person reads it. The model
 * relays this; the wording is deliberately plain so a small model can pass it
 * on without rewriting it into something that is not there.
 */
export function renderBrief(data: BriefData, focus: BriefFocus = 'all', now = new Date(data.generatedAt)): string {
  const out: string[] = []
  if (data.totals.chatsWithNews === 0) {
    return 'No unread WhatsApp chats right now.'
  }
  // Two chats can share a name (measured: two "Coding Club India : Coder"
  // groups). Say so, rather than printing two identical-looking lines.
  const nameCount = new Map<string, number>()
  for (const c of data.chats) nameCount.set(c.name.toLowerCase(), (nameCount.get(c.name.toLowerCase()) ?? 0) + 1)
  const label = (c: BriefChat): string => {
    const n = nameCount.get(c.name.toLowerCase()) ?? 1
    return n > 1 ? `${c.name} (one of ${n} chats with this name, ${c.unread} unread)` : c.name
  }
  out.push(
    `${data.totals.chatsWithNews} chat${data.totals.chatsWithNews === 1 ? '' : 's'} with new messages` +
      (data.totals.unreadMessages > 0 ? ` (${data.totals.unreadMessages} unread).` : '.')
  )

  if (focus !== 'tasks') {
    out.push('')
    if (data.needsYou.length === 0) {
      out.push('Needs you: nothing found that asks you for something.')
    } else {
      out.push(`Needs you (${data.needsYou.length}):`)
      for (const c of data.needsYou) {
        const t = c.top
        const wait = c.waitingSince ? `, waiting ${ago(c.waitingSince, now)}` : ''
        out.push(
          `- ${label(c)}: "${t ? clip(t.text, 160) : ''}"${t?.time ? ` [${t.time}]` : ''}` +
            ` (${c.reasons.join(', ')}${wait})`
        )
      }
    }
  }

  if (focus !== 'important') {
    out.push('')
    const today = data.tasks.filter((t) => t.due === 'now' || t.due === 'tonight' || t.due === 'today')
    const later = data.tasks.filter((t) => !today.includes(t))
    if (data.tasks.length === 0) {
      out.push('Pending tasks: none asked of you in the new messages.')
    } else {
      if (today.length > 0) {
        out.push(`Pending today (${today.length}):`)
        for (const t of today) out.push(`- ${t.task} (from ${t.chat}${t.time ? ` at ${t.time}` : ''})${dueSuffix(t.due, t.dueText)}`)
      }
      if (later.length > 0) {
        out.push(today.length > 0 ? 'Also asked of you:' : `Asked of you (${later.length}):`)
        for (const t of later) out.push(`- ${t.task} (from ${t.chat})${dueSuffix(t.due, t.dueText)}`)
      }
    }
  }

  if (focus === 'all' || focus === 'important') {
    if (data.updates.length > 0) {
      out.push('')
      out.push('Worth a look:')
      for (const c of data.updates) out.push(`- ${label(c)} (${c.gist})`)
    }
    if (data.fyi.length > 0) {
      out.push('')
      const names = data.fyi.slice(0, 6).map((c) => `${c.name}${c.unread > 0 ? ` (${c.unread})` : ''}`)
      // (duplicates read fine here: each carries its own unread count)
      out.push(
        `Low priority: ${names.join(', ')}${data.fyi.length > 6 ? ` and ${data.fyi.length - 6} more` : ''}` +
          ' (no requests, questions or deadlines found).'
      )
    }
  }
  return out.join('\n')
}

/** Key points of one conversation, for "summarise my chat with X". */
export interface ChatDigest {
  messages: number
  questions: string[]
  asks: string[]
  dates: string[]
  money: string[]
  latest: string | null
}

export function digestConversation(lines: string[], selfNames: readonly string[] = []): ChatDigest {
  const digest: ChatDigest = { messages: 0, questions: [], asks: [], dates: [], money: [], latest: null }
  for (const line of lines) {
    const { text } = splitStamp(line)
    if (!text.trim()) continue
    digest.messages++
    const a = analyzeText(text, selfNames)
    if (a.kinds.includes('noise')) continue
    const short = clip(text, 140)
    if (a.kinds.includes('request')) digest.asks.push(short)
    else if (a.kinds.includes('question')) digest.questions.push(short)
    if (a.due && a.dueText) digest.dates.push(`${a.dueText}: ${clip(text, 100)}`)
    if (a.kinds.includes('money')) digest.money.push(short)
  }
  const last = [...lines].reverse().find((l) => splitStamp(l).text.trim())
  digest.latest = last ? clip(splitStamp(last).text, 160) : null
  const cap = (xs: string[]): string[] => xs.slice(-6)
  return { ...digest, questions: cap(digest.questions), asks: cap(digest.asks), dates: cap(digest.dates), money: cap(digest.money) }
}

export function renderDigest(chat: string, d: ChatDigest): string {
  const out = [`${chat}: ${d.messages} message${d.messages === 1 ? '' : 's'} in view.`]
  const section = (title: string, xs: string[]): void => {
    if (xs.length === 0) return
    out.push(`${title}:`)
    for (const x of xs) out.push(`- ${x}`)
  }
  section('Asks', d.asks)
  section('Questions', d.questions)
  section('Dates and times', d.dates)
  section('Money', d.money)
  if (d.latest) out.push(`Latest: "${d.latest}"`)
  return out.join('\n')
}
