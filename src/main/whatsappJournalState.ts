/**
 * When the WhatsApp log last managed to read the chat list. Kept in its own
 * module so the catch-up (tools.ts) can ask without importing the service,
 * which imports tools.ts.
 *
 * Measured on the owner's PC (2026-11-30): with WhatsApp's window closed to
 * the background (process running, no window), UI Automation reads nothing,
 * so the log silently misses everything until the window is opened again.
 * The catch-up uses this to say so instead of implying full coverage.
 */
let lastReadAt: number | null = null

export function markJournalRead(epochSeconds: number): void {
  lastReadAt = epochSeconds
}

export function journalLastReadAt(): number | null {
  return lastReadAt
}
