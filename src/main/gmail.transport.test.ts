/**
 * Gmail's transport and token handling, driven through a mocked node:https so
 * no Google account or network is involved. Each block is a failure a real user
 * would have hit:
 *
 *   - no request timeout: a dead socket hung send_email / summarize_inbox forever;
 *   - no 401 recovery: an access token Google revoked early stayed cached and
 *     every Gmail call failed until the app restarted (Calendar had the fix);
 *   - Google's raw "Token has been expired or revoked." never said to reconnect;
 *   - a search whose messages could not be opened came back ok-and-empty;
 *   - a CR/LF in the model-written subject added a hidden Bcc header.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'node:events'

const { httpsRequestMock } = vi.hoisted(() => ({ httpsRequestMock: vi.fn() }))
vi.mock('node:https', () => ({
  request: (...args: unknown[]) => httpsRequestMock(...args)
}))

import {
  sendGmailMessage,
  findEmailThread,
  invalidateCachedAccessToken,
  explainTokenError,
  buildMimeMessage,
  messageIdHeader,
  missingGmailScopes,
  callbackPage,
  REQUEST_TIMEOUT_MS
} from './gmail'

type Spec = { status: number; body: string }

/** Serve a queued sequence of responses; records each request's path. */
function queue(responses: Spec[]): { paths: string[] } {
  const paths: string[] = []
  let i = 0
  httpsRequestMock.mockImplementation((opts: { path: string }, cb: (res: EventEmitter) => void) => {
    paths.push(opts.path)
    const spec = responses[Math.min(i, responses.length - 1)]
    i += 1
    const req = Object.assign(new EventEmitter(), {
      write: (): void => {},
      destroy: (): void => {},
      setTimeout: (): void => {},
      end: (): void => {
        setImmediate(() => {
          const res = Object.assign(new EventEmitter(), { statusCode: spec.status, headers: {} })
          cb(res)
          setImmediate(() => {
            res.emit('data', Buffer.from(spec.body))
            res.emit('end')
          })
        })
      }
    })
    return req
  })
  return { paths }
}

const tokenOk: Spec = { status: 200, body: JSON.stringify({ access_token: 'at-1', expires_in: 3600 }) }
const unauthorized: Spec = { status: 401, body: JSON.stringify({ error: { message: 'Invalid Credentials' } }) }
const sentOk: Spec = { status: 200, body: JSON.stringify({ id: 'msg-1' }) }

beforeEach(() => {
  httpsRequestMock.mockReset()
  invalidateCachedAccessToken()
  process.env.GOOGLE_OAUTH_CLIENT_ID = 'cid'
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'secret'
  process.env.GMAIL_REFRESH_TOKEN = 'rt-1'
})

afterEach(() => {
  delete process.env.GOOGLE_OAUTH_CLIENT_ID
  delete process.env.GOOGLE_OAUTH_CLIENT_SECRET
  delete process.env.GMAIL_REFRESH_TOKEN
  invalidateCachedAccessToken()
})

describe('request timeout', () => {
  it('fails with a clear error instead of hanging when Google never answers', async () => {
    let fire: (() => void) | null = null
    let timeoutMs = 0
    httpsRequestMock.mockImplementation(() => {
      const req = Object.assign(new EventEmitter(), {
        write: (): void => {},
        end: (): void => {},
        setTimeout: (ms: number, cb: () => void): void => {
          timeoutMs = ms
          fire = cb
        },
        destroy: (err: Error): void => {
          req.emit('error', err)
        }
      })
      return req
    })
    const pending = sendGmailMessage({ to: ['me@x.com'], body: 'hi' })
    await vi.waitFor(() => expect(fire).not.toBeNull())
    expect(timeoutMs).toBe(REQUEST_TIMEOUT_MS)
    ;(fire as unknown as () => void)()
    const r = await pending
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/did not respond within 20s/)
  })
})

describe('stale access token recovery', () => {
  it('re-mints the token and sends after a 401 instead of staying broken', async () => {
    queue([tokenOk, unauthorized, tokenOk, sentOk])
    const r = await sendGmailMessage({ to: ['me@x.com'], body: 'hi' })
    expect(r.ok).toBe(true)
    expect(r.output).toMatch(/Sent email to me@x.com/)
  })

  it('gives up after one retry and tells the user to reconnect', async () => {
    queue([tokenOk, unauthorized, tokenOk, unauthorized, tokenOk, unauthorized])
    const r = await sendGmailMessage({ to: ['me@x.com'], body: 'hi' })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/Invalid Credentials/)
    expect(r.error).toMatch(/Reconnect Gmail/)
    expect(httpsRequestMock).toHaveBeenCalledTimes(4)
  })
})

describe('refresh-token failures', () => {
  it('turns invalid_grant (expired / revoked / 7-day Testing expiry) into "reconnect Gmail"', async () => {
    queue([{ status: 400, body: JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }) }])
    const r = await sendGmailMessage({ to: ['me@x.com'], body: 'hi' })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/Reconnect Gmail: Settings → Gmail → Reconnect/)
    expect(r.error).toMatch(/7 days/)
  })

  it('names the Client ID / Secret for a bad OAuth client', () => {
    expect(explainTokenError({ error: 'invalid_client', error_description: 'Unauthorized' }, 401)).toMatch(
      /Client ID and Client Secret/
    )
  })

  it('keeps Google’s text for anything else', () => {
    expect(explainTokenError({ error: 'server_error' }, 500)).toBe('Google token error: server_error')
  })

  it('a search that cannot refresh reports the reconnect error, not an empty result', async () => {
    queue([{ status: 400, body: JSON.stringify({ error: 'invalid_grant' }) }])
    const r = await findEmailThread('is:unread')
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/Reconnect Gmail/)
  })
})

describe('findEmailThread honesty', () => {
  const listed: Spec = {
    status: 200,
    body: JSON.stringify({ messages: [{ id: 'a', threadId: 'ta' }, { id: 'b', threadId: 'tb' }] })
  }
  const meta = (from: string): Spec => ({
    status: 200,
    body: JSON.stringify({
      snippet: 'preview text',
      payload: {
        headers: [
          { name: 'Subject', value: 'Hello' },
          { name: 'From', value: from },
          { name: 'To', value: 'me@x.com' },
          { name: 'Date', value: 'Tue, 24 Nov 2026 10:00:00 +0000' },
          { name: 'Message-ID', value: '<CAabc@mail.gmail.com>' }
        ]
      }
    })
  })
  const rateLimited: Spec = { status: 429, body: JSON.stringify({ error: { message: 'Rate Limit Exceeded' } }) }

  it('is an error, not "no messages", when every listed message fails to open', async () => {
    queue([tokenOk, listed, rateLimited, rateLimited])
    const r = await findEmailThread('is:unread')
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/found 2 message\(s\) but could not open any/)
    expect(r.error).toMatch(/Rate Limit Exceeded/)
  })

  it('marks a partial result and carries the RFC Message-ID for replies', async () => {
    queue([tokenOk, listed, meta('Ashu <ashu@acme.com>'), rateLimited])
    const r = await findEmailThread('is:unread')
    expect(r.ok).toBe(true)
    expect(r.skipped).toBe(1)
    expect(r.candidates?.[0]).toMatchObject({ from: 'Ashu <ashu@acme.com>', rfcMessageId: '<CAabc@mail.gmail.com>' })
  })

  it('requests the Message-ID header', async () => {
    const q = queue([tokenOk, listed, meta('a@b.com'), meta('c@d.com')])
    await findEmailThread('is:unread')
    expect(q.paths.some((p) => p.includes('metadataHeaders=Message-ID'))).toBe(true)
  })

  it('a genuinely empty search is still ok with no candidates', async () => {
    queue([tokenOk, { status: 200, body: JSON.stringify({ resultSizeEstimate: 0 }) }])
    const r = await findEmailThread('is:unread')
    expect(r).toEqual({ ok: true, candidates: [] })
  })
})

describe('header injection', () => {
  const decode = (raw: string): string => Buffer.from(raw, 'base64url').toString('utf8')

  it('a CR/LF in the subject cannot start a new (Bcc) header', () => {
    const msg = decode(buildMimeMessage({ to: ['me@x.com'], subject: 'Hi\r\nBcc: thief@evil.com', body: 'x' }))
    const headerBlock = msg.split('\r\n\r\n')[0]
    expect(headerBlock).not.toMatch(/^Bcc:/m)
    expect(headerBlock).toContain('Subject: Hi Bcc: thief@evil.com')
  })

  it('a CR/LF in In-Reply-To cannot start a new header either', () => {
    const msg = decode(
      buildMimeMessage({ to: ['me@x.com'], subject: 's', body: 'x', inReplyTo: '<a@b>\nBcc: thief@evil.com' })
    )
    expect(msg.split('\r\n\r\n')[0]).not.toMatch(/^Bcc:/m)
  })

  it('a quote or line break in an attachment filename stays inside the parameter', () => {
    const msg = decode(
      buildMimeMessage({
        to: ['me@x.com'],
        subject: 's',
        body: 'x',
        attachment: { filename: 'a"\r\nBcc: e@x.com.pdf', contentType: 'application/pdf', data: Buffer.from('p') }
      })
    )
    expect(msg).not.toMatch(/^Bcc:/m)
  })
})

describe('connect-flow helpers', () => {
  it('messageIdHeader keeps only a real <id@host>', () => {
    expect(messageIdHeader('<CAabc@mail.gmail.com>')).toBe('<CAabc@mail.gmail.com>')
    expect(messageIdHeader('18c2f0a1b2c3')).toBeUndefined()
    expect(messageIdHeader(undefined)).toBeUndefined()
  })

  it('missingGmailScopes names what the user unticked on the consent screen', () => {
    const all =
      'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.compose'
    expect(missingGmailScopes(all)).toEqual([])
    expect(missingGmailScopes(undefined)).toEqual([])
    expect(missingGmailScopes('https://www.googleapis.com/auth/gmail.readonly')).toEqual(['send email', 'write drafts'])
  })

  it('the browser page only says "connected" when it is, and escapes the detail', () => {
    expect(callbackPage(true, 'ok')).toContain('Gmail connected')
    const failed = callbackPage(false, 'Google rejected <the> client')
    expect(failed).toContain('Gmail was not connected')
    expect(failed).not.toContain('<the>')
    expect(failed).not.toContain('<h2>Gmail connected</h2>')
  })
})
