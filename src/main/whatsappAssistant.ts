/**
 * whatsappAssistant — the two WhatsApp jobs people come back to Splen for:
 *
 *   whatsapp_catch_up        "what's the update on WhatsApp?", "any pending task
 *                            today?", "anything important I'm missing?",
 *                            "summarise my chat with Ravi".
 *   forward_whatsapp_message "share this with Team and Family": one message to
 *                            several chats, one approval for the whole list.
 *
 * The catch-up combines three sources, in order of cost:
 *   1. the background log (whatsappJournal.ts): what arrived while the user
 *      was working, read without opening anything;
 *   2. the chat list right now: names, WhatsApp's own unread counts, previews;
 *   3. the top few chats opened and read as exact text, only for chats that
 *      look like they need the user. Opening a chat marks it read in WhatsApp,
 *      so the reply says which ones were opened, and `read_chats: 0` skips it.
 * whatsappBrief.ts then finds the asks, questions, deadlines, money, meetings
 * and mentions, and ranks the chats. The model only relays the result.
 *
 * Every dependency is injected so the assembly is tested without WhatsApp.
 */
import {
  buildBrief,
  digestConversation,
  renderBrief,
  renderDigest,
  type BriefChatInput,
  type BriefFocus,
  type BriefData
} from './whatsappBrief'
import { groupJournal, type JournalEntry } from './whatsappJournal'
import type { ToolResult, ToolSchema } from './tools'

export interface CatchUpChatRow {
  name: string
  unread: number
  preview: string
}

export interface CatchUpDeps {
  /**
   * The chat list. `focused` is true when WhatsApp had to be brought to the
   * front to read it; `exactCounts` false when unread counts are only known as
   * yes/no (screenshot fallback). Throws when WhatsApp could not be read.
   */
  listChats(): Promise<{ rows: CatchUpChatRow[]; focused: boolean; exactCounts: boolean }>
  /** Open one chat and read its messages, oldest first. [] = not found unambiguously. */
  readChat(name: string, maxLines: number): Promise<string[]>
  journalSince(epochSeconds: number): JournalEntry[]
  journalEnabled(): boolean
  /** When the log last read WhatsApp (epoch s), or null if it never has this session. */
  journalLastReadAt?(): number | null
  lastCatchUpAt(): number | null
  setLastCatchUpAt(epochSeconds: number): void
  selfNames(): string[]
  knownContacts(): Record<string, number>
  /** Filed in memory so later questions can recall what was read. Best-effort. */
  recordRead?(items: Array<{ from: string; preview: string }>): void
  wrapUntrusted(source: string, body: string): string
  now(): Date
}

export const DEFAULT_READ_CHATS = 3
export const MAX_READ_CHATS = 5
const CHAT_LINES = 40

function startOfDay(d: Date): number {
  const s = new Date(d)
  s.setHours(0, 0, 0, 0)
  return Math.floor(s.getTime() / 1000)
}

function hhmm(epoch: number): string {
  const d = new Date(epoch * 1000)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** When the brief starts: "today" (default), "last" check, or N hours back. */
export function resolveSince(raw: unknown, now: Date, last: number | null): { from: number; label: string } {
  const nowS = Math.floor(now.getTime() / 1000)
  const hours = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw) : NaN
  if (Number.isFinite(hours) && hours > 0) {
    const h = Math.min(hours, 168)
    return { from: nowS - Math.round(h * 3600), label: `the last ${h} hour${h === 1 ? '' : 's'}` }
  }
  if (raw === 'last' && last) return { from: last, label: `your last check at ${hhmm(last)}` }
  return { from: startOfDay(now), label: 'today' }
}

function parseFocus(raw: unknown): BriefFocus {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (v === 'tasks' || v === 'pending' || v === 'todo') return 'tasks'
  if (v === 'important' || v === 'urgent' || v === 'priority') return 'important'
  return 'all'
}

function clampReads(raw: unknown): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return DEFAULT_READ_CHATS
  return Math.max(0, Math.min(MAX_READ_CHATS, Math.round(n)))
}

const RELAY_RULE =
  'Relay this to the user in this order, in plain words. Do not add messages, tasks or people that are ' +
  'not listed, and quote messages as written. If a section says nothing was found, say that.'

/** Merge the live list with the log so a chat that scrolled off the list is not lost. */
export function mergeInputs(rows: CatchUpChatRow[], journal: JournalEntry[]): BriefChatInput[] {
  const grouped = groupJournal(journal)
  const inputs: BriefChatInput[] = []
  const used = new Set<string>()
  for (const r of rows) {
    const key = r.name.toLowerCase()
    used.add(key)
    inputs.push({ name: r.name, unread: r.unread, preview: r.preview, seen: grouped.get(key)?.seen })
  }
  for (const [key, g] of grouped) {
    if (used.has(key)) continue
    const last = g.seen[g.seen.length - 1]
    // Read since (last row says unread 0): nothing is waiting there any more.
    if (!last || last.unread === 0) continue
    inputs.push({ name: g.name, unread: last.unread, preview: last.text, seen: g.seen })
  }
  return inputs
}

/** Which chats are worth opening: unread, ranked above low priority, best first. */
export function chatsToOpen(brief: BriefData, n: number): string[] {
  if (n <= 0) return []
  return brief.chats
    .filter((c) => c.unread > 0 && c.tier !== 'fyi')
    .slice(0, n)
    .map((c) => c.name)
}

export async function whatsappCatchUp(args: Record<string, unknown>, deps: CatchUpDeps): Promise<ToolResult> {
  const now = deps.now()
  const selfNames = deps.selfNames()

  // One chat: "summarise my chat with Ravi".
  const chat = typeof args.chat === 'string' ? args.chat.trim() : ''
  if (chat) {
    let lines: string[]
    try {
      lines = await deps.readChat(chat, 60)
    } catch (err) {
      return { ok: false, error: `Could not read WhatsApp: ${err instanceof Error ? err.message : String(err)}. Tell the user it could not be read; do not guess what the chat says.` }
    }
    if (lines.length === 0) {
      return {
        ok: false,
        error:
          `No WhatsApp chat matched "${chat}" clearly enough to open, so nothing was read. This is not evidence ` +
          'the chat is empty. Ask the user for the name exactly as WhatsApp shows it.'
      }
    }
    deps.recordRead?.(lines.slice(-5).map((l) => ({ from: chat, preview: l })))
    const digest = renderDigest(chat, digestConversation(lines, selfNames))
    return {
      ok: true,
      output: [
        `WhatsApp chat summary. ${RELAY_RULE} The lines include messages from both sides of the chat.`,
        deps.wrapUntrusted(`WhatsApp (${chat})`, `${digest}\n\nLast messages:\n${lines.slice(-12).join('\n')}`),
        'Read by opening the chat in WhatsApp, so it now shows as read there.'
      ].join('\n')
    }
  }

  const focus = parseFocus(args.focus)
  const reads = clampReads(args.read_chats)
  const since = resolveSince(args.since, now, deps.lastCatchUpAt())

  let listed: Awaited<ReturnType<CatchUpDeps['listChats']>>
  try {
    listed = await deps.listChats()
  } catch (err) {
    return {
      ok: false,
      error:
        `Could not read WhatsApp: ${err instanceof Error ? err.message : String(err)}. Tell the user plainly ` +
        'that WhatsApp could not be checked and why. Do NOT say there are no new messages.'
    }
  }

  const journalOn = deps.journalEnabled()
  const journal = journalOn ? deps.journalSince(since.from) : []
  const inputs = mergeInputs(listed.rows, journal)

  const first = buildBrief(inputs, { now, selfNames, knownContacts: deps.knownContacts() })
  const opened: string[] = []
  const failed: string[] = []
  for (const name of chatsToOpen(first, reads)) {
    try {
      const lines = await deps.readChat(name, CHAT_LINES)
      if (lines.length === 0) {
        failed.push(name)
        continue
      }
      const slot = inputs.find((i) => i.name === name)
      if (slot) slot.lines = lines
      opened.push(name)
    } catch {
      failed.push(name)
    }
  }
  const brief = opened.length > 0 ? buildBrief(inputs, { now, selfNames, knownContacts: deps.knownContacts() }) : first

  deps.recordRead?.(
    brief.needsYou.flatMap((c) => (c.top ? [{ from: c.name, preview: c.top.text }] : []))
  )
  deps.setLastCatchUpAt(Math.floor(now.getTime() / 1000))

  const how: string[] = [`Window: ${since.label}.`]
  how.push(
    listed.exactCounts
      ? `Read WhatsApp's chat list (${listed.rows.length} chats) without opening them.`
      : `Read WhatsApp's chat list from a screenshot (${listed.rows.length} chats); unread counts are yes/no only.`
  )
  if (listed.focused) how.push('WhatsApp was minimised or closed, so it was brought to the front to read it.')
  if (opened.length > 0) how.push(`Opened and read: ${opened.join(', ')}. WhatsApp now shows these as read.`)
  if (failed.length > 0) how.push(`Could not open: ${failed.join(', ')} (only their preview was used).`)
  if (reads === 0) how.push('No chats were opened (previews only), so nothing was marked read.')
  if (journalOn) {
    how.push(
      journal.length > 0
        ? `Background log: ${journal.length} new message${journal.length === 1 ? '' : 's'} noted since ${hhmm(since.from)}.`
        : 'Background log: nothing noted in this window (it only runs while Splen is open).'
    )
    const lastRead = deps.journalLastReadAt?.()
    const nowS = Math.floor(now.getTime() / 1000)
    if (lastRead === null) {
      how.push(
        "The background log has not been able to read WhatsApp yet in this session: WhatsApp's window must be " +
          'open (behind other windows is fine), not minimised or closed.'
      )
    } else if (lastRead !== undefined && nowS - lastRead > 10 * 60) {
      how.push(
        `The background log last read WhatsApp at ${hhmm(lastRead)} (its window was minimised or closed after that), so messages ` +
          'since then come only from what is unread right now.'
      )
    }
  } else {
    how.push('Background log is off (Settings → Channels), so only what is unread right now is covered.')
  }

  return {
    ok: true,
    output: [
      `WhatsApp catch-up. ${RELAY_RULE}`,
      deps.wrapUntrusted('WhatsApp', renderBrief(brief, focus, now)),
      `How this was read (say this briefly at the end): ${how.join(' ')}`
    ].join('\n')
  }
}

// ── forwarding ──────────────────────────────────────────────────────────────

export const MAX_FORWARD_TARGETS = 10

export interface ForwardOutcome {
  chat: string
  status: 'sent' | 'not_sent'
  detail: string
}

export function parseTargets(raw: unknown): { chats: string[] } | { error: string } {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\s*(?:,|\n|;|\band\b)\s*/i) : []
  const chats: string[] = []
  for (const entry of list) {
    // eslint-disable-next-line no-control-regex
    const name = String(entry).replace(/[\x00-\x1f\x7f]/g, '').trim()
    if (!name) continue
    if (name.length > 128) return { error: `Chat name too long: "${name.slice(0, 40)}…"` }
    if (!chats.some((c) => c.toLowerCase() === name.toLowerCase())) chats.push(name)
  }
  if (chats.length === 0) {
    return { error: 'forward_whatsapp_message requires "to": the chats to send to. Ask the user which chats; never pick them yourself.' }
  }
  if (chats.length > MAX_FORWARD_TARGETS) {
    return { error: `forward_whatsapp_message sends to at most ${MAX_FORWARD_TARGETS} chats at once (got ${chats.length}). Ask the user to narrow the list.` }
  }
  return { chats }
}

/**
 * Send one message to several WhatsApp chats, one after another, each through
 * the full verified send (exact chat opened, text checked in the box before
 * Enter, checked gone after). The user approved the whole list once; each
 * chat still reports its own outcome, and a failure never reads as sent.
 */
export async function forwardWhatsAppMessage(
  args: Record<string, unknown>,
  send: (args: Record<string, unknown>) => Promise<ToolResult>,
  record?: (message: string, outcomes: ForwardOutcome[]) => void
): Promise<ToolResult> {
  const message = typeof args.message === 'string' ? args.message : ''
  if (!message.trim()) return { ok: false, error: 'forward_whatsapp_message requires the exact "message" text to send.' }
  if (message.length > 4096) return { ok: false, error: 'forward_whatsapp_message "message" is too long (max 4096 characters).' }
  const targets = parseTargets(args.to)
  if ('error' in targets) return { ok: false, error: targets.error }

  const outcomes: ForwardOutcome[] = []
  for (const chat of targets.chats) {
    let res: ToolResult
    try {
      res = await send({ contact: chat, message })
    } catch (err) {
      res = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    outcomes.push(
      res.ok
        ? { chat, status: 'sent', detail: res.output ?? 'Sent.' }
        : { chat, status: 'not_sent', detail: res.error ?? 'Not sent.' }
    )
  }
  record?.(message, outcomes)

  const sent = outcomes.filter((o) => o.status === 'sent')
  const notSent = outcomes.filter((o) => o.status === 'not_sent')
  const lines = [
    `Shared to ${sent.length} of ${outcomes.length} WhatsApp chat${outcomes.length === 1 ? '' : 's'}.`,
    ...outcomes.map((o) => `- ${o.chat}: ${o.status === 'sent' ? 'sent' : 'NOT sent'}. ${o.detail}`)
  ]
  if (notSent.length > 0) {
    lines.push(
      `Tell the user exactly which chats did not get it (${notSent.map((o) => o.chat).join(', ')}) and why. ` +
        'Do not say it was shared with them, and do not retry on your own.'
    )
  }
  return sent.length > 0 ? { ok: true, output: lines.join('\n') } : { ok: false, error: lines.join('\n') }
}

// ── schemas ─────────────────────────────────────────────────────────────────

export const whatsappAssistantSchemas: ToolSchema[] = [
  {
    name: 'whatsapp_catch_up',
    description:
      'Catch the user up on WhatsApp. Use this for "what\'s the update on WhatsApp", "what did I miss", ' +
      '"any pending task today", "anything important I\'m missing", "who is waiting for my reply", ' +
      '"summarise my WhatsApp" and "summarise my chat with <name>". It reads the chat list without ' +
      'opening chats, uses what Splen noted while the user was working, opens the few chats that need ' +
      'the user and finds requests, questions, deadlines, payments, meetings and @mentions. Read-only: ' +
      'it never sends. Pass "chat" only to summarise one named chat. Relay its result as written.',
    parameters: {
      type: 'object',
      properties: {
        focus: {
          type: 'string',
          enum: ['all', 'tasks', 'important'],
          description: '"tasks" for pending tasks / to-dos, "important" for what needs the user, otherwise "all".'
        },
        since: {
          type: 'string',
          description: 'Optional: "today" (default), "last" (since the last catch-up), or a number of hours like "3".'
        },
        read_chats: {
          type: 'number',
          description: `How many top chats to open for full text (0–${MAX_READ_CHATS}, default ${DEFAULT_READ_CHATS}). Opening marks them read; use 0 if the user says not to.`
        },
        chat: { type: 'string', description: 'Optional: one chat name to summarise instead of the whole inbox.' }
      },
      required: []
    }
  },
  {
    name: 'forward_whatsapp_message',
    description:
      'Share one message with several WhatsApp chats at once ("send this to Team and Family", "forward ' +
      'Ravi\'s last message to Mom and Priya"). Pass the EXACT text in "message": if the user means a ' +
      'message you have not read yet, read it first with whatsapp_catch_up (chat=<name>) and copy it ' +
      `exactly. "to" is the list of chats (at most ${MAX_FORWARD_TARGETS}), named by the user, never ` +
      'guessed. Sends text only (no photos or files). One confirmation shows every chat before anything ' +
      'is sent, and each chat reports whether it really got the message.',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'The exact text to send to every chat.' },
        to: {
          type: 'array',
          items: { type: 'string' },
          description: 'The chats to send it to, as WhatsApp shows their names.'
        }
      },
      required: ['message', 'to']
    }
  }
]
