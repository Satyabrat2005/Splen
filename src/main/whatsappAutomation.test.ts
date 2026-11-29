/**
 * whatsappAutomation.test.ts — the verified open-chat / send flow, driven
 * against a SIMULATED WhatsApp (whatsappSim.testutil.ts). Nothing here touches
 * the real desktop, WhatsApp, or any account.
 */
import { describe, it, expect } from 'vitest'
import {
  classifyFocus,
  composerStillHolds,
  contactSearchVariants,
  headerIdentity,
  openWhatsAppChat,
  pickSearchResult,
  sendWhatsAppMessage,
  type WhatsAppUiProbe
} from './whatsappAutomation'
import { SimulatedWhatsApp } from './whatsappSim.testutil'

const T = { searchMs: 0, filterMs: 0, selectMs: 0 }
const CHATS = ['Ashu Kumar', 'Mom', 'Family', 'Study Group', 'Ravi', 'Ravi Office']

describe('sendWhatsAppMessage — contact', () => {
  it('opens the chat, confirms it, types and sends with one Enter', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    const r = await sendWhatsAppMessage(wa, 'Ashu Kumar', 'hi there', T)
    expect(r).toMatchObject({ status: 'sent', confirmed: true })
    expect(wa.sent).toEqual([{ to: 'Ashu Kumar', text: 'hi there' }])
  })

  it('composes a multi-line message with Shift+Enter and sends it once', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    const r = await sendWhatsAppMessage(wa, 'Mom', 'line one\nline two', T)
    expect(r.status).toBe('sent')
    expect(wa.sent).toEqual([{ to: 'Mom', text: 'line one\nline two' }])
  })

  it('opens via Enter-from-search when Down does nothing (the "searched but never opened" bug)', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.downWorks = false
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(r).toMatchObject({ status: 'sent', confirmed: true })
    expect(wa.sent).toEqual([{ to: 'Mom', text: 'running late' }])
  })
})

describe('sendWhatsAppMessage — group', () => {
  it('sends to a group exactly like a contact', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    const r = await sendWhatsAppMessage(wa, 'Study Group', 'meeting at 5', T)
    expect(r).toMatchObject({ status: 'sent', confirmed: true })
    expect(wa.sent).toEqual([{ to: 'Study Group', text: 'meeting at 5' }])
  })

  it('finds "Family group" by retrying the bare group name', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    const r = await sendWhatsAppMessage(wa, 'Family group', 'dinner at 8', T)
    expect(r.status).toBe('sent')
    expect(wa.sent).toEqual([{ to: 'Family', text: 'dinner at 8' }])
  })
})

describe('sendWhatsAppMessage — failures are loud, and nothing is sent', () => {
  it('not found: no chat matches → not_opened with a clear reason, nothing typed into a chat', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    const r = await sendWhatsAppMessage(wa, 'Zoya', 'hello', T)
    expect(r.status).toBe('not_opened')
    if (r.status === 'not_opened' && r.open.status === 'not_found') {
      expect(r.open.reason).toMatch(/didn't open any chat/)
    } else {
      throw new Error(`expected not_found, got ${JSON.stringify(r)}`)
    }
    expect(wa.sent).toEqual([])
    expect(wa.log).not.toContain('type:hello')
  })

  it('wrong chat: the header shows someone else → refuses to type or send', async () => {
    const wa = new SimulatedWhatsApp(['Ravi Office', 'Ravi'])
    // Search "Ravi" puts "Ravi Office" first; the user meant "Ravindra", whom
    // WhatsApp does not have, so the header never matches.
    const r = await sendWhatsAppMessage(wa, 'Ravindra Shah', 'ok', T)
    expect(r.status).toBe('not_opened')
    expect(wa.sent).toEqual([])
  })

  it('header names a different chat than requested → wrong_chat, no keystrokes into it', async () => {
    const wa = new SimulatedWhatsApp(['Ashu Kumar', 'Gym Group'])
    // WhatsApp's top hit is a different chat (e.g. matched on message text).
    wa.pinnedTop = 'Gym Group'
    const r = await sendWhatsAppMessage(wa, 'Ashu Kumar', 'see you', T)
    expect(r).toMatchObject({ status: 'not_opened', open: { status: 'wrong_chat', shown: 'Gym Group' } })
    expect(wa.sent).toEqual([])
    expect(wa.log).not.toContain('type:see you')
  })

  it('focus stolen by another window → stops with a reason, sends nothing', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.focusStolen = true
    const r = await sendWhatsAppMessage(wa, 'Mom', 'hi', T)
    expect(r.status).toBe('not_opened')
    if (r.status === 'not_opened' && r.open.status === 'not_found') expect(r.open.reason).toMatch(/lost keyboard focus/)
    expect(wa.sent).toEqual([])
  })

  it('Enter did not send (text still in the box) → not_sent, never "sent"', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.enterSends = false
    const r = await sendWhatsAppMessage(wa, 'Mom', 'hi mom', T)
    expect(r).toMatchObject({ status: 'not_sent' })
    if (r.status === 'not_sent') expect(r.reason).toMatch(/still in the message box/)
  })
})

describe('OCR unavailable (tesseract crashed in the packaged app)', () => {
  it('UI Automation alone opens, confirms and sends', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.ocr = false
    const r = await sendWhatsAppMessage(wa, 'Ashu Kumar', 'hi', T)
    expect(r).toMatchObject({ status: 'sent', confirmed: true })
    expect(wa.sent).toEqual([{ to: 'Ashu Kumar', text: 'hi' }])
  })

  it('no UI Automation AND no OCR: the keyboard path still opens and sends (reported unconfirmed)', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.ocr = false
    wa.uia = false
    const r = await sendWhatsAppMessage(wa, 'Mom', 'hi', T)
    expect(r).toMatchObject({ status: 'sent', confirmed: false })
    expect(wa.sent).toEqual([{ to: 'Mom', text: 'hi' }])
  })

  it('OCR alone (no UI Automation) confirms the chat from the header', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.uia = false
    const r = await openWhatsAppChat(wa, 'Mom', T)
    expect(r).toMatchObject({ status: 'opened', confidence: 'confirmed' })
  })
})

describe('pure helpers', () => {
  const probe = (over: Partial<WhatsAppUiProbe['focused']> & object, inWindow = true): WhatsAppUiProbe => ({
    windowFound: true,
    focusInWindow: inWindow,
    focused: { name: '', controlType: 'ControlType.Edit', automationId: '', className: '', value: null, ...over },
    header: []
  })

  it('classifyFocus tells the composer, search box, a list row and outside focus apart', () => {
    expect(classifyFocus(probe({ name: 'Type a message' }))).toBe('composer')
    expect(classifyFocus(probe({ name: 'Search input textbox' }))).toBe('search')
    expect(classifyFocus(probe({ name: 'Buscar un chat' }))).toBe('search')
    expect(classifyFocus(probe({ controlType: 'ControlType.ListItem', name: 'Mom' }))).toBe('list')
    expect(classifyFocus(probe({ name: 'Type a message' }, false))).toBe('outside')
    expect(classifyFocus(null)).toBe('unknown')
  })

  it('headerIdentity ignores WhatsApp chrome and never calls an empty header a mismatch', () => {
    expect(headerIdentity(['Video call', 'Search', 'online'], ['Mom']).identity).toBe('unknown')
    expect(headerIdentity(null, ['Mom']).identity).toBe('unknown')
    expect(headerIdentity(['Mom', 'click here for contact info'], ['Mom']).identity).toBe('match')
    expect(headerIdentity(['Ashu Kumar Verma'], ['Ashu Kumar']).identity).toBe('match')
    expect(headerIdentity(['Ravi Office'], ['Priya'])).toEqual({ identity: 'mismatch', shown: 'Ravi Office' })
  })

  it('contactSearchVariants drops a descriptive "group"/"the" only as a fallback', () => {
    expect(contactSearchVariants('Family group')).toEqual(['Family group', 'Family'])
    expect(contactSearchVariants('the Family group')).toEqual(['the Family group', 'Family group', 'Family'])
    expect(contactSearchVariants('Mom')).toEqual(['Mom'])
  })

  it('composerStillHolds only fires on positive evidence', () => {
    expect(composerStillHolds('hi mom', 'hi mom')).toBe(true)
    expect(composerStillHolds('', 'hi mom')).toBe(false)
    expect(composerStillHolds(null, 'hi mom')).toBe(false)
  })
})

// ── Opening the exact row (UI Automation), not Down/Enter ──────────────────────
// Owner report on WhatsApp Desktop 2.2646 (the WebView2 build): "it types the
// name but doesn't open the chat". In that build neither Down nor Enter from the
// search box reliably opens the top chat (filter chips sit under the search box,
// message hits can rank first). The fix opens the row that names the chat.

describe('pickSearchResult', () => {
  it('picks the exact chat over a longer name that starts the same', () => {
    expect(pickSearchResult(['Chats', 'Ravi Office', 'Ravi'], ['Ravi'])).toBe(2)
  })

  it('accepts a row that starts with the name and carries time / last message', () => {
    expect(pickSearchResult(['Chats', 'Mom 10:32 AM running late'], ['Mom'])).toBe(1)
  })

  it('prefers the chat (listed first) over a message hit that also starts with the name', () => {
    const rows = ['Chats', 'Ashu Kumar 9:01 AM ok', 'Messages', 'Ashu Kumar: see you at 5']
    expect(pickSearchResult(rows, ['Ashu Kumar'])).toBe(1)
  })

  it('matches every word in any order near the start ("kumar ashu")', () => {
    expect(pickSearchResult(['Chats', 'Ashu Kumar yesterday'], ['kumar ashu'])).toBe(1)
  })

  it('never picks section titles or filter chips', () => {
    expect(pickSearchResult(['All', 'Unread', 'Favourites', 'Groups', 'Chats'], ['Groups'])).toBe(-1)
  })

  it('returns -1 when no row names the chat', () => {
    expect(pickSearchResult(['Chats', 'Ravi', 'Mom'], ['Priya'])).toBe(-1)
    expect(pickSearchResult([], ['Mom'])).toBe(-1)
  })
})

describe('openWhatsAppChat — open the exact row', () => {
  it('opens the chat when neither Down nor Enter work (the reported bug)', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.downWorks = false
    wa.enterOpensTopFromSearch = false
    wa.uiaRows = true
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(r).toMatchObject({ status: 'sent', confirmed: true })
    expect(wa.sent).toEqual([{ to: 'Mom', text: 'running late' }])
    expect(wa.log).not.toContain('press:Down')
  })

  it('without the row step, the same WhatsApp never opens the chat (proves the test reproduces the bug)', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.downWorks = false
    wa.enterOpensTopFromSearch = false
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(r.status).toBe('not_opened')
    expect(wa.sent).toEqual([])
  })

  it('opens the right chat when another chat ranks first in the results', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.pinnedTop = 'Ravi Office'
    wa.uiaRows = true
    const r = await openWhatsAppChat(wa, 'Ravi', T)
    expect(r).toMatchObject({ status: 'opened', confidence: 'confirmed' })
    expect(wa.openChat).toBe('Ravi')
  })

  it('falls back to the keyboard when no row names the chat', async () => {
    const wa = new SimulatedWhatsApp(['Family Group', 'Mom'])
    wa.uiaRows = true
    // The row reads "Family Group"; the user said "fam" — no row scores, Down/Enter still opens the top hit.
    const r = await openWhatsAppChat(wa, 'fam', T)
    expect(wa.log).toContain('press:Down')
    expect(r.status).toBe('opened')
  })

  it('falls back to the keyboard when activating the row fails', async () => {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.uiaRows = true
    wa.rowInvokeWorks = false
    const r = await openWhatsAppChat(wa, 'Mom', T)
    expect(wa.log).toContain('press:Down')
    expect(r).toMatchObject({ status: 'opened', confidence: 'confirmed' })
  })
})

describe('sendWhatsAppMessage — focus the message box before typing (WhatsApp 2.2646)', () => {
  function wa2646(): SimulatedWhatsApp {
    const wa = new SimulatedWhatsApp(CHATS)
    wa.downWorks = false
    wa.enterOpensTopFromSearch = false
    wa.uiaRows = true
    wa.openLeavesFocusOnPane = true
    return wa
  }

  it('sends once the message box is focused explicitly', async () => {
    const wa = wa2646()
    wa.uiaFocus = true
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(r).toMatchObject({ status: 'sent', confirmed: true })
    expect(wa.sent).toEqual([{ to: 'Mom', text: 'running late' }])
    // Focus is set before the first keystroke of the message.
    expect(wa.log.indexOf('focusComposer')).toBeLessThan(wa.log.indexOf('type:running late'))
  })

  it('without the focus step the text goes nowhere: Enter is not pressed and "sent" is never claimed', async () => {
    // Before this fix the flow pressed Enter on the pane and returned
    // { status: 'sent', confirmed: false } with nothing sent.
    const wa = wa2646()
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(wa.sent).toEqual([])
    expect(r).toMatchObject({ status: 'not_sent' })
    expect(wa.log.filter((l) => l === 'press:Enter')).toEqual([])
  })

  // The exact behaviour measured on the owner's WhatsApp 2.2646: after the click
  // into the message box, focus reads as a pane, but the box's text is readable.
  it('on 2.2646 (focus reads as a pane) sends once the box is seen holding the text', async () => {
    const wa = wa2646()
    wa.uiaFocus = true
    wa.focusReadsAsPane = true
    wa.composerValueReadable = true
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(r).toMatchObject({ status: 'sent', confirmed: true })
    expect(wa.sent).toEqual([{ to: 'Mom', text: 'running late' }])
  })

  it('on 2.2646, lost keystrokes are caught from the box text: no Enter, not "sent"', async () => {
    const wa = wa2646()
    wa.uiaFocus = true
    wa.focusReadsAsPane = true
    wa.composerValueReadable = true
    wa.typingLost = true
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(r).toMatchObject({ status: 'not_sent' })
    expect(wa.log.filter((l) => l === 'press:Enter')).toEqual([])
  })

  it('on 2.2646, a send whose text stays in the box is reported not sent', async () => {
    const wa = wa2646()
    wa.uiaFocus = true
    wa.focusReadsAsPane = true
    wa.composerValueReadable = true
    wa.enterSends = false
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(r).toMatchObject({ status: 'not_sent' })
    expect(wa.sent).toEqual([])
  })

  it('leaves an existing draft alone instead of sending it along', async () => {
    const wa = wa2646()
    wa.uiaFocus = true
    wa.focusReadsAsPane = true
    wa.composerValueReadable = true
    wa.draft = 'half-written note to mom'
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(r).toMatchObject({ status: 'not_sent' })
    if (r.status === 'not_sent') expect(r.reason).toMatch(/draft/)
    expect(wa.composer).toBe('half-written note to mom')
    expect(wa.sent).toEqual([])
  })

  it('never claims "sent" when the typed text did not reach the message box', async () => {
    // Real device, 29 Nov: focus was set, the keys went nowhere, Enter hit an
    // empty box and the old flow returned { status: 'sent' }.
    const wa = wa2646()
    wa.uiaFocus = true
    wa.typingLost = true
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(r).toMatchObject({ status: 'not_sent' })
    if (r.status === 'not_sent') expect(r.reason).toMatch(/did not reach the message box/)
    expect(wa.log.filter((l) => l === 'press:Enter')).toEqual([])
    expect(wa.sent).toEqual([])
  })

  it('types and sends nothing when the message box cannot be focused', async () => {
    const wa = wa2646()
    wa.uiaFocus = true
    wa.composerFocusWorks = false
    const r = await sendWhatsAppMessage(wa, 'Mom', 'running late', T)
    expect(r).toMatchObject({ status: 'not_sent' })
    expect(wa.sent).toEqual([])
    expect(wa.log).not.toContain('type:running late')
    expect(wa.log.filter((l) => l === 'press:Enter')).toEqual([])
  })
})

