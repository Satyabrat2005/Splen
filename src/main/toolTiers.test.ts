/**
 * toolTiers.test.ts — the plan gate vs the build-capability gate, in both modes.
 *
 * The owner's packaged build (signed in, plan = free) had Splen answer "my free
 * plan doesn't include computer_use" on a WhatsApp request. The launch decision
 * is that everyone is free and unlimited, so with paid plans OFF:
 *   - no plan blocks or hides a tool (the prompt is identical for every tier);
 *   - nothing the model reads (prompt, tool descriptions, tool results) talks
 *     about plans, Pro or upgrading;
 *   - the screen-control loops are governed only by whether this build can run
 *     them (cloud vision, i.e. OPENUI_ENABLE_CLOUD=1), the same for every account.
 * With OPENUI_ENABLE_PAID_PLANS=1 the old tier behaviour is unchanged.
 *
 * Uses the REAL tool registry (like promptSize.test.ts), so the prompt checks
 * see the actual schemas and descriptions.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { homedir } from 'node:os'

const fakePng = Buffer.from('not-really-a-png')
vi.mock('electron', () => ({
  app: { getPath: () => homedir(), getName: () => 'OpenUI', getVersion: () => '0.0.0' },
  ipcMain: { on: () => {}, handle: () => {} },
  // One fake screen so read_screen reaches its analysis step.
  desktopCapturer: {
    getSources: async () => [
      { thumbnail: { getSize: () => ({ width: 10, height: 10 }), toPNG: () => fakePng } }
    ]
  },
  clipboard: {},
  shell: { openPath: vi.fn(async () => ''), trashItem: vi.fn(async () => undefined) },
  systemPreferences: {
    getMediaAccessStatus: () => 'granted',
    isTrustedAccessibilityClient: () => true
  },
  dialog: {},
  BrowserWindow: class {
    static getAllWindows(): unknown[] {
      return []
    }
  },
  Notification: class {},
  screen: { getPrimaryDisplay: () => ({ size: { width: 1920, height: 1080 } }) },
  nativeImage: { createFromPath: () => ({}) }
}))
vi.mock('./telemetry/posthog', () => ({ trackEvent: () => {} }))
vi.mock('./database', () => ({
  database: {
    settings: { getSetting: () => undefined, setSetting: () => {} },
    messages: { addMessage: () => {} },
    trajectories: { listGood: () => [] },
    subscriptions: { getCachedSubscription: () => null }
  }
}))
vi.mock('./github', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./github')>()),
  getGithubToken: () => ''
}))
vi.mock('./figma', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./figma')>()),
  getFigmaToken: () => ''
}))
vi.mock('./mcp-client', () => ({ getMcpToolSchemas: () => [], callMcpTool: async () => ({ ok: true }) }))
// Local OCR without tesseract: read_screen's free path returns this text.
vi.mock('./ocr', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ocr')>()),
  ocrImage: async () => 'Chats  Ashu  hey'
}))
// A cloud-vision call must never happen in these tests.
const chatProxy = vi.hoisted(() => ({ calls: 0 }))
vi.mock('./edgeFunctions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./edgeFunctions')>()),
  callChatProxyText: async () => {
    chatProxy.calls++
    return 'cloud description'
  }
}))

import {
  toolAllowedForTier,
  toolCapabilityAvailable,
  toolOffered,
  CLOUD_VISION_TOOLS,
  TIER_TOOL_REQUIREMENTS,
  type Tier
} from './toolTiers'
import { executeTool } from './tools'
import { buildDefaultSystemPrompt } from './agent'
import { selectToolGroups, ALL_GROUPS } from './toolGroups'

const TIERS: Tier[] = ['free', 'pro', 'enterprise']
const GATED = Object.keys(TIER_TOOL_REQUIREMENTS)
/** Wording that tells the model it is on a plan that lacks something. */
const PLAN_TALK =
  /Pro subscription|Enterprise subscription|subscription tier|Pro tier|Pro-gated|free tier|free plan|your plan|every tier|upgrade|requires a pro|needs a pro/i

function setEnv(paid: boolean, cloud: boolean): void {
  if (paid) process.env.OPENUI_ENABLE_PAID_PLANS = '1'
  else delete process.env.OPENUI_ENABLE_PAID_PLANS
  if (cloud) process.env.OPENUI_ENABLE_CLOUD = '1'
  else delete process.env.OPENUI_ENABLE_CLOUD
}

const saved = { paid: process.env.OPENUI_ENABLE_PAID_PLANS, cloud: process.env.OPENUI_ENABLE_CLOUD }
beforeEach(() => {
  chatProxy.calls = 0
})
afterEach(() => {
  if (saved.paid === undefined) delete process.env.OPENUI_ENABLE_PAID_PLANS
  else process.env.OPENUI_ENABLE_PAID_PLANS = saved.paid
  if (saved.cloud === undefined) delete process.env.OPENUI_ENABLE_CLOUD
  else process.env.OPENUI_ENABLE_CLOUD = saved.cloud
})

// ── paid plans OFF (the launch default) ──────────────────────────────────────
describe('paid plans OFF: no plan gates anything', () => {
  it('every tool is allowed on every tier', () => {
    for (const cloud of [false, true]) {
      setEnv(false, cloud)
      for (const tool of [...GATED, 'send_whatsapp_message', 'open_whatsapp_chat', 'read_screen']) {
        for (const tier of TIERS) expect(toolAllowedForTier(tool, tier)).toBe(true)
      }
    }
  })

  it('what is offered never depends on the tier', () => {
    for (const cloud of [false, true]) {
      setEnv(false, cloud)
      for (const tool of GATED) {
        const answers = TIERS.map((t) => toolOffered(tool, t))
        expect(new Set(answers).size).toBe(1)
      }
    }
  })

  it('screen control follows the cloud switch only: off in the local build, on with the cloud', () => {
    setEnv(false, false)
    for (const tool of CLOUD_VISION_TOOLS) {
      expect(toolCapabilityAvailable(tool)).toBe(false)
      expect(toolOffered(tool, 'enterprise')).toBe(false)
    }
    setEnv(false, true)
    for (const tool of CLOUD_VISION_TOOLS) {
      expect(toolCapabilityAvailable(tool)).toBe(true)
      expect(toolOffered(tool, 'free')).toBe(true)
    }
  })

  it('the system prompt is byte-identical for free, pro and enterprise', () => {
    for (const cloud of [false, true]) {
      setEnv(false, cloud)
      for (const groups of [new Set(ALL_GROUPS), selectToolGroups('read my whatsapp and reply to Ashu')]) {
        const [free, pro, ent] = TIERS.map((t) => buildDefaultSystemPrompt(groups, t))
        expect(pro).toBe(free)
        expect(ent).toBe(free)
      }
    }
  })

  it('a free WhatsApp turn offers the WhatsApp tools and never talks about plans', () => {
    setEnv(false, false)
    const whatsapp = buildDefaultSystemPrompt(selectToolGroups('send a message to Ashu on whatsapp'), 'free')
    expect(whatsapp).toContain('send_whatsapp_message')
    expect(whatsapp).not.toMatch(PLAN_TALK)
    // Every group at once — every tool description and prose block the model can see.
    expect(buildDefaultSystemPrompt(new Set(ALL_GROUPS), 'free')).not.toMatch(PLAN_TALK)
  })

  it('with the cloud on, a free user IS offered computer_use', () => {
    setEnv(false, true)
    const p = buildDefaultSystemPrompt(selectToolGroups('turn on dark mode in system settings'), 'free')
    expect(p).toMatch(/- computer_use\(/)
    expect(p).toContain('Visual fallback (computer_use)')
    expect(p).not.toMatch(PLAN_TALK)
  })

  it('local build: screen control is refused as a build capability, never as a plan, for every tier', async () => {
    setEnv(false, false)
    for (const tool of CLOUD_VISION_TOOLS) {
      for (const tier of TIERS) {
        const r = await executeTool(tool, { goal: 'x' }, { tier, bypassHitl: true })
        expect(r).toMatchObject({ ok: false })
        expect((r as { tierRequired?: string }).tierRequired).toBeUndefined()
        expect((r as { error: string }).error).toMatch(/not available in this version/i)
        expect((r as { error: string }).error).not.toMatch(PLAN_TALK)
      }
    }
    expect(chatProxy.calls).toBe(0)
  })

  it('cloud on: a free user reaches the normal approval gate (safety confirmation kept)', async () => {
    setEnv(false, true)
    for (const tool of CLOUD_VISION_TOOLS) {
      const r = await executeTool(tool, { goal: 'x' }, { tier: 'free' })
      expect(r).toMatchObject({ status: 'pending_approval', tool })
    }
  })

  it('read_screen on free returns the OCR text without an upgrade note, and stays local', async () => {
    setEnv(false, false)
    const r = await executeTool('read_screen', {}, { tier: 'free' })
    expect(r).toMatchObject({ ok: true })
    const out = (r as { output: string }).output
    expect(out).toContain('Chats  Ashu  hey')
    expect(out).not.toMatch(PLAN_TALK)
    expect(chatProxy.calls).toBe(0)
  })

  it('safety confirmations are untouched: a WhatsApp send still needs approval on free', async () => {
    setEnv(false, false)
    const r = await executeTool('send_whatsapp_message', { contact: 'Ashu', message: 'hi' }, { tier: 'free' })
    expect(r).toMatchObject({ status: 'pending_approval', tool: 'send_whatsapp_message' })
  })
})

// ── paid plans ON: today's behaviour, unchanged ──────────────────────────────
describe('paid plans ON: the tier gate behaves exactly as before', () => {
  it('Pro-only tools need pro, whatever the cloud switch', () => {
    for (const cloud of [false, true]) {
      setEnv(true, cloud)
      for (const tool of GATED) {
        expect(toolAllowedForTier(tool, 'free')).toBe(false)
        expect(toolAllowedForTier(tool, 'pro')).toBe(true)
        expect(toolAllowedForTier(tool, 'enterprise')).toBe(true)
      }
      for (const tool of CLOUD_VISION_TOOLS) expect(toolCapabilityAvailable(tool)).toBe(true)
      expect(toolAllowedForTier('send_whatsapp_message', 'free')).toBe(true)
    }
  })

  it('a free user is refused with tierRequired; a pro user reaches approval (cloud off too)', async () => {
    setEnv(true, false)
    for (const tool of CLOUD_VISION_TOOLS) {
      const denied = await executeTool(tool, { goal: 'x' }, { tier: 'free', bypassHitl: true })
      expect(denied).toMatchObject({ ok: false, tierRequired: 'pro' })
      expect((denied as { error: string }).error).toMatch(/requires a pro subscription/i)
      const gated = await executeTool(tool, { goal: 'x' }, { tier: 'pro' })
      expect(gated).toMatchObject({ status: 'pending_approval', tool })
    }
  })

  it('the free prompt hides computer_use; the pro prompt offers it', () => {
    setEnv(true, false)
    const groups = selectToolGroups('turn on dark mode in system settings')
    expect(buildDefaultSystemPrompt(groups, 'free')).not.toMatch(/- computer_use\(/)
    expect(buildDefaultSystemPrompt(groups, 'pro')).toMatch(/- computer_use\(/)
  })

  it('read_screen on free keeps its upgrade note', async () => {
    setEnv(true, false)
    const r = await executeTool('read_screen', {}, { tier: 'free' })
    expect((r as { output: string }).output).toMatch(/requires a Pro subscription/)
    expect(chatProxy.calls).toBe(0)
  })
})

describe('untiered prompt (eval harness / CI / corpus capture) is never filtered', () => {
  it('offers computer_use in every mode', () => {
    for (const paid of [false, true]) {
      for (const cloud of [false, true]) {
        setEnv(paid, cloud)
        expect(buildDefaultSystemPrompt(new Set(ALL_GROUPS))).toMatch(/- computer_use\(/)
      }
    }
  })
})
