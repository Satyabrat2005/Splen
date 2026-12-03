/**
 * whatsappJournalService — starts the WhatsApp log (whatsappJournal.ts) with
 * its real side effects: the no-focus chat-list read, the local database and
 * the Settings switch. Windows only (the read is UI Automation 3).
 *
 * Turning the switch off stops new rows AND deletes the log already kept, so
 * "off" means nothing is stored.
 */
import { database } from './database'
import { peekWhatsAppChatRows } from './tools'
import { WhatsAppJournal, JOURNAL_SETTING_KEY } from './whatsappJournal'
import { markJournalRead } from './whatsappJournalState'

let journal: WhatsAppJournal | null = null
let clearedWhileOff = false

function enabled(): boolean {
  try {
    const on = database.settings.getSetting(JOURNAL_SETTING_KEY) !== false
    if (on) {
      clearedWhileOff = false
      return true
    }
    if (!clearedWhileOff) {
      clearedWhileOff = true
      database.whatsappJournal.clear()
    }
    return false
  } catch {
    return false
  }
}

export function startWhatsAppJournal(): void {
  if (process.platform !== 'win32' || journal) return
  journal = new WhatsAppJournal({
    peek: async () => {
      const rows = await peekWhatsAppChatRows()
      if (rows) markJournalRead(Math.floor(Date.now() / 1000))
      return rows
    },
    append: (entries) => {
      database.whatsappJournal.append(entries)
    },
    pruneBefore: (at) => {
      database.whatsappJournal.pruneBefore(at)
    },
    enabled,
    now: () => Math.floor(Date.now() / 1000),
    log: (msg) => console.warn('[whatsapp-journal]', msg)
  })
  journal.start()
}

export function stopWhatsAppJournal(): void {
  journal?.stop()
  journal = null
}
