import { describe, it, expect, vi } from 'vitest'
import { join } from 'path'

vi.mock('electron', () => ({ app: { getPath: () => '/appdata', setPath: vi.fn() } }))

import { resolveUserDataDir } from './userDataPath'

describe('resolveUserDataDir (OpenUI → Splen rename keeps user data)', () => {
  it('keeps an existing OpenUI folder so nobody opens an empty app', () => {
    const has = (p: string): boolean => p === join('/appdata', 'OpenUI')
    expect(resolveUserDataDir('/appdata', has)).toBe(join('/appdata', 'OpenUI'))
  })

  it('keeps the lowercase dev folder too', () => {
    const has = (p: string): boolean => p === join('/appdata', 'openui')
    expect(resolveUserDataDir('/appdata', has)).toBe(join('/appdata', 'openui'))
  })

  it('a brand-new install uses Splen', () => {
    expect(resolveUserDataDir('/appdata', () => false)).toBe(join('/appdata', 'Splen'))
  })
})
