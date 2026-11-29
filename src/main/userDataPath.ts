import { app } from 'electron'
import { existsSync } from 'fs'
import { join } from 'path'

/**
 * Keep every user's data where it already is after the OpenUI → Splen rename.
 *
 * Electron names the user-data folder after the app (`%APPDATA%\OpenUI`,
 * `~/Library/Application Support/OpenUI`). Renaming the product to Splen would
 * silently move it to `…\Splen` and every existing install would open empty:
 * no chats, no settings, no saved channel tokens, no downloaded model.
 *
 * So: if the old folder exists, keep using it; a brand-new install gets
 * `Splen`. Must run before anything reads `app.getPath('userData')` (the
 * database opens from it), which is why index.ts imports this right after
 * loadEnv. Dev runs use the package name (`openui`), which on Windows and
 * default macOS volumes is the same folder as `OpenUI`.
 */
export function resolveUserDataDir(appData: string, exists: (p: string) => boolean = existsSync): string {
  for (const legacy of ['OpenUI', 'openui']) {
    const dir = join(appData, legacy)
    if (exists(dir)) return dir
  }
  return join(appData, 'Splen')
}

try {
  app.setPath('userData', resolveUserDataDir(app.getPath('appData')))
} catch {
  /* keep Electron's default rather than fail to start */
}
