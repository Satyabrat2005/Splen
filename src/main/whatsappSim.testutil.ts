/**
 * A simulated WhatsApp Desktop for unit tests — never the real app.
 *
 * Models just enough of WhatsApp's keyboard behaviour to exercise the open/send
 * flow end to end: Ctrl+F focuses search, typing filters the chat list, Down
 * highlights the top result, Enter opens it (or, from the search box, opens the
 * top result when `enterOpensTopFromSearch`), Enter in the message box sends.
 * Knobs reproduce the real failure modes: Down doing nothing, UI Automation or
 * OCR being unavailable, another window stealing focus, Enter not sending.
 */
import { pickSearchResult, type WaKey, type WhatsAppDriver, type WhatsAppUiProbe } from './whatsappAutomation'

type Focus = 'none' | 'search' | 'list' | 'composer'

export class SimulatedWhatsApp implements WhatsAppDriver {
  /** UI Automation answers probes. */
  uia = true
  /** OCR answers (false = tesseract crashed, as in the packaged build). */
  ocr = true
  /** Down from the search box highlights the top result. */
  downWorks = true
  /** Enter in the search box opens the top result. */
  enterOpensTopFromSearch = true
  /** Enter in the message box sends. */
  enterSends = true
  /** Another window holds keyboard focus (keys go nowhere in WhatsApp). */
  focusStolen = false
  /** Forced top search result (e.g. a message-text or phone-number hit for another chat). */
  pinnedTop: string | null = null
  /**
   * UI Automation can read the result rows and activate one directly
   * (openSearchResult). Off by default, so the older tests keep exercising the
   * keyboard path exactly as before.
   */
  uiaRows = false
  /** Activating a row through UI Automation works (Invoke or click). */
  rowInvokeWorks = true
  /**
   * WhatsApp 2.2646 as measured: a chat opened directly from a search row
   * leaves keyboard focus on a pane, not the message box, so typing goes nowhere.
   */
  openLeavesFocusOnPane = false
  /** UI Automation can focus the message box (focusComposer). Off = unavailable. */
  uiaFocus = false
  /** Focusing the message box through UI Automation works. */
  composerFocusWorks = true
  /** Typed text is lost even though the message box has focus (measured on 2.2646). */
  typingLost = false
  /** UI Automation reports focus inside the web view as a plain pane (measured on 2.2646). */
  focusReadsAsPane = false
  /** The probe can read the message box's own text (UIA3 composerValue). */
  composerValueReadable = false

  focus: Focus = 'none'
  query = ''
  highlighted = -1
  openChat: string | null = null
  composer = ''
  readonly sent: Array<{ to: string; text: string }> = []
  /** Every driver call, in order — tests assert nothing ran before approval. */
  readonly log: string[] = []

  constructor(public chats: string[]) {}

  results(): string[] {
    const q = this.query.trim().toLowerCase()
    if (!q) return []
    const hits = this.chats.filter((c) => {
      const name = c.toLowerCase()
      return name.startsWith(q) || name.split(/\s+/).some((w) => w.startsWith(q))
    })
    return this.pinnedTop ? [this.pinnedTop, ...hits.filter((h) => h !== this.pinnedTop)] : hits
  }

  /** Text already sitting in a chat's message box when it opens (a draft). */
  draft = ''

  private open(name: string): void {
    this.openChat = name
    this.focus = 'composer'
    this.composer = this.draft
  }

  async focusApp(): Promise<void> {
    this.log.push('focusApp')
  }

  async wait(): Promise<void> {
    /* simulated time */
  }

  async press(key: WaKey): Promise<void> {
    this.log.push(`press:${key}`)
    if (this.focusStolen) return
    switch (key) {
      case 'Escape':
        this.query = ''
        this.highlighted = -1
        this.focus = this.openChat ? 'composer' : 'none'
        break
      case 'Ctrl+F':
        this.focus = 'search'
        break
      case 'Ctrl+A':
        break
      case 'Delete':
        if (this.focus === 'search') this.query = ''
        if (this.focus === 'composer') this.composer = ''
        break
      case 'Down':
        if (this.focus === 'search' && this.downWorks && this.results().length > 0) {
          this.focus = 'list'
          this.highlighted = 0
        }
        break
      case 'Shift+Enter':
        if (this.focus === 'composer') this.composer += '\n'
        break
      case 'Enter': {
        if (this.focus === 'list') {
          const r = this.results()[this.highlighted]
          if (r) this.open(r)
        } else if (this.focus === 'search') {
          const top = this.results()[0]
          if (top && this.enterOpensTopFromSearch) this.open(top)
        } else if (this.focus === 'composer' && this.openChat && this.composer.trim() && this.enterSends) {
          this.sent.push({ to: this.openChat, text: this.composer })
          this.composer = ''
        }
        break
      }
    }
  }

  async type(text: string): Promise<void> {
    this.log.push(`type:${text}`)
    if (this.focusStolen) return
    if (this.focus === 'search') this.query += text
    else if (this.focus === 'composer' && !this.typingLost) this.composer += text
  }

  async probe(): Promise<WhatsAppUiProbe | null> {
    this.log.push('probe')
    if (!this.uia) return null
    const focused =
      this.focusReadsAsPane && this.focus === 'composer'
        ? { name: '', controlType: 'ControlType.Pane', automationId: '', className: '', value: null }
        : this.focus === 'search'
        ? { name: 'Search input textbox', controlType: 'ControlType.Edit', automationId: '', className: '', value: this.query }
        : this.focus === 'composer'
          ? { name: 'Type a message', controlType: 'ControlType.Edit', automationId: '', className: '', value: this.composer }
          : this.focus === 'list'
            ? { name: this.results()[this.highlighted] ?? '', controlType: 'ControlType.ListItem', automationId: '', className: '', value: null }
            : { name: '', controlType: 'ControlType.Pane', automationId: '', className: '', value: null }
    return {
      windowFound: true,
      focusInWindow: !this.focusStolen,
      focused,
      header: this.openChat ? [this.openChat, 'click here for contact info', 'Video call', 'Search', 'Menu'] : [],
      ...(this.composerValueReadable ? { composerValue: this.openChat ? this.composer : null } : {})
    }
  }

  async ocrHeader(): Promise<string[] | null> {
    this.log.push('ocrHeader')
    if (!this.ocr) return null
    return this.openChat ? [this.openChat, 'online'] : []
  }

  async openSearchResult(names: readonly string[]): Promise<'opened' | 'no_match' | null> {
    this.log.push('openSearchResult')
    if (!this.uiaRows || this.focusStolen) return null
    const rows = ['Chats', ...this.results()]
    const idx = pickSearchResult(rows, names)
    if (idx < 0) return rows.length > 1 ? 'no_match' : null
    if (!this.rowInvokeWorks) return null
    this.open(rows[idx])
    if (this.openLeavesFocusOnPane) this.focus = 'none'
    return 'opened'
  }

  async focusComposer(): Promise<boolean | null> {
    this.log.push('focusComposer')
    if (!this.uiaFocus) return null
    if (this.focusStolen || !this.openChat || !this.composerFocusWorks) return false
    this.focus = 'composer'
    return true
  }

  async ocrSearchResults(): Promise<string[] | null> {
    this.log.push('ocrSearchResults')
    if (!this.ocr) return null
    return ['Chats', ...this.results()]
  }
}
