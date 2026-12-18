# Bot Workstation

One desktop app, many isolated bots. A local bot registry + shell — not a new agent harness.
Every bot is a folder + config entry (name, avatar, `SOUL.md`, `MEMORY.md`, workspace,
type, model, MCP set, status) and runs on *this* laptop, not a cloud computer.

## Quick start

```bash
cd ~/Projects/bot-workstation
./dev.sh 7787          # dev core + UI on http://127.0.0.1:7787
./launch.sh            # desktop shell (Tauri window, or browser fallback)
./run.sh               # core + default browser
```

The installed desktop entry is `.local/share/applications/bot-workstation.desktop`
(source: `packaging/bot-workstation.desktop`). It runs `launch.sh`, which prefers the
native Tauri shell (`src-tauri/target/{release,debug}/bot-workstation`, spawning the
Node core with this checkout's `data/`) and falls back to `run.sh` (core + browser)
when the shell binary is not built.

## What is in here

- **Shell:** Tauri (Rust) + plain ES-module front end, WebKitGTK webview. No Electron.
- **Drivers:** pluggable modules behind `core/drivers/driver.mjs` — Pi API bots,
  Hermes ACP profiles, Codex `app-server`, Antigravity ACP, Claude Code, T3 adapters,
  DeepAI WebSocket RPC, Capy, Freebuff, FreeAI (exposed, disabled, refuses honestly),
  generic terminal bots, and dedicated-window **web bots**.
- **Files:** everything a bot is lives in plain files under `data/bots/<id>/`
  (gitignored runtime state).
- **Docs:** `docs/ARCHITECTURE.md`, `docs/MODDING.md`, `docs/inventory.md`, `STATUS.md`.

## Features

### Bots, groups and delegation

- Per-bot folders with isolated model keys, MCPs, sessions and an isolation guard
  that blocks cross-bot paths.
- Bot-to-bot DMs (`bot_message`), group chats with a bot-only turn cap, and an
  orchestrator roster with parallel delegation (`/api/roster`,
  `/api/orchestrator/delegate`).
- Drop-in skills under `core/skills/<name>/` (`SKILL.md` + optional module). The
  council skill runs read-only seats; the real **Haley** seat (`core/haley.mjs`)
  wraps the existing `~/.agents/skills/council/email_council.py` flow in place and
  never copies, prints or commits the council config email/token.

### Computer use

- One shared desktop with a FIFO lock/queue (`data/computer.lock`) surfaced in the
  UI; per-bot Obscura storage profiles can render in parallel; Chrome lane reports
  an honest reason when unavailable.
- Real PTY terminal via `/usr/bin/script -qfc` fallback.

### Web bots + Muse

- `muse.ai` cannot be embedded in a webview, so a web bot opens in its own
  **dedicated Chromium profile** (`data/browser-profiles/...`) and the Browser pane
  streams it over CDP screencast only — no iframe, no DOM reads, no injection.
- Login persists across browser restarts; verify with:
  `node tools/muse-login-check.mjs 7787` (captures before/after screenshots).

### Server-side send queue (bounded, per bot)

- Each bot runs one turn at a time. Extra sends wait in a FIFO capped at **8**
  waiting messages per bot; the 9th is refused with a visible error instead of
  racing or silently dropping work.
- Queue changes broadcast over WebSocket (`kind: "queue"`), show above the
  composer while waiting (`Queued · …` with a cancel `×`), and are inspectable via
  `GET /api/bots/:id/queue` (or `DELETE` to clear waiting messages). Stopping,
  deleting or disposing a bot clears its waiting queue.

### In-app notifications

- Background bot replies, errors/warnings and send failures create in-app
  notifications (toast + notification panel). Click a notification to jump to that
  bot. Toggle the panel with `Ctrl/⌘+Shift+U`; clear it from the panel header.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl/⌘ K` | Search bots |
| `Ctrl/⌘ N` | New bot |
| `Alt ↑` / `Alt ↓` | Previous / next bot |
| `Ctrl/⌘ Shift M` | Focus message composer |
| `Ctrl/⌘ Shift U` | Toggle notifications |
| `Ctrl/⌘ /` or `?` | Toggle shortcut help |
| `Esc` | Close dialogs and panels |

## Secrets and safety

- Never commit `.env`, keys, tokens, emails or `data/` (gitignored).
- Council email settings are read in place from `~/.config/council/email_council.json`
  (mode 600); the app never copies or logs them. Logs pass through `scrub()`.
- Free model lanes only; nothing installed beyond hypruse / Obscura /
  chrome-devtools-mcp conventions.

## Checks

```bash
node tools/phase2-check.mjs 7787
node tools/phase3-check.mjs 7787
node tools/phase4-check.mjs 7787
node tools/surface-check.mjs 7787
node tools/live-check.mjs 7787
node tools/muse-login-check.mjs 7787
```
