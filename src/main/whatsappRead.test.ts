/**
 * whatsappRead.test.ts — the REAL WhatsApp screen readers in tools.ts, with the
 * desktop mocked out at every boundary.
 *
 * Live test of the packaged build: OCR threw on every frame ("Only absolute
 * URLs are supported" from the tesseract worker), readWhatsAppChatList swallowed
 * it into [], and the summary reported that [] as `ok` — "your inbox appears to
 * be empty". These pin that a read that did not happen THROWS a typed reason,
 * and that the summary turns it into "could not read", never "nothing new".
 *
 * Nothing here drives a real desktop: launching WhatsApp (PowerShell /
 * osascript / xdg-open), window capture, the accessibility check and OCR are
 * all mocked. No message text exists anywhere but the synthetic fixtures below.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { homedir } from 'node:os'

const env = vi.hoisted(() => ({
  accessibility: true,
  windows: [] as Array<{ name: string; png: Buffer }>,
  ocrLines: (async () => []) as (png: Buffer, lang?: string) => Promise<unknown[]>,
  launches: 0
}))

vi.mock('electron', () => ({
  app: { getPath: () => homedir(), getName: () => 'OpenUI' },
  desktopCapturer: {
    getSources: async () =>
      env.windows.map((w) => ({
        name: w.name,
        thumbnail: {
          isEmpty: () => false,
          getSize: () => ({ width: 400, height: 300 }),
          toPNG: () => w.png
        }
      }))
  },
  clipboard: {},
  shell: { openPath: vi.fn(async () => ''), trashItem: vi.fn(async () => undefined) },
  systemPreferences: {
    getMediaAccessStatus: () => 'granted',
    isTrustedAccessibilityClient: () => true
  },
  dialog: {},
  BrowserWindow: class {}
}))
vi.mock('./telemetry/posthog', () => ({ trackEvent: () => {} }))
vi.mock('./permissions', async (importOriginal) => {
  const real = await importOriginal<typeof import('./permissions')>()
  return { ...real, checkAccessibility: () => env.accessibility }
})
// Launching/focusing WhatsApp goes through these on Windows / macOS / Linux.
// Stubbed so no test can ever bring a real window forward.
vi.mock('./powershell', () => ({
  runPowerShell: async () => '',
  runPowerShellScript: async () => {
    env.launches++
    return ''
  }
}))
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return {
    ...real,
    execFile: (...args: unknown[]) => {
      env.launches++
      const cb = args[args.length - 1]
      if (typeof cb === 'function') cb(null, '', '')
      return {}
    }
  }
})
vi.mock('./ocr', async (importOriginal) => {
  const real = await importOriginal<typeof import('./ocr')>()
  return {
    ...real,
    ocrImage: async () => {
      throw new TypeError('Only absolute URLs are supported')
    },
    ocrImageLines: (png: Buffer, lang?: string) => env.ocrLines(png, lang)
  }
})

import { readWhatsAppChatList, readWhatsAppConversation, setWhatsAppLauncherForTests } from './tools'
import { WhatsAppReadError } from './whatsappLayout'
import { defaultInboxDeps, summarizeInbox, type InboxDeps } from './inboxSummary'

/** A plain grey frame — enough for jimp to decode and the pane split to run. */
async function blankWindowPng(): Promise<Buffer> {
  const Jimp = require('jimp') as any
  const image = new Jimp(400, 300, 0xeeeeeeff)
  return image.getBufferAsync(Jimp.MIME_PNG)
}

async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p
  } catch (err) {
    return err
  }
  throw new Error('expected the read to throw, but it resolved')
}

/** Only WhatsApp is under test: the API channels must not even be asked. */
function whatsappOnly(deps: InboxDeps): InboxDeps {
  const untouched = async (): Promise<never> => {
    throw new Error('not requested — must not be called')
  }
  return { ...deps, telegram: untouched, slack: untouched, gmail: untouched }
}

const realReaders = {
  unreadSenders: async () => [],
  readChat: async () => ({ fullText: '', recentContext: [] }),
  chatList: readWhatsAppChatList,
  readConversation: (name: string) => readWhatsAppConversation(name)
}

beforeEach(async () => {
  process.env.OPENUI_WA_LAUNCH_MS = '0'
  process.env.OPENUI_WA_SEARCH_MS = '0'
  process.env.OPENUI_WA_FILTER_MS = '0'
  env.accessibility = true
  env.windows = [{ name: 'WhatsApp', png: await blankWindowPng() }]
  env.ocrLines = async () => []
  env.launches = 0
  // tools.ts refuses a real launch under vitest; count fake launches instead.
  setWhatsAppLauncherForTests(async () => {
    env.launches++
  })
})

afterEach(() => {
  setWhatsAppLauncherForTests(null)
  delete process.env.OPENUI_WA_LAUNCH_MS
  delete process.env.OPENUI_WA_SEARCH_MS
  delete process.env.OPENUI_WA_FILTER_MS
})

describe('readWhatsAppChatList — a failed read throws a reason, never []', () => {
  it('OCR crashing (the packaged-build TypeError) is ocr_failed, with the cause', async () => {
    env.ocrLines = async () => {
      throw new TypeError('Only absolute URLs are supported')
    }
    const err = await rejectionOf(readWhatsAppChatList())
    expect(err).toBeInstanceOf(WhatsAppReadError)
    expect((err as WhatsAppReadError).reason).toBe('ocr_failed')
    expect((err as WhatsAppReadError).message).toMatch(/Only absolute URLs are supported/)
  })

  it('no capturable WhatsApp window is no_window', async () => {
    env.windows = [{ name: 'Some editor', png: await blankWindowPng() }]
    const err = await rejectionOf(readWhatsAppChatList())
    expect((err as WhatsAppReadError).reason).toBe('no_window')
  })

  it('a missing accessibility permission is permission, before anything is driven', async () => {
    env.accessibility = false
    const err = await rejectionOf(readWhatsAppChatList())
    expect((err as WhatsAppReadError).reason).toBe('permission')
    expect(env.launches).toBe(0)
  })

  it('a read that worked but found no chat rows resolves [] (not a throw)', async () => {
    await expect(readWhatsAppChatList()).resolves.toEqual([])
  })
})

describe('readWhatsAppConversation', () => {
  // DO NOT add a test that gets past the permission gate here: the conversation
  // read searches WhatsApp with the real keyboard (nut-js, loaded by require(),
  // which vi.mock does not intercept), so it would type into whatever window
  // has focus. Its failure contract is covered with injected readers in
  // inboxSummary.test.ts.
  it('a missing accessibility permission throws permission before any keyboard use', async () => {
    env.accessibility = false
    const err = await rejectionOf(readWhatsAppConversation('Ashu'))
    expect((err as WhatsAppReadError).reason).toBe('permission')
  })
})

describe('summarize_inbox over the real readers', () => {
  it('OCR throwing → WhatsApp status error with a "could not read" detail, not an empty inbox', async () => {
    env.ocrLines = async () => {
      throw new TypeError('Only absolute URLs are supported')
    }
    const result = await summarizeInbox(
      { channels: ['whatsapp'] },
      whatsappOnly(defaultInboxDeps(realReaders))
    )
    expect(result.ok).toBe(true)
    const out = result.output ?? ''
    expect(out).toMatch(/READ FAILED: WhatsApp could not be read/)
    expect(out).toMatch(/NOTHING WAS READ on any channel/)
    expect(out).toMatch(/"status": "error"/)
    expect(out).toMatch(/COULD NOT READ WhatsApp: .*Only absolute URLs are supported/)
    expect(out).not.toMatch(/"status": "ok"/)
  })

  it('OCR hanging → the turn still returns, with a timeout message', async () => {
    env.ocrLines = () => new Promise<never>(() => {})
    const started = Date.now()
    const result = await summarizeInbox(
      { channels: ['whatsapp'] },
      whatsappOnly(defaultInboxDeps(realReaders, { listMs: 60, chatMs: 60 }))
    )
    expect(Date.now() - started).toBeLessThan(5_000)
    const out = result.output ?? ''
    expect(out).toMatch(/READ FAILED: WhatsApp/)
    expect(out).toMatch(/did not finish within 60 ms/)
  })

  it('a WhatsApp window with no recognisable chats is reported as unreadable, not empty', async () => {
    const result = await summarizeInbox(
      { channels: ['whatsapp'] },
      whatsappOnly(defaultInboxDeps(realReaders))
    )
    expect(result.output).toMatch(/READ FAILED: WhatsApp/)
    expect(result.output).toMatch(/no chats could be made out/)
  })
})
