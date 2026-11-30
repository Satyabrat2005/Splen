import { describe, it, expect } from 'vitest'
import {
  analyzeText,
  analyzeChat,
  asTask,
  buildBrief,
  digestConversation,
  extractTasks,
  previewSender,
  renderBrief,
  renderDigest,
  splitStamp,
  type BriefChatInput
} from './whatsappBrief'

const NOW = new Date('2026-11-30T18:00:00')
const ctx = { now: NOW, selfNames: ['Satyabrat'] }

describe('analyzeText', () => {
  it('finds a request with a deadline today', () => {
    const a = analyzeText('Can you send the invoice by 5pm?')
    expect(a.kinds).toEqual(expect.arrayContaining(['request', 'question', 'deadline']))
    expect(a.due).toBe('today')
    expect(a.dueText).toMatch(/5pm/)
  })

  it('reads Hinglish asks and dates', () => {
    const a = analyzeText('kal tak report bhej dena yaar')
    expect(a.kinds).toEqual(expect.arrayContaining(['request', 'deadline']))
    expect(a.due).toBe('tomorrow')
    expect(analyzeText('jaldi call karo').kinds).toEqual(expect.arrayContaining(['urgent', 'request']))
    expect(analyzeText('meeting kab hai?').kinds).toEqual(expect.arrayContaining(['question', 'meeting']))
  })

  it('treats small talk, media, promos and OTPs as noise', () => {
    for (const t of ['Good morning 🌹', 'ok', 'Photo', 'Sticker', 'Flat 50% off today only, shop now', 'Your OTP is 123456']) {
      expect(analyzeText(t).kinds, t).toEqual(['noise'])
    }
  })

  it('does not call a bare date a deadline', () => {
    const a = analyzeText('see you tomorrow then')
    expect(a.kinds).not.toContain('deadline')
    expect(a.due).toBe('tomorrow')
  })

  it('spots an @mention of the user and money', () => {
    expect(analyzeText('@Satyabrat check this', ['Satyabrat']).kinds).toContain('mention')
    expect(analyzeText('Satyabrat bhai paid ₹500 via UPI', ['Satyabrat']).kinds).toEqual(expect.arrayContaining(['mention', 'money']))
    expect(analyzeText('Satyabrat check this', ['Sa']).kinds).not.toContain('mention')
  })

  it('ranks urgent asks above plain chatter', () => {
    expect(analyzeText('urgent: call me now').score).toBeGreaterThan(analyzeText('we went to the beach').score)
  })
})

describe('helpers', () => {
  it('splits the [hh:mm] stamp', () => {
    expect(splitStamp('[21:04] hello')).toEqual({ time: '21:04', text: 'hello' })
    expect(splitStamp('hello')).toEqual({ time: null, text: 'hello' })
  })

  it('reads a group sender from a preview but not a label', () => {
    expect(previewSender('Ravi: send it')).toEqual({ sender: 'Ravi', text: 'send it' })
    expect(previewSender('Note: bring keys').sender).toBeNull()
    expect(previewSender('see https://x.com').sender).toBeNull()
  })

  it('rewrites an ask as a task', () => {
    expect(asTask('Can you send the invoice by 5pm?')).toBe('Send the invoice by 5pm')
    expect(asTask('hey please share the deck')).toBe('Share the deck')
    expect(asTask('bhai report bhej do')).toBe('Report bhej do')
  })
})

describe('analyzeChat', () => {
  it('a direct ask from a person needs you; group chatter does not', () => {
    const ravi = analyzeChat({ name: 'Ravi', unread: 2, preview: 'Can you send the invoice by 5pm?' }, ctx)
    const group = analyzeChat({ name: 'College', unread: 215, preview: 'Amit: haha' }, ctx)
    expect(ravi.tier).toBe('needs_you')
    expect(ravi.reasons).toEqual(expect.arrayContaining(['asks you to do something', 'due today', 'direct chat']))
    expect(group.tier).toBe('fyi')
    expect(group.isGroup).toBe(true)
  })

  it('only analyses the last `unread` lines of an opened chat', () => {
    const chat = analyzeChat(
      {
        name: 'Mom',
        unread: 1,
        preview: 'ok',
        lines: ['[10:00] can you buy milk please', '[10:05] ok']
      },
      ctx
    )
    // The ask is an older line (maybe the user's own); only "ok" is new.
    expect(chat.top).toBeNull()
    expect(chat.tier).toBe('fyi')
    expect(chat.source).toBe('opened')
  })

  it('counts how long someone has been waiting from the background log', () => {
    const at = NOW.getTime() / 1000
    const chat = analyzeChat(
      {
        name: 'Priya',
        unread: 2,
        preview: 'are you coming?',
        seen: [
          { text: 'thanks!', at: at - 7200, unread: 0 },
          { text: 'hey', at: at - 5400, unread: 1 },
          { text: 'are you coming?', at: at - 600, unread: 2 }
        ]
      },
      ctx
    )
    expect(chat.waitingSince).toBe(at - 5400)
  })

  it('keeps group announcements and ads out of "worth a look" (measured case)', () => {
    const ad = analyzeChat(
      { name: 'Coding Club India : Coder', unread: 56, preview: '~coding club india: Google SDE-III Job Software Developer Role Interview Experience Package: 80 Lakhs' },
      ctx
    )
    expect(ad.isGroup).toBe(true)
    expect(ad.tier).toBe('fyi')
    const ask = analyzeChat({ name: 'Team', unread: 3, preview: 'Ravi: can you join the meeting at 4?' }, ctx)
    expect(ask.tier).not.toBe('fyi')
  })

  it('marks two chats that share a name', () => {
    const out = renderBrief(
      buildBrief(
        [
          { name: 'Club', unread: 2, preview: 'Amit: can you share the notes?' },
          { name: 'Club', unread: 5, preview: 'Ravi: can you share the deck?' }
        ],
        ctx
      )
    )
    expect(out).toMatch(/Club \(one of 2 chats with this name, 5 unread\)/)
  })

  it('boosts people the user actually messages', () => {
    const base = { name: 'Arjun', unread: 1, preview: 'what time?' }
    const plain = analyzeChat(base, ctx)
    const known = analyzeChat(base, { ...ctx, knownContacts: { arjun: 6 } })
    expect(known.score).toBeGreaterThan(plain.score)
    expect(known.reasons).toContain('someone you message')
  })
})

describe('buildBrief / renderBrief', () => {
  const chats: BriefChatInput[] = [
    { name: 'College', unread: 215, preview: 'Amit: 😂😂' },
    { name: 'Ravi', unread: 2, preview: 'Can you send the invoice by 5pm?' },
    { name: 'Family', unread: 23, preview: 'Mom: dinner at 8 tonight, who is coming?' },
    { name: 'Offers', unread: 4, preview: 'Flat 50% off, shop now' },
    { name: 'Old', unread: 0, preview: 'ok' }
  ]

  it('sorts, tiers and pulls tasks', () => {
    const brief = buildBrief(chats, ctx)
    expect(brief.totals.chatsWithNews).toBe(4)
    expect(brief.chats[0].name).toBe('Ravi')
    expect(brief.needsYou.map((c) => c.name)).toContain('Ravi')
    expect(brief.tasks[0]).toMatchObject({ chat: 'Ravi', task: 'Send the invoice by 5pm', due: 'today' })
    expect(brief.fyi.map((c) => c.name)).toEqual(expect.arrayContaining(['College', 'Offers']))
  })

  it('renders plain sections and respects the focus', () => {
    const brief = buildBrief(chats, ctx)
    const all = renderBrief(brief, 'all')
    expect(all).toMatch(/Needs you \(\d\):/)
    expect(all).toMatch(/Pending today/)
    expect(all).toMatch(/Low priority: .*College/)
    const tasks = renderBrief(brief, 'tasks')
    expect(tasks).not.toMatch(/Needs you/)
    expect(tasks).toMatch(/Send the invoice by 5pm/)
    const imp = renderBrief(brief, 'important')
    expect(imp).not.toMatch(/Pending today/)
  })

  it('says so when nothing is unread', () => {
    expect(renderBrief(buildBrief([{ name: 'A', unread: 0, preview: 'ok' }], ctx))).toBe('No unread WhatsApp chats right now.')
  })

  it('caps and orders tasks soonest first', () => {
    const tasks = extractTasks(
      [
        { name: 'A', unread: 1, preview: 'send the deck tomorrow please' },
        { name: 'B', unread: 1, preview: 'call me asap' }
      ],
      ctx
    )
    expect(tasks.map((t) => t.chat)).toEqual(['B', 'A'])
  })
})

describe('digestConversation', () => {
  it('collects asks, questions, dates and money', () => {
    const d = digestConversation([
      '[09:00] hi',
      '[09:01] can you share the deck by friday?',
      '[09:02] where is the venue?',
      '[09:03] paid ₹2000 advance',
      '[09:04] see you'
    ])
    expect(d.messages).toBe(5)
    expect(d.asks).toHaveLength(1)
    expect(d.questions).toEqual(['where is the venue?'])
    expect(d.money).toHaveLength(1)
    expect(d.dates[0]).toMatch(/friday/)
    expect(d.latest).toBe('see you')
    expect(renderDigest('Team', d)).toMatch(/^Team: 5 messages in view\./)
  })
})
