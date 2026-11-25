/**
 * Which tools need a paid tier, kept apart from tools.ts so the prompt builder
 * (agent.ts) can ask "is this tool usable on this plan?" without importing the
 * whole tool registry.
 *
 * 'read_screen_cloud_vision' is a logical name used for gating documentation;
 * the actual branching (OCR vs Vision) is handled inside read_screen() based
 * on context.tier.
 *
 * TWO QUESTIONS, KEPT APART ON PURPOSE.
 *   1. Does the user's PLAN allow the tool? (toolAllowedForTier) Only meaningful
 *      while paid plans are on. With them off — the launch decision: everyone is
 *      free and unlimited — no plan blocks or hides anything, so this is always
 *      true. A free user was refused computer_use with "requires a pro
 *      subscription" and Splen went on telling them "my free plan doesn't include
 *      computer_use" in a build where there is nothing to buy.
 *   2. Can THIS BUILD run the tool at all? (toolCapabilityAvailable) The screen
 *      -control loops send a screenshot every step to the cloud vision service
 *      (chat-proxy). With paid plans off that is reachable only when the cloud is
 *      switched on (OPENUI_ENABLE_CLOUD=1, see models.ts): the shipped local-only
 *      build must never upload the user's screen — the same rule that keeps
 *      WhatsApp auto-reply drafts on Splen when the cloud is off. This answer is
 *      the same for every account, so it can never read as an upgrade prompt.
 */
import { arePaidPlansEnabled } from './stripe/pricing'
import { isCloudTierEnabled } from './models'

export type Tier = 'free' | 'pro' | 'enterprise'

export const TIER_TOOL_REQUIREMENTS: Partial<Record<string, Tier>> = {
  read_screen_cloud_vision: 'pro',
  // The visual fallback loop reasons over screenshots with cloud vision (same
  // path as read_screen's pro branch), so it requires a paid tier.
  computer_use: 'pro',
  // Same vision loop as computer_use, driven inside the automation browser.
  browser_vision_act: 'pro'
}

export const TIER_ORDER: Tier[] = ['free', 'pro', 'enterprise']

/**
 * Tools whose every step runs on the cloud vision service. See question 2 above.
 * read_screen is not listed: it falls back to local OCR instead of failing.
 */
export const CLOUD_VISION_TOOLS: ReadonlySet<string> = new Set(['computer_use', 'browser_vision_act'])

/**
 * Can a caller on `tier` run `tool`? Tools with no requirement always can, and
 * with paid plans off every tool can — the plan is not a gate at all then.
 */
export function toolAllowedForTier(tool: string, tier: Tier): boolean {
  if (!arePaidPlansEnabled()) return true
  const required = TIER_TOOL_REQUIREMENTS[tool]
  return !required || TIER_ORDER.indexOf(tier) >= TIER_ORDER.indexOf(required)
}

/**
 * Can this build run `tool` at all, whatever the plan? False only for the
 * cloud-vision loops while paid plans AND the cloud are both off. With paid
 * plans on this is always true, so the tier gate alone decides — exactly the
 * behaviour from before plans were switched off.
 */
export function toolCapabilityAvailable(tool: string): boolean {
  if (!CLOUD_VISION_TOOLS.has(tool)) return true
  return arePaidPlansEnabled() || isCloudTierEnabled()
}

/**
 * Is `tool` offered to a caller on `tier` (prompt) and runnable by them?
 * With no tier (eval harness, CI size guard, corpus capture) nothing is
 * filtered, so those captured prompts stay byte-identical.
 */
export function toolOffered(tool: string, tier?: Tier): boolean {
  return tier === undefined || (toolCapabilityAvailable(tool) && toolAllowedForTier(tool, tier))
}
