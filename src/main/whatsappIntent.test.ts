import { describe, it, expect } from 'vitest'
import { parseWhatsAppIntent, redirectWhatsAppToolCall, cleanContactName } from './whatsappIntent'

describe('parseWhatsAppIntent — open + send', () => {
  const cases: Array<[string, string, string]> = [
    ['open Ashu on WhatsApp and send hi', 'Ashu', 'hi'],
    ['Open Ashu Kumar in whatsapp and send "see you at 5"', 'Ashu Kumar', 'see you at 5'],
    ['open Mom on whatsapp, then send I will be late', 'Mom', 'I will be late'],
    ['open Ravi on WhatsApp and tell him the meeting moved to 4', 'Ravi', 'the meeting moved to 4'],
    ['open Ravi on whatsapp and send him a message saying ok', 'Ravi', 'ok'],
    ['please open the Family group on WhatsApp and send dinner at 8', 'Family', 'dinner at 8'],
    ['open Study Group on whatsapp and send bring notes', 'Study Group', 'bring notes'],
    ['open the chat with Priya on WhatsApp and send call me', 'Priya', 'call me'],
    ['open WhatsApp and send hi to Ashu', 'Ashu', 'hi'],
    ['open whatsapp, open Ashu and send hello', 'Ashu', 'hello'],
    ['open WhatsApp and find Mom and then send good night', 'Mom', 'good night'],
    ['send I want to go to the mall to Ashu on WhatsApp', 'Ashu', 'I want to go to the mall'],
    ['message Mom on WhatsApp saying running late', 'Mom', 'running late'],
    ['send a WhatsApp message to Ravi saying ok', 'Ravi', 'ok']
  ]
  for (const [text, contact, message] of cases) {
    it(text, () => {
      expect(parseWhatsAppIntent(text)).toEqual({ contact, message })
    })
  }
})

describe('parseWhatsAppIntent — open only', () => {
  it.each([
    ['open Ashu on WhatsApp', 'Ashu'],
    ['open my chat with Mom on whatsapp', 'Mom'],
    ['open my WhatsApp chat with Mom', 'Mom'],
    ['open whatsapp and open the Family group', 'Family']
  ])('%s', (text, contact) => {
    expect(parseWhatsAppIntent(text)).toEqual({ contact, message: null })
  })
})

describe('parseWhatsAppIntent — not a chat request', () => {
  it.each([
    'open WhatsApp',
    'open whatsapp desktop',
    'open him on whatsapp and send hi',
    'read my whatsapp messages',
    'open Spotify and play jazz',
    'send hi to Ashu on telegram',
    'open Ashu on WhatsApp and send hi\nand also email Bob'
  ])('%s', (text) => {
    expect(parseWhatsAppIntent(text)).toBeNull()
  })
})

describe('cleanContactName', () => {
  it('reads "the X group" as group X but keeps a literal "Study Group"', () => {
    expect(cleanContactName('the Family group')).toBe('Family')
    expect(cleanContactName('Study Group')).toBe('Study Group')
    expect(cleanContactName('"Ashu"')).toBe('Ashu')
  })
})

describe('redirectWhatsAppToolCall', () => {
  it('turns open_app WhatsApp into send_whatsapp_message with the user’s own text', () => {
    expect(
      redirectWhatsAppToolCall({ tool: 'open_app', args: { appName: 'WhatsApp' } }, 'open Ashu on WhatsApp and send hi')
    ).toEqual({ tool: 'send_whatsapp_message', args: { contact: 'Ashu', message: 'hi' } })
  })

  it('turns open_app WhatsApp into open_whatsapp_chat when there is nothing to send', () => {
    expect(redirectWhatsAppToolCall({ tool: 'open_app', args: { appName: 'whatsapp' } }, 'open Mom on WhatsApp')).toEqual({
      tool: 'open_whatsapp_chat',
      args: { contact: 'Mom' }
    })
  })

  it('upgrades open_whatsapp_chat to a send when the user gave a message', () => {
    expect(
      redirectWhatsAppToolCall(
        { tool: 'open_whatsapp_chat', args: { contact: 'Study Group' } },
        'open Study Group on whatsapp and send bring notes'
      )
    ).toEqual({ tool: 'send_whatsapp_message', args: { contact: 'Study Group', message: 'bring notes' } })
  })

  it('leaves the model alone when the request names no chat, or the call is unrelated', () => {
    expect(redirectWhatsAppToolCall({ tool: 'open_app', args: { appName: 'WhatsApp' } }, 'open WhatsApp')).toBeNull()
    expect(
      redirectWhatsAppToolCall({ tool: 'open_app', args: { appName: 'Spotify' } }, 'open Ashu on WhatsApp and send hi')
    ).toBeNull()
    expect(
      redirectWhatsAppToolCall(
        { tool: 'send_whatsapp_message', args: { contact: 'Ashu', message: 'hi!' } },
        'open Ashu on WhatsApp and send hi'
      )
    ).toBeNull()
  })

  it('does not upgrade open_whatsapp_chat aimed at a different chat than the user named', () => {
    expect(
      redirectWhatsAppToolCall({ tool: 'open_whatsapp_chat', args: { contact: 'Ravi' } }, 'open Mom on whatsapp and send hi')
    ).toBeNull()
  })
})
