import { describe, it, expect, vi } from 'vitest'
import { WhatsAppJournal, groupJournal, type JournalChatRow, type JournalDeps, type JournalEntry } from './whatsappJournal'

function harness(frames: Array<JournalChatRow[] | null>, enabled = true) {
  const written: JournalEntry[] = []
  let t = 1_000_000
  let i = 0
  const deps: JournalDeps = {
    peek: async () => frames[Math.min(i++, frames.length - 1)],
    append: (e) => written.push(...e),
    pruneBefore: vi.fn(),
    enabled: () => enabled,
    now: () => (t += 120)
  }
  return { journal: new WhatsAppJournal(deps), written, deps }
}

describe('WhatsAppJournal', () => {
  it('logs what is already unread on the first read, and nothing else', async () => {
    const { journal, written } = harness([
      [
        { name: 'Ravi', unread: 2, preview: 'send the invoice' },
        { name: 'Old', unread: 0, preview: 'ok' }
      ]
    ])
    expect(await journal.tick()).toBe(1)
    expect(written[0]).toMatchObject({ chat: 'Ravi', unread: 2, text: 'send the invoice' })
  })

  it('logs new incoming messages, not the user’s own replies or search results', async () => {
    const { journal, written } = harness([
      [{ name: 'Ravi', unread: 0, preview: 'ok' }],
      [{ name: 'Ravi', unread: 1, preview: 'are you there?' }],
      [{ name: 'Ravi', unread: 2, preview: 'call me' }],
      [{ name: 'Ravi', unread: 0, preview: 'sure, calling' }],
      [{ name: 'Ravi', unread: 0, preview: 'a search result line' }]
    ])
    for (let k = 0; k < 5; k++) await journal.tick()
    expect(written.map((w) => [w.text, w.unread])).toEqual([
      ['are you there?', 1],
      ['call me', 2],
      // read: one row with unread 0 closes the wait
      ['sure, calling', 0]
    ])
  })

  it('logs a chat that newly appears with unread messages', async () => {
    const { journal, written } = harness([
      [{ name: 'A', unread: 0, preview: 'x' }],
      [
        { name: 'B', unread: 3, preview: 'meeting at 5?' },
        { name: 'A', unread: 0, preview: 'x' }
      ]
    ])
    await journal.tick()
    await journal.tick()
    expect(written.map((w) => w.chat)).toEqual(['B'])
  })

  it('does nothing when switched off or WhatsApp cannot be read', async () => {
    const off = harness([[{ name: 'A', unread: 1, preview: 'hi' }]], false)
    expect(await off.journal.tick()).toBe(0)
    const none = harness([null])
    expect(await none.journal.tick()).toBe(0)
    expect(none.written).toEqual([])
  })

  it('never throws out of a tick', async () => {
    const deps: JournalDeps = {
      peek: async () => {
        throw new Error('boom')
      },
      append: () => {},
      pruneBefore: () => {},
      enabled: () => true,
      now: () => 1
    }
    await expect(new WhatsAppJournal(deps).tick()).resolves.toBe(0)
  })

  it('prunes old rows at most hourly', async () => {
    const h = harness([[{ name: 'A', unread: 0, preview: 'x' }]])
    await h.journal.tick()
    await h.journal.tick()
    expect(h.deps.pruneBefore).toHaveBeenCalledTimes(1)
  })
})

describe('groupJournal', () => {
  it('groups by chat, case-insensitively, oldest first', () => {
    const g = groupJournal([
      { chat: 'ravi', text: 'a', unread: 1, seen_at: 1 },
      { chat: 'Ravi', text: 'b', unread: 2, seen_at: 2 }
    ])
    expect(g.get('ravi')).toEqual({
      name: 'Ravi',
      seen: [
        { text: 'a', at: 1, unread: 1 },
        { text: 'b', at: 2, unread: 2 }
      ]
    })
  })
})
