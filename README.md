<p align="center">
  <img src="resources/icon.png" width="88" alt="Splen">
</p>

<h1 align="center">Splen</h1>
<p align="center"><b>One place for your WhatsApp, Gmail, Telegram and Slack</b><br>
Splen reads your messages, remembers the context, and answers or drafts replies. It runs on your computer.</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License">
  <img src="https://img.shields.io/badge/version-7.4.0-informational.svg" alt="Version 7.4.0">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-lightgrey.svg" alt="Windows | macOS">
  <img src="https://img.shields.io/badge/status-beta-orange.svg" alt="Beta">
  <a href="https://github.com/Satyabrat2005/Splen/actions/workflows/pr-check.yml"><img src="https://github.com/Satyabrat2005/Splen/actions/workflows/pr-check.yml/badge.svg" alt="PR Check"></a>
</p>

---

Ask Splen things like:

- "Summarise my unread WhatsApp chats"
- "What did I miss in Gmail today?"
- "What did Ravi say on Slack about the contract?"
- "Draft a reply to my last Telegram message"

Splen reads the channels you connect, keeps short notes about what it read, and uses them later, even on a different channel. **It never sends a message without showing you first and asking.**

## Channels

| Channel | How it connects | What Splen can do |
|---|---|---|
| **WhatsApp** | Built in. Works with WhatsApp Desktop on your computer; keep it signed in. | Read chats and unread messages, summarise, open a chat, draft and send (after you approve) |
| **Gmail** | Sign in with Google in Settings → Channels | Read and search mail, summarise, draft and send (after you approve) |
| **Telegram** | Paste a bot token from @BotFather; Splen checks it with Telegram before saving | Read chats, summarise, send (after you approve) |
| **Slack** | Paste a token from api.slack.com/apps; Splen checks it with Slack before saving | Read channels, search, summarise, send (after you approve) |

The **unified inbox** reads every connected channel in one pass for questions like "what's my summary?".

## Memory

After Splen reads or sends a message, it saves a one-line note (who, which channel, what it was about) and uses it as context later. You can see every note in **Settings → Memory** and forget any of them, a whole person, or everything. Notes are stored only on your computer.

## Privacy

- The Splen model runs on your computer. Your messages are not sent to a cloud model.
- Channel tokens are encrypted with your operating system's keystore.
- Anything outgoing (a message, an email) shows you the exact recipients and text and waits for your yes.
- Telemetry is opt-in, and crash reporting needs both a configured DSN and your consent.

## How WhatsApp works on Windows

WhatsApp Desktop 2.24 and newer is a WinUI 3 window with the WhatsApp web app inside it. Windows' older accessibility API sees almost nothing in it (8 elements in our measurement), so Splen uses UI Automation 3, which sees the whole app (about 17,000 elements). With it, Splen:

- finds the exact chat row in the search results and clicks it, instead of pressing Down and Enter blindly;
- confirms the open chat from its header before doing anything else;
- reads messages as exact text, with OCR only as a fallback;
- before sending, checks that the message box holds your message, and afterwards checks that it has gone. It never reports "sent" without that check.

Tested end to end on WhatsApp Desktop 2.2646 for Windows.

## Quick start

```bash
git clone https://github.com/Satyabrat2005/Splen.git
cd Splen
npm install
npm run dev
```

Sign in on the first screen, then follow the setup: Splen downloads its model (a one-time download of about 2.8 GB) and shows you how to connect each channel. No `.env` file is needed to start. `.env.example` lists the optional settings.

## Building from source

```bash
npm run typecheck        # tsc --noEmit
npm run test             # vitest run
npm run fetch:ocr-langs  # OCR language packs into ./tessdata (the build runs this for you)
npm run build:win        # Windows installer
npm run build:mac        # macOS app
```

Every pull request runs typecheck, tests and a build in CI (`.github/workflows/pr-check.yml`). Tagged releases build the Windows and macOS installers (`.github/workflows/release.yml`).

## Project status

Splen is in **beta**. It grew out of OpenUI, a general desktop assistant, so the codebase still contains OpenUI features that Splen doesn't use (they're hidden in the app). Existing OpenUI installs upgrade in place and keep all their data.

## Docs

| Doc | Covers |
|---|---|
| [`docs/SPLEN-MODEL-CARD.md`](./docs/SPLEN-MODEL-CARD.md) | The Splen model: what it's trained for, how it's evaluated, and its limits |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | The agent loop, the tool registry and process boundaries |
| [`CHANGELOG.md`](./CHANGELOG.md) | Version history |
| [`docs/INSTALL-WINDOWS-BETA.md`](./docs/INSTALL-WINDOWS-BETA.md) | Windows beta install |
| [`docs/INSTALL-MACOS-BETA.md`](./docs/INSTALL-MACOS-BETA.md) | macOS beta install |

## License

MIT © Splen, 2026
