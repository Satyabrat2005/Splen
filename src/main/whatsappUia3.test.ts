/**
 * whatsappUia3.test.ts — the UI Automation 3 helper for WhatsApp Desktop.
 * Nothing here reads or touches the real desktop: the PowerShell script is only
 * PARSED, and the C# helper is only COMPILED (never loaded or run).
 */
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WA_UIA3_SCRIPT, WA_UIA3_TAG, ensureUia3Source, uia3Env } from './whatsappUia3'

const IS_WIN = process.platform === 'win32'

describe('whatsappUia3 — env and source file', () => {
  it('carries the mode, a stable version tag and the source path', () => {
    const env = uia3Env('act', { OPENUI_WA_INDEX: '2' })
    expect(env.OPENUI_WA_MODE).toBe('act')
    expect(env.OPENUI_WA_TAG).toBe(WA_UIA3_TAG)
    expect(env.OPENUI_WA_TAG).toMatch(/^[0-9a-f]{12}$/)
    expect(env.OPENUI_WA_CS).toContain(WA_UIA3_TAG)
    expect(env.OPENUI_WA_INDEX).toBe('2')
  })

  it('writes the C# source once into the given folder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-uia3-'))
    try {
      const path = ensureUia3Source(dir)
      const src = readFileSync(path, 'utf8')
      expect(src).toContain('namespace OpenUiWa3')
      // No backslashes: the source lives in a JS template literal.
      expect(src.includes(String.fromCharCode(92))).toBe(false)
      expect(ensureUia3Source(dir)).toBe(path)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('keeps the PowerShell wrapper well under the command-line limit', () => {
    // -EncodedCommand is base64(UTF-16LE): about 2.7x the script length.
    expect(Buffer.from(WA_UIA3_SCRIPT, 'utf16le').toString('base64').length).toBeLessThan(8000)
  })

  it.skipIf(!IS_WIN)('the wrapper parses as valid PowerShell (not executed)', () => {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$e=$null; $t=$null; [void][System.Management.Automation.Language.Parser]::ParseInput($env:OPENUI_PS_SRC,[ref]$t,[ref]$e); $e.Count'
      ],
      { env: { ...process.env, OPENUI_PS_SRC: WA_UIA3_SCRIPT }, encoding: 'utf8' }
    )
    expect(out.trim()).toBe('0')
  })

  it.skipIf(!IS_WIN)('the C# helper compiles (compiled to a temp DLL, never loaded)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-uia3-'))
    try {
      const cs = ensureUia3Source(dir)
      const dll = join(dir, 'check.dll')
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Add-Type -TypeDefinition ([System.IO.File]::ReadAllText($env:CS)) -Language CSharp -OutputAssembly $env:DLL -OutputType Library'
        ],
        { env: { ...process.env, CS: cs, DLL: dll }, encoding: 'utf8', timeout: 120000 }
      )
      expect(readFileSync(dll).length).toBeGreaterThan(1000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 150000)
})
