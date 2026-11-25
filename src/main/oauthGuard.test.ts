import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { request } from 'node:http'

const H = vi.hoisted(() => ({ opened: [] as string[], token: { status: 200, body: '{}' } }))
vi.mock('electron', () => ({ shell: { openExternal: async (url: string) => void H.opened.push(url) } }))
// The token exchange is the only https call connectGmail makes; it is served
// from H.token so the browser page can be checked against the exchange result.
vi.mock('node:https', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    request: (_opts: unknown, cb: (res: unknown) => void) =>
      Object.assign(new EventEmitter(), {
        write: (): void => {},
        destroy: (): void => {},
        setTimeout: (): void => {},
        end: (): void => {
          setImmediate(() => {
            const res = Object.assign(new EventEmitter(), { statusCode: H.token.status, headers: {} })
            cb(res)
            setImmediate(() => {
              res.emit('data', Buffer.from(H.token.body))
              res.emit('end')
            })
          })
        }
      })
  }
})

import { newOAuthGuard, stateMatches } from './oauthGuard'
import { buildAuthUrl, buildTokenExchangeBody, connectGmail } from './gmail'

describe('newOAuthGuard', () => {
  it('makes a fresh state and a PKCE S256 pair each time', () => {
    const a = newOAuthGuard()
    const b = newOAuthGuard()
    expect(a.state).not.toBe(b.state)
    expect(a.codeVerifier.length).toBeGreaterThanOrEqual(43)
    expect(a.codeVerifier.length).toBeLessThanOrEqual(128)
    expect(a.codeChallenge).toBe(createHash('sha256').update(a.codeVerifier).digest('base64url'))
  })

  it('compares state exactly', () => {
    expect(stateMatches('abc', 'abc')).toBe(true)
    expect(stateMatches('abc', 'abd')).toBe(false)
    expect(stateMatches('abc', 'ab')).toBe(false)
    expect(stateMatches('abc', null)).toBe(false)
  })

  it('goes into the authorization URL and the token exchange', () => {
    const g = newOAuthGuard()
    const url = new URL(buildAuthUrl('cid', 'http://127.0.0.1:1/callback', g))
    expect(url.searchParams.get('state')).toBe(g.state)
    expect(url.searchParams.get('code_challenge')).toBe(g.codeChallenge)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    const body = buildTokenExchangeBody({ clientId: 'cid', clientSecret: 's' }, 'code', 'http://127.0.0.1:1/callback', g.codeVerifier)
    expect(body.get('code_verifier')).toBe(g.codeVerifier)
  })
})

/** GET a path on the loopback port; resolves with the status code. */
function hit(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('connectGmail loopback', () => {
  beforeEach(() => {
    H.opened.length = 0
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'cid')
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'secret')
  })
  afterEach(() => vi.unstubAllEnvs())

  it('refuses a redirect it did not ask for, and keeps waiting for the real one', async () => {
    const flow = connectGmail()
    await vi.waitFor(() => expect(H.opened).toHaveLength(1))
    const auth = new URL(H.opened[0])
    const port = Number(new URL(auth.searchParams.get('redirect_uri')!).port)
    const state = auth.searchParams.get('state')!

    // Someone else's code, with no state or a wrong one: refused, nothing connected.
    expect(await hit(port, '/callback?code=ATTACKER')).toBe(400)
    expect(await hit(port, '/callback?code=ATTACKER&state=guess')).toBe(400)
    // …and a forged ?error= can no longer end the flow early.
    expect(await hit(port, '/callback?error=access_denied')).toBe(400)

    // The genuine redirect (here: the user pressed Cancel) is still accepted.
    expect(await hit(port, `/callback?error=access_denied&state=${encodeURIComponent(state)}`)).toBe(200)
    await expect(flow).resolves.toMatchObject({ ok: false, error: expect.stringContaining('access_denied') })
  })
})

/** GET a path on the loopback port; resolves with the status and the page text. */
function fetchPage(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

// The browser tab used to say "Gmail connected" the moment Google redirected
// back, before the token exchange — so a wrong pasted Client Secret, or a user
// who pressed Cancel, saw "connected" in the browser while the app said failed.
describe('connectGmail browser page matches the real outcome', () => {
  beforeEach(() => {
    H.opened.length = 0
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'cid')
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'secret')
  })
  afterEach(() => vi.unstubAllEnvs())

  async function start(): Promise<{ flow: ReturnType<typeof connectGmail>; port: number; state: string }> {
    const flow = connectGmail()
    await vi.waitFor(() => expect(H.opened).toHaveLength(1))
    const auth = new URL(H.opened[0])
    return {
      flow,
      port: Number(new URL(auth.searchParams.get('redirect_uri')!).port),
      state: encodeURIComponent(auth.searchParams.get('state')!)
    }
  }

  it('says "not connected" when the user cancels', async () => {
    const { flow, port, state } = await start()
    const page = await fetchPage(port, `/callback?error=access_denied&state=${state}`)
    expect(page.body).toContain('Gmail was not connected')
    expect(page.body).not.toContain('<h2>Gmail connected</h2>')
    await expect(flow).resolves.toMatchObject({ ok: false, error: expect.stringContaining('cancelled') })
  })

  it('says "not connected" when the token exchange fails (wrong Client Secret)', async () => {
    H.token = { status: 401, body: JSON.stringify({ error: 'invalid_client', error_description: 'Unauthorized' }) }
    const { flow, port, state } = await start()
    const page = await fetchPage(port, `/callback?code=real-code&state=${state}`)
    expect(page.body).toContain('Gmail was not connected')
    await expect(flow).resolves.toMatchObject({ ok: false, error: expect.stringContaining('Client Secret') })
  })

  it('refuses a grant with a permission unticked on the consent screen', async () => {
    H.token = {
      status: 200,
      body: JSON.stringify({
        access_token: 'at',
        refresh_token: 'rt',
        expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/gmail.readonly'
      })
    }
    const { flow, port, state } = await start()
    const page = await fetchPage(port, `/callback?code=real-code&state=${state}`)
    expect(page.body).toContain('Gmail was not connected')
    await expect(flow).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/send email and write drafts/) })
  })
})
