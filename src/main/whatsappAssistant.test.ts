import { describe, it, expect, vi } from 'vitest'
import {
  whatsappCatchUp,
  forwardWhatsAppMessage,
  mergeInputs,
  parseTargets,
  resolveSince,
  MAX_FORWARD_TARGETS,
  type CatchUpDeps
} from './whatsappAssistant'
import { parseCatchUpIntent, redirectCatchUpToolCall, asksAboutWhatsAppOnly } from './whatsappIntent'
import { selectToolGroups } from './toolGroups'

const NOW = new Date('2026-11-30T18:00:00')
const NOW_S = Math.floor(NOW.getTime() / 1000)

function deps(over: Partial<CatchUpDeps> = {}): CatchUpDeps & { state: { opened: string[]; last: number | null } } {
  const state = { opened: [] as string[], last: null as number | null }
  const d: CatchUpDeps = {
    listChats: async () => ({
      rows: [
        { name: 'Ravi', unread: 2, preview: 'Can you send the invoice by 5pm?' },
        { name: 'College', unread: 215, preview: 'Amit: 😂' },
        { name: 'Family', unread: 3, preview: 'Mom: dinner at 8 tonight, who is coming?' }
      ],
      focused: false,
      exactCounts: true
    }),
    readChat: async (name) => {
      state.opened.push(name)
      if (name === 'Ravi') return ['[13:00] hi', '[14:05] Can you send the invoice by 5pm?', '[14:06] urgent pls']
      if (name === 'Family') return ['[17:00] Mom: dinner at 8 tonight, who is coming?']
      return []
    },
    journalSince: () => [{ chat: 'Ravi', text: 'Can you send the invoice by 5pm?', unread: 1, seen_at: NOW_S - 3 * 3600 }],
    journalEnabled: () => true,
    lastCatchUpAt: () => state.last,
    setLastCatchUpAt: (at) => {
      state.last = at
    },
    selfNames: () => ['Satyabrat'],
    knownContacts: () => ({}),
    recordRead: vi.fn(),
    wrapUntrusted: (_s, body) => `<<${body}>>`,
    now: () => NOW,
    ...over
  }
  return Object.assign(d, { state })
}

describe('whatsappCatchUp', () => {
  it('ranks, opens only chats that need the user, and says what it opened', async () => {
    const d = deps()
    const r = await whatsappCatchUp({}, d)
    expect(r.ok).toBe(true)
    const out = r.output ?? ''
    expect(out).toMatch(/Needs you \(\d\):\n- Ravi:/)
    expect(out).toMatch(/Pending today/)
    expect(out).toMatch(/Send the invoice by 5pm/)
    expect(out).toMatch(/waiting 3 h/)
    expect(d.state.opened).toContain('Ravi')
    expect(d.state.opened).not.toContain('College')
    expect(out).toMatch(/Opened and read: .*Ravi.*WhatsApp now shows these as read/)
    expect(out).toMatch(/Background log: 1 new message/)
    expect(d.state.last).toBe(NOW_S)
  })

  it('opens nothing with read_chats 0 and says nothing was marked read', async () => {
    const d = deps()
    const r = await whatsappCatchUp({ read_chats: 0, focus: 'tasks' }, d)
    expect(d.state.opened).toEqual([])
    expect(r.output).toMatch(/nothing was marked read/)
    expect(r.output).not.toMatch(/Needs you/)
  })

  it('never reports an empty inbox when WhatsApp could not be read', async () => {
    const r = await whatsappCatchUp(
      {},
      deps({
        listChats: async () => {
          throw new Error('WhatsApp is not running')
        }
      })
    )
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/Do NOT say there are no new messages/)
  })

  it('summarises one chat when asked, and refuses to guess an unknown one', async () => {
    const ok = await whatsappCatchUp({ chat: 'Ravi' }, deps())
    expect(ok.output).toMatch(/Ravi: 3 messages in view/)
    expect(ok.output).toMatch(/Asks:/)
    const miss = await whatsappCatchUp({ chat: 'Nobody' }, deps())
    expect(miss.ok).toBe(false)
    expect(miss.error).toMatch(/not evidence the chat is empty/)
  })

  it('says when the log could not read WhatsApp (window closed to the background)', async () => {
    const never = await whatsappCatchUp({ read_chats: 0 }, deps({ journalLastReadAt: () => null }))
    expect(never.output).toMatch(/has not been able to read WhatsApp yet/)
    const stale = await whatsappCatchUp({ read_chats: 0 }, deps({ journalLastReadAt: () => NOW_S - 3600 }))
    expect(stale.output).toMatch(/last read WhatsApp at \d\d:\d\d/)
    const fresh = await whatsappCatchUp({ read_chats: 0 }, deps({ journalLastReadAt: () => NOW_S - 60 }))
    expect(fresh.output).not.toMatch(/last read WhatsApp at/)
  })

  it('says when WhatsApp had to be brought up because it was minimised or closed', async () => {
    const r = await whatsappCatchUp(
      { read_chats: 0 },
      deps({ listChats: async () => ({ rows: [{ name: 'A', unread: 1, preview: 'call me' }], focused: true, exactCounts: true }) })
    )
    expect(r.output).toMatch(/brought to the front to read it/)
  })

  it('says when the background log is off', async () => {
    const r = await whatsappCatchUp({ read_chats: 0 }, deps({ journalEnabled: () => false }))
    expect(r.output).toMatch(/Background log is off/)
  })
})

describe('helpers', () => {
  it('keeps chats from the log that scrolled off the list, unless read since', () => {
    const inputs = mergeInputs(
      [{ name: 'A', unread: 1, preview: 'x' }],
      [
        { chat: 'B', text: 'call me', unread: 1, seen_at: 1 },
        { chat: 'C', text: 'hi', unread: 1, seen_at: 1 },
        { chat: 'C', text: 'hi', unread: 0, seen_at: 2 }
      ]
    )
    expect(inputs.map((i) => i.name)).toEqual(['A', 'B'])
  })

  it('resolves the window', () => {
    expect(resolveSince(undefined, NOW, null).label).toBe('today')
    expect(resolveSince('3', NOW, null)).toEqual({ from: NOW_S - 3 * 3600, label: 'the last 3 hours' })
    expect(resolveSince('last', NOW, NOW_S - 60).label).toMatch(/your last check/)
  })
})

describe('forwardWhatsAppMessage', () => {
  it('sends to each chat and reports each outcome', async () => {
    const send = vi.fn(async (a: Record<string, unknown>) =>
      a.contact === 'Family' ? { ok: false, error: 'An unsent draft is in that chat.' } : { ok: true, output: 'Sent.' }
    )
    const record = vi.fn()
    const r = await forwardWhatsAppMessage({ message: 'Meeting at 4', to: ['Team', 'Family', 'team'] }, send, record)
    expect(send).toHaveBeenCalledTimes(2)
    expect(r.ok).toBe(true)
    expect(r.output).toMatch(/Shared to 1 of 2/)
    expect(r.output).toMatch(/Family: NOT sent/)
    expect(r.output).toMatch(/Do not say it was shared with them/)
    expect(record).toHaveBeenCalledWith('Meeting at 4', expect.any(Array))
  })

  it('fails as a whole when nothing was sent', async () => {
    const r = await forwardWhatsAppMessage({ message: 'x', to: 'A' }, async () => ({ ok: false, error: 'no' }))
    expect(r.ok).toBe(false)
  })

  it('validates text and targets', async () => {
    const send = vi.fn()
    expect((await forwardWhatsAppMessage({ message: ' ', to: ['A'] }, send)).ok).toBe(false)
    expect((await forwardWhatsAppMessage({ message: 'x', to: [] }, send)).ok).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(parseTargets('Team, Family and Mom')).toEqual({ chats: ['Team', 'Family', 'Mom'] })
    const many = Array.from({ length: MAX_FORWARD_TARGETS + 1 }, (_, i) => `C${i}`)
    expect('error' in parseTargets(many)).toBe(true)
  })
})

describe('catch-up intent routing', () => {
  it('reads the owner’s own phrasings', () => {
    expect(parseCatchUpIntent('what is the update in whatsapp')).toEqual({ focus: 'all' })
    expect(parseCatchUpIntent('any pending task of today')).toEqual({ focus: 'tasks' })
    expect(parseCatchUpIntent('any imp message i am missing')).toEqual({ focus: 'important' })
    expect(parseCatchUpIntent('open spotify')).toBeNull()
    expect(asksAboutWhatsAppOnly('update on whatsapp')).toBe(true)
    expect(asksAboutWhatsAppOnly('whatsapp and gmail updates')).toBe(false)
  })

  it('swaps a WhatsApp inbox dump or open_app for the catch-up', () => {
    expect(
      redirectCatchUpToolCall({ tool: 'summarize_inbox', args: { channels: ['whatsapp'] } }, 'what is the update in whatsapp')
    ).toEqual({ tool: 'whatsapp_catch_up', args: { focus: 'all' } })
    expect(redirectCatchUpToolCall({ tool: 'open_app', args: { appName: 'WhatsApp' } }, 'any pending task on whatsapp')).toEqual({
      tool: 'whatsapp_catch_up',
      args: { focus: 'tasks' }
    })
    expect(
      redirectCatchUpToolCall({ tool: 'summarize_inbox', args: { contact: 'Ravi', channels: ['whatsapp'] } }, 'summarise my chat with Ravi on whatsapp')
    ).toEqual({ tool: 'whatsapp_catch_up', args: { chat: 'Ravi' } })
  })

  it('leaves cross-channel questions to the unified inbox', () => {
    expect(redirectCatchUpToolCall({ tool: 'summarize_inbox', args: {} }, 'what did I miss')).toBeNull()
    expect(redirectCatchUpToolCall({ tool: 'summarize_inbox', args: {} }, 'any updates on whatsapp and slack')).toBeNull()
    expect(redirectCatchUpToolCall({ tool: 'send_whatsapp_message', args: { contact: 'A', message: 'b' } }, 'update on whatsapp')).toBeNull()
  })

  it('loads the WhatsApp tools for catch-up questions that name no channel', () => {
    const groups = selectToolGroups('any pending task of today')
    expect(groups.has('whatsapp')).toBe(true)
    expect(selectToolGroups('any imp message i am missing').has('whatsapp')).toBe(true)
    expect(selectToolGroups('any pending emails in gmail').has('whatsapp')).toBe(false)
  })
})
