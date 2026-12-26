THIS PROJECT HAS BEEN ARCHIVED AND WILL ONLY BE BROUGHT BACK IF I HIT 2 STARS
# Bot Workstation

**One desktop app. Many isolated bots — all on your own machine.**

Bot Workstation is a local **bot registry and shell**: it gives you one window to
run, watch and talk to a whole roster of bots that live on your laptop. It is not
another agent harness. Every bot is a plain folder plus a config entry — name,
avatar, `SOUL.md`, `MEMORY.md`, workspace, type, model, MCP set, status — and the
workstation only decides *who runs, where, with which keys, and what you see*.

- **Desktop:** Tauri (Rust) shell + plain ES-module front end on WebKitGTK. No Electron.
- **Core:** one Node process — HTTP API, WebSocket feed, bot registry, drivers, vault, scheduler.
- **Mobile:** the same UI as an installable app — an Android APK and an iOS IPA built by GitHub Actions.
- **Data:** plain files under `data/`. No database, no cloud account, no telemetry.

```text
ui/          desktop front end (ES modules + CSS variables) and ui/m/ mobile app
core/        Node core: registry, drivers, MCP shims, vault, scheduler, mobile pairing
src-tauri/   Rust shell + Android/iOS projects (docs in docs/ARCHITECTURE.md)
test/        node --test suites for the core
tools/       live end-to-end checks against a running core
data/        runtime state: bots, vault, deliveries, routines (gitignored)
```

---

## Contents

1. [What it does](#what-it-does)
2. [Requirements](#requirements)
3. [Install and run](#install-and-run)
4. [First run: your first bot](#first-run-your-first-bot)
5. [The app](#the-app)
6. [Mobile app](#mobile-app)
7. [Architecture](#architecture)
8. [Configuration](#configuration)
9. [Secrets and safety](#secrets-and-safety)
10. [Build, test, checks](#build-test-checks)
11. [Troubleshooting](#troubleshooting)
12. [Repo layout and status](#repo-layout-and-status)

---

## What it does

### Bots, groups and delegation
- **Isolated bots.** Each bot has its own folder, model keys, MCPs and sessions, with
  an isolation guard that blocks cross-bot filesystem paths.
- **Bot-to-bot work.** DMs (`bot_message`), group chats with a bot-only turn cap, and
  an orchestrator roster with parallel delegation (`/api/roster`,
  `/api/orchestrator/delegate`).
- **Skills.** Drop-in `core/skills/<name>/` (`SKILL.md` + optional module). The bundled
  `council` skill runs read-only review seats, including the email **Haley** seat
  (`core/haley.mjs`) that reuses `~/.agents/skills/council/email_council.py` in place.

### Drivers
Pluggable modules behind `core/drivers/driver.mjs`:

| Driver | File | Notes |
|---|---|---|
| Pi API bots | `api-pi.mjs` | OpenAI-compatible provider pool |
| Hermes ACP profiles | `hermes.mjs` | agent-client-protocol bots |
| Codex `app-server` | `codex.mjs` | |
| Antigravity / generic ACP | `cli-acp.mjs` | |
| Claude Code | `claude.mjs` | |
| T3 adapters | `t3-adapter.mjs` | |
| DeepAI WebSocket RPC | `deepai.mjs` | |
| Capy | `capy.mjs` | |
| Freebuff | `freebuff.mjs` | |
| FreeAI | `freeai.mjs` | exposed, disabled; refuses honestly |
| Terminal bots | `driver.mjs` | real PTY via `/usr/bin/script -qfc` |
| Web bots | `web.mjs` | dedicated Chromium window (see below) |

### Computer use
One shared desktop with a FIFO lock/queue (`data/computer.lock`) surfaced in the UI.
Per-bot browser storage profiles can render in parallel; the Chrome lane reports an
honest reason when it is unavailable instead of pretending.

### Web bots and Muse
`muse.ai` cannot be embedded in a webview, so a web bot opens in its own **dedicated
Chromium profile** (`data/browser-profiles/…`) and the Browser pane streams it over CDP
screencast only — no iframe, no DOM reads, no injection. Logins persist across
restarts; verify with `node tools/muse-login-check.mjs <botId>`.

### Send queue (bounded, per bot)
Each bot runs one turn at a time. Extra sends wait in a FIFO capped at **8**; the 9th is
refused with a visible error rather than racing or silently dropping work. Queue state is
broadcast over the WebSocket (`kind: "queue"`), shown above the composer
(`Queued · …` with a cancel `×`) and inspectable via `GET /api/bots/:id/queue`.

### Needs you
A ranked drawer across **all** bots and group chats: blocked/failed items first (failed
deliveries, failed routines, pending approvals), then working/queued bots with a real
**Stop**, then unread replies, then the room goal/task strip and an artifact gallery
(path-confined to the bot workspace). It is driven by the WebSocket, not polling.

### Idempotent delivery
Every turn has a client-generated id and a persisted per-bot record
(`pending → sending → accepted → replied | failed`). Retries reuse the **same id**, the
server dedupes and reconciles on reconnect, so a retry or dropped socket never creates a
duplicate provider turn or user bubble. Failed deliveries appear in Needs-you with
**Retry** and **Dismiss**.

### Encrypted secrets vault
API keys live in an AES-256-GCM vault (`data/vault/`, dir `0700`, file `0600`): per-entry
random nonce, auth tag, versioned envelope, 32-byte machine key at `data/vault/key`, or
`BOTWS_VAULT_KEY`, or system libsecret. Zero plaintext secrets on disk.

- Bots get spawn-time injection plus a runtime broker (`vault_use`) that runs an
  allowlisted outbound HTTP request or an operator-declared exec template
  (`data/vault/exec.json`). Arbitrary bot-supplied commands are refused.
- `/api/vault/use` and `/api/vault` require the per-bot broker token
  (HMAC-SHA256 over `bot-broker:<botId>`), which the MCP child derives locally — the
  token itself is never stored.
- Reading values back is refused; per-bot allowlists live in `bot.json`; `scrub()`
  redacts vault values from logs, errors, transcripts and WS frames.
- The HTTP broker refuses loopback/private/link-local destinations and requires `https`
  for non-local hosts, so a bot cannot use an allowlisted secret against the local
  admin API. Opt specific hosts in with `BOTWS_VAULT_HTTP_ALLOW_HOSTS`.

### Routines
Portable in-app scheduler (not crontab) persisted in `data/routines.json`: per-routine
bot, 5-field local-time cron or every-N-minutes, prompt, enabled toggle, next/last run,
history, overlap policy (skip/queue), max runtime and downtime policy. One timer survives
restarts; every fire has a delivery id so it cannot double-fire. Failures surface in
Needs-you.

### Voice
- **Dictation:** record in the composer, transcribed with Groq
  `whisper-large-v3-turbo` (`/api/voice/transcribe`). Key lives in the vault.
- **Read aloud:** Microsoft Edge TTS, six voices and seven rates, generated by the core
  (`/api/voice/tts`).

### In-app notifications
Background replies, errors and send failures raise a toast and a notification panel.
Click a notification to jump to that bot; toggle the panel with `Ctrl/⌘ Shift U`.

---

## Requirements

| | Needed for |
|---|---|
| **Node.js 20+** | the core (`node core/server.mjs`) — no build step |
| **Rust (stable) + Cargo** | only to build the desktop shell or a mobile app |
| **Tauri prerequisites** | desktop shell: `webkit2gtk-4.1`, `librsvg`, `patchelf`, `build-essential` |
| **Tailscale** *(optional)* | phone access, tailnet-only listener |
| **Android SDK + NDK** *(optional)* | building the APK locally |
| **Xcode + CocoaPods** *(optional, macOS)* | building the IPA locally |

Arch:

```bash
sudo pacman -S nodejs npm rust webkit2gtk-4.1 libayatana-appindicator librsvg patchelf \
  gst-plugins-base gst-plugins-good
```

Debian/Ubuntu:

```bash
sudo apt install nodejs npm build-essential curl wget file libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev librsvg2-dev patchelf
```

The AppImage is repacked against the **host** WebKitGTK/GStreamer stack
(`scripts/repack-appimage-host-webkit.sh`), so those libraries must exist on the machine
that runs it.

---

## Install and run

```bash
git clone https://github.com/Cooljett1234567890/bot-workstation.git
cd bot-workstation
npm ci                  # two dev/runtime deps: @tauri-apps/cli, chrome-devtools-mcp, msedge-tts
```

| Command | What it does |
|---|---|
| `./dev.sh 7787` | dev core + UI on `http://127.0.0.1:7787` (writes `.dev.pid`) |
| `./run.sh` | core + your default browser |
| `./launch.sh` | native Tauri shell (spawns the core sidecar), browser fallback |
| `npm run tauri:dev` | Tauri dev window |
| `npm run tauri:build` | desktop bundles (AppImage/deb/rpm, EXE, DMG) |

The desktop entry is `.local/share/applications/bot-workstation.desktop`
(source: `packaging/bot-workstation.desktop`); it runs `launch.sh`.

Downloads: every tag publishes a desktop release plus the mobile apps on the
[Releases page](https://github.com/Cooljett1234567890/bot-workstation/releases).

---

## First run: your first bot

1. Start the core (`./dev.sh`) and open `http://127.0.0.1:7787`.
2. **New bot** (`Ctrl/⌘ N`): pick a type and a driver.
3. Add the model credential in **Settings → Vault** (write-only; you never read it back).
   Set only the keys the driver needs — e.g. `GROQ_API_KEY` for dictation,
   `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` for the matching drivers.
4. Bot files live in `data/bots/<id>/`: `SOUL.md` (who it is), `MEMORY.md` (what it
   remembers), workspace files. Edit them in place — the workstation reads them on each turn.
5. Send a message. Anything that needs you (approvals, failures, unread) lands in
   **Needs you**.

---

## The app

| Area | What it gives you |
|---|---|
| Sidebar | bot list with live status, groups, Needs-you badge, search |
| Composer | message, queue indicator, dictation, attachments, Stop |
| Pane | Bot / Browser / Terminal / Files (per bot) |
| Settings | Vault, Voice, Phone access (mobile), MCPs, drivers, lanes |
| Needs you | ranked cross-bot drawer (see above) |

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl/⌘ K` | Search bots |
| `Ctrl/⌘ N` | New bot |
| `Alt ↑` / `Alt ↓` | Previous / next bot |
| `Ctrl/⌘ Shift M` | Focus composer |
| `Ctrl/⌘ Shift U` | Toggle notifications |
| `Ctrl/⌘ /` or `?` | Shortcut help |
| `Esc` | Close dialogs and panels |

---

## Mobile app

The mobile companion is the **same UI** (`ui/m/`): Needs-you inbox, per-bot chat, Stop
with confirmation, approvals and deliveries. It runs as

- a **PWA** served by the core at `/m/`, and
- a **native app shell** (Tauri) packaged as **Android APK** and **iOS IPA**.

### Get the app

Grab `BotWorkstation_<version>_android.apk` or `BotWorkstation_<version>_ios.ipa` from the
[Releases page](https://github.com/Cooljett1234567890/bot-workstation/releases).

- **Android 7.0+** — sideload the APK (allow "install unknown apps" for your browser/file
  manager). The release APK is signed with the project's release key when the repository
  has `ANDROID_KEY_BASE64`/`ANDROID_KEY_ALIAS`/`ANDROID_KEY_PASSWORD` set.
- **iOS 15+** — the IPA is built on a macOS runner. Without Apple signing secrets the
  build is **unsigned**: install it with AltStore or Sideloadly, which re-sign it with your
  own Apple ID. With the Apple secrets it is a normal signed IPA.

### Pair the phone with the desktop

Phone access is **off by default** and **tailnet-only** — nothing is exposed to the public
internet.

1. On the desktop: **Settings → Mobile access**, switch phone access on. The core binds a
   second listener on the Tailscale IP and shows a **one-time code** and a QR link.
2. In the app, type the **desktop address** — the Tailscale IP shown in that panel and
   port `7787`, e.g. `100.72.155.65:7787` — then the code (or scan the QR link, which
   fills the address for you).
3. Codes are single-use, expire in 5 minutes, and pairing attempts are rate-limited. The
   app stores a bearer token and the sessions are revocable per device from the same panel.

The tailnet listener serves only `/m/` plus the app shell assets; it refuses every other
route, and a paired phone token can never reach the desktop admin API. On the phone it
exposes Needs-you, chat, Stop, approvals and deliveries — never steering, terminal or
group/orchestration actions.

SSH fallback (no Tailscale):

```bash
ssh -N -L 7787:127.0.0.1:7787 jett@<desktop>
# then open http://127.0.0.1:7787/m/ on the device
```

### How the mobile apps are built

`.github/workflows/release-mobile.yml` runs on every `v*` tag and by hand
(*Actions → Build mobile apps → Run workflow*). It

- resolves the version from `package.json`,
- builds the **Android APK** on Ubuntu (JDK 21, Android SDK 36, NDK 28.2, Rust targets
  `aarch64-linux-android` + `armv7-linux-androideabi`), signing it when
  `ANDROID_KEY_BASE64`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD` exist,
- builds the **iOS IPA** on macOS (unsigned when no Apple secrets, signed with
  `APPLE_IOS_CERTIFICATE_BASE64`, `APPLE_IOS_CERTIFICATE_PASSWORD`,
  `APPLE_IOS_PROVISIONING_PROFILE_BASE64` when present),
- uploads both, plus `.sha256` checksums, to the GitHub Release.

Building locally:

```bash
# Android (needs ANDROID_HOME, NDK_HOME, JDK 17+)
npx tauri android init --ci
npx tauri android build --apk --target aarch64

# iOS (macOS only)
npx tauri ios init --ci
npx tauri ios build --no-sign
```

The mobile platforms use `ui/m/` as their front end (`build.frontendDist`) while the
desktop shell points the webview at the local core. `src-tauri/gen/android` is checked in
so CI does not depend on the locally generated project; Gradle picks up signing from
`src-tauri/gen/android/keystore.properties` (git-ignored) when it exists.

---

## Architecture

```
 Browser / phone app ── HTTP + WebSocket ──┐
 Tauri desktop webview ────────────────────┤
                                           ▼
                                 core/server.mjs  (Node, :7787)
            ┌──────────────┬───────────────┬──────────────┬──────────────┐
        botstore.mjs   drivers/*.mjs    vault.mjs     scheduler.mjs   mobile.mjs
        (folders)      (providers)     (AES-256)     (routines)      (pairing)
                                           │
                                       data/ (plain files)
```

- `core/server.mjs` — HTTP API, static UI, WebSocket hub, Origin checks, mobile
  `/api/m/*` surface and the tailnet listener.
- `core/botstore.mjs` — bot registry over `data/bots/<id>/`.
- `core/drivers/` — one module per provider behind `driver.mjs`.
- `core/vault.mjs`, `core/mcp/vault.mjs` — encrypted secrets + bot broker.
- `core/needs.mjs`, `core/deliveries.mjs`, `core/queue.mjs` — Needs-you ranking,
  idempotent delivery, per-bot FIFO.
- `core/scheduler.mjs` — routines. `core/mobile.mjs` — pairing codes, hashed session
  tokens, pure-JS QR.
- `docs/ARCHITECTURE.md`, `docs/MODDING.md`, `docs/inventory.md`,
  `docs/CONTRACT-items-ae.md` and `STATUS.md` hold the deeper detail and the ledger.

### API surface (selected)

```text
GET  /api/health            GET  /api/bots          POST /api/bots
POST /api/send              POST /api/stop          GET  /api/bots/:id/queue
GET  /api/needs             GET  /api/deliveries    POST /api/deliveries/:id/retry
GET  /api/approvals         POST /api/approvals/request
GET  /api/roster            POST /api/orchestrator/delegate
GET  /api/routines          GET  /api/vault/secrets POST /api/vault/secrets
GET  /api/voice/config      POST /api/voice/transcribe  POST /api/voice/tts
GET  /api/mobile            POST /api/mobile/pair   POST /api/mobile/revoke
POST /api/m/exchange        GET  /api/m/needs       POST /api/m/send
WS   /ws?token=…            GET  /m/  (mobile app shell)
```

Every mutating route is Origin-checked: a browser on another site cannot drive the
loopback API, and WebSocket upgrades are checked too.

---

## Configuration

Environment variables (all optional):

| Variable | Default | Meaning |
|---|---|---|
| `BOTWS_PORT` | `7787` | core port (loopback) |
| `BOTWS_DATA` | `./data` | runtime state directory |
| `BOTWS_VAULT_KEY` | — | 32-byte vault key instead of `data/vault/key` |
| `BOTWS_ALLOWED_ORIGINS` | — | extra origins allowed to call the API |
| `BOTWS_VAULT_HTTP_ALLOW_HOSTS` | — | allow specific private hosts in the broker |
| `BOTWS_NO_TAILNET_BIND` | — | never bind the tailnet listener (tests) |
| `GROQ_API_KEY` | — | dictation (prefer the vault entry) |

Runtime files worth knowing: `data/bots/<id>/`, `data/vault/`, `data/routines.json`,
`data/deliveries/`, `data/mobile.json`, `data/computer.lock`.

---

## Secrets and safety

- Never commit `.env`, keys, tokens, emails or `data/` — all gitignored.
- Secrets are write-only through the UI and API, stored encrypted, redacted by `scrub()`
  in logs, errors, transcripts and WS frames.
- Council email settings are read in place from
  `~/.config/council/email_council.json` (mode 600); the app never copies or logs them.
- Free model lanes only by policy; `chrome-devtools-mcp` is installed locally and wired
  into bots that leave the Chrome lane.
- The tailnet listener is token-gated, `/m/`-only and cannot reach the desktop API.
  Only use this on a tailnet you control.

---

## Build, test, checks

```bash
npm test                                   # node --test test/ (46 tests)
node tools/phase2-check.mjs 7787           # live end-to-end checks against a running core
node tools/phase3-check.mjs 7787
node tools/phase4-check.mjs 7787
node tools/surface-check.mjs 7787
node tools/live-check.mjs 7787
node tools/needs-check.mjs 7787
node tools/voice-check.mjs 7787 /tmp/voice-check.json
node tools/muse-login-check.mjs <botId>    # opens the Muse profile; run only on purpose
```

Desktop bundles: `.github/workflows/release.yml` (AppImage, NSIS EXE, universal DMG).
Mobile apps: `.github/workflows/release-mobile.yml` (APK + IPA).

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| Shell window is blank | the core is not up yet: `node core/server.mjs` and check the port |
| `launch.sh` opens a browser | no shell binary built: `npm run tauri:build` |
| AppImage fails to start | host WebKitGTK/GStreamer missing (see Requirements) |
| Phone cannot pair | phone access off, different tailnet, or wrong IP:port; codes expire in 5 min |
| `Not signed` APK warning | repository has no Android key secrets — the APK must be re-signed |
| iOS IPA will not install | it is unsigned: re-sign with AltStore/Sideloadly and your Apple ID |
| Dictation disabled | no `GROQ_API_KEY` in **Settings → Vault** |

---

## Repo layout and status

```text
.github/workflows/   release.yml (desktop), release-mobile.yml (APK/IPA)
core/                Node core (server, bots, drivers, vault, scheduler, mobile)
core/mcp/            MCP shims: botnet, hypruse, vault broker
core/skills/         drop-in skills (council)
docs/                architecture, modding, inventory, mobile contract
src-tauri/           Rust shell, tauri.conf.json, Android/iOS projects
test/                node --test suites
tools/               live checks and measurement scripts
ui/                  desktop UI; ui/m/ mobile UI (shared with the native apps)
data/                runtime state (gitignored)
```

Feature-by-feature acceptance, blind-judge rounds and honest blockers live in
[`STATUS.md`](STATUS.md); design contracts in [`docs/`](docs/).
