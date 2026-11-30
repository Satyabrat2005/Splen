/**
 * whatsappJournal — a quiet log of what arrives on WhatsApp while Splen is
 * open, so "what did I miss?" works after hours of other work.
 *
 * HOW IT READS. Every couple of minutes it reads WhatsApp's chat list through
 * UI Automation 3: chat names, WhatsApp's own unread counts and the preview
 * line. It does not bring WhatsApp to the front, does not type, and does not
 * open any chat, so nothing is marked read and the person's work is not
 * interrupted. When WhatsApp is not running (or the list cannot be read) a
 * tick does nothing.
 *
 * WHAT IT KEEPS. Only incoming news: a row is written when a chat's unread
 * count goes up or its preview changes while it is unread. A preview that
 * changes with no unread messages is the user's own reply or a search result
 * on screen, not news, so it only updates the snapshot. When a chat goes from
 * unread to read, one row with unread 0 marks the end of that wait, so the
 * brief can say how long someone has been waiting.
 *
 * LIMITS, said plainly. A preview is the latest message only: five messages
 * between two ticks leave one row (the unread count still says five). The
 * brief opens the top chats when the user asks, for the full text.
 *
 * Side effects are injected; whatsappJournal.test.ts drives it with fakes.
 */

export interface JournalChatRow {
  name: string
  unread: number
  preview: string
}

export interface JournalEntry {
  chat: string
  text: string
  unread: number
  seen_at: number
}

export interface JournalDeps {
  /** Read the chat list without focusing WhatsApp. Null when it cannot be read. */
  peek(): Promise<JournalChatRow[] | null>
  append(entries: JournalEntry[]): void
  pruneBefore(epochSeconds: number): void
  enabled(): boolean
  now(): number
  log?(msg: string): void
}

export const JOURNAL_INTERVAL_MS = 2 * 60_000
export const JOURNAL_KEEP_SECONDS = 7 * 24 * 3600
export const JOURNAL_SETTING_KEY = 'whatsapp_journal_enabled'
const MAX_TEXT = 300

export class WhatsAppJournal {
  private last = new Map<string, { preview: string; unread: number }>()
  private baselined = false
  private timer: ReturnType<typeof setInterval> | null = null
  private running = false
  private lastPrune = 0

  constructor(private deps: JournalDeps) {}

  /** One read. Returns how many rows were written. Never throws. */
  async tick(): Promise<number> {
    if (this.running || !this.deps.enabled()) return 0
    this.running = true
    try {
      const rows = await this.deps.peek()
      if (!rows || rows.length === 0) return 0
      const now = this.deps.now()
      const entries: JournalEntry[] = []
      for (const row of rows) {
        const key = row.name.trim().toLowerCase()
        if (!key) continue
        const preview = row.preview.trim().slice(0, MAX_TEXT)
        const prev = this.last.get(key)
        this.last.set(key, { preview, unread: row.unread })
        const entry = { chat: row.name.trim(), text: preview, unread: row.unread, seen_at: now }
        if (!this.baselined || !prev) {
          // First sight: whatever is already unread is waiting on the user.
          if (row.unread > 0) entries.push(entry)
          continue
        }
        if (row.unread > prev.unread || (row.unread > 0 && preview !== prev.preview)) entries.push(entry)
        else if (row.unread === 0 && prev.unread > 0) entries.push(entry)
      }
      this.baselined = true
      if (entries.length > 0) this.deps.append(entries)
      if (now - this.lastPrune > 3600) {
        this.lastPrune = now
        this.deps.pruneBefore(now - JOURNAL_KEEP_SECONDS)
      }
      return entries.length
    } catch (err) {
      this.deps.log?.(`tick failed: ${err instanceof Error ? err.message : String(err)}`)
      return 0
    } finally {
      this.running = false
    }
  }

  start(intervalMs = JOURNAL_INTERVAL_MS): void {
    if (this.timer) return
    void this.tick()
    this.timer = setInterval(() => void this.tick(), intervalMs)
    // Never keep the process alive just for the log.
    ;(this.timer as { unref?: () => void }).unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  get isRunning(): boolean {
    return this.timer !== null
  }
}

/**
 * Group log rows by chat for the brief, keeping chat names as WhatsApp shows
 * them (latest spelling wins).
 */
export function groupJournal(rows: JournalEntry[]): Map<string, { name: string; seen: Array<{ text: string; at: number; unread: number }> }> {
  const out = new Map<string, { name: string; seen: Array<{ text: string; at: number; unread: number }> }>()
  for (const r of rows) {
    const key = r.chat.toLowerCase()
    const slot = out.get(key) ?? { name: r.chat, seen: [] }
    slot.name = r.chat
    slot.seen.push({ text: r.text, at: r.seen_at, unread: r.unread })
    out.set(key, slot)
  }
  return out
}
