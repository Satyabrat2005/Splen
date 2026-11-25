/**
 * What the unified inbox tells the model about a Telegram or Gmail read that came
 * back thin. Both used to return status "ok" with no detail, which the model
 * relayed as "your Telegram / inbox is empty":
 *
 *   - Telegram reads the BOT's queue, never the user's own chats, so "nothing"
 *     there says nothing about their Telegram.
 *   - Gmail could list matches and then fail to open some of them; the rest of
 *     the view was silently partial.
 *
 * The channel modules are mocked (not node:https): the seam under test is
 * inboxSummary's default reader.
 */
import { describe, it, expect, vi } from 'vitest'

const stub = vi.hoisted(() => ({
  telegram: {} as Record<string, unknown>,
  gmail: {} as Record<string, unknown>
}))

vi.mock('./database/init', () => ({ getDb: () => null, initDb: () => null }))
vi.mock('./telegram', () => ({
  isTelegramConnected: () => true,
  readTelegramInbox: async () => stub.telegram
}))
vi.mock('./gmail', () => ({
  isGmailConnected: () => true,
  findEmailThread: async () => stub.gmail,
  sendGmailMessage: async () => ({ ok: true })
}))

import { defaultInboxDeps, TELEGRAM_SCOPE_NOTE } from './inboxSummary'

const deps = defaultInboxDeps({
  readChat: async () => ({ fullText: '', recentContext: [] }),
  unreadSenders: async () => []
})

describe('Telegram read detail', () => {
  it('says an empty read is the bot, not the user’s Telegram', async () => {
    stub.telegram = { ok: true, messages: [] }
    const read = await deps.telegram({ limit: 10 })
    expect(read.status).toBe('ok')
    expect(read.detail).toMatch(/Nobody has messaged your Telegram bot/)
    expect(read.detail).toContain(TELEGRAM_SCOPE_NOTE)
    expect(read.detail).toMatch(/NOT their personal Telegram chats/)
  })

  it('still states the scope when there are messages', async () => {
    stub.telegram = {
      ok: true,
      messages: [{ chatId: '42', chatLabel: 'Me', sender: 'Me', text: 'hi', at: '2026-11-25 10:00' }]
    }
    const read = await deps.telegram({ limit: 10 })
    expect(read.status === 'ok' && read.items).toHaveLength(1)
    expect(read.detail).not.toMatch(/Nobody has messaged/)
    expect(read.detail).toContain(TELEGRAM_SCOPE_NOTE)
  })

  it('reports a failed read as an error, never as an empty ok', async () => {
    stub.telegram = { ok: false, error: 'read_telegram_messages failed (HTTP 401): Unauthorized.' }
    const read = await deps.telegram({ limit: 10 })
    expect(read.status).toBe('error')
    expect(read.detail).toMatch(/401/)
  })
})

describe('Gmail read detail', () => {
  const candidate = {
    threadId: 't1',
    messageId: 'm1',
    subject: 'Hello',
    to: 'me@x.com',
    date: 'Tue, 24 Nov 2026 10:00:00 +0000',
    from: 'Ashu <ashu@acme.com>',
    snippet: 'see you'
  }

  it('flags a partial read when some messages could not be opened', async () => {
    stub.gmail = { ok: true, candidates: [candidate], skipped: 2 }
    const read = await deps.gmail({ limit: 10 })
    expect(read.status).toBe('ok')
    expect(read.detail).toMatch(/2 matching message\(s\) could not be opened/)
    expect(read.detail).toMatch(/not evidence they are empty/)
  })

  it('reports an auth failure as an error with the reconnect instruction intact', async () => {
    stub.gmail = { ok: false, error: 'find_email_thread failed: Gmail access has expired or was revoked. Reconnect Gmail' }
    const read = await deps.gmail({ limit: 10 })
    expect(read.status).toBe('error')
    expect(read.detail).toMatch(/Reconnect Gmail/)
  })
})
