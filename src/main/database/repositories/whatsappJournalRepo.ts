/**
 * whatsappJournalRepo.ts — the local WhatsApp log (see whatsappJournal.ts).
 *
 * One row per change the chat list showed: which chat, its latest preview,
 * WhatsApp's unread count at that moment, and when Splen saw it. Kept for a
 * week, cleared with the other personal tables.
 */
import { getDb } from '../init'

export interface WhatsAppJournalRow {
  id: number
  chat: string
  text: string
  unread: number
  seen_at: number
}

export type WhatsAppJournalInput = Omit<WhatsAppJournalRow, 'id'>

/** Most rows one read returns, so a week of a busy group cannot flood a prompt. */
export const MAX_JOURNAL_READ = 2000

export function append(rows: WhatsAppJournalInput[]): number {
  if (rows.length === 0) return 0
  const db = getDb()
  const stmt = db.prepare('INSERT INTO whatsapp_journal (chat, text, unread, seen_at) VALUES (?, ?, ?, ?)')
  db.transaction(() => {
    for (const r of rows) stmt.run(r.chat, r.text, r.unread, r.seen_at)
  })()
  return rows.length
}

/** Rows seen at or after `epochSeconds`, oldest first. */
export function since(epochSeconds: number, limit = MAX_JOURNAL_READ): WhatsAppJournalRow[] {
  return getDb()
    .prepare('SELECT * FROM (SELECT * FROM whatsapp_journal WHERE seen_at >= ? ORDER BY seen_at DESC, id DESC LIMIT ?) ORDER BY seen_at ASC, id ASC')
    .all(epochSeconds, limit) as WhatsAppJournalRow[]
}

export function pruneBefore(epochSeconds: number): number {
  const res = getDb().prepare('DELETE FROM whatsapp_journal WHERE seen_at < ?').run(epochSeconds) as { changes?: number }
  return res.changes ?? 0
}

export function clear(): number {
  const res = getDb().prepare('DELETE FROM whatsapp_journal').run() as { changes?: number }
  return res.changes ?? 0
}

export function count(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM whatsapp_journal').get() as { n: number } | undefined
  return row?.n ?? 0
}
