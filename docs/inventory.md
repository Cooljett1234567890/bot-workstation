# Inventory — Jett's Fortis (Omarchy/Hyprland, HP Fortis G11, N100, 8 GB)

Read-only survey done 2026-12-17 before writing any code. No existing config was
modified, moved, or cleaned by this survey. All key values are referenced, never
reproduced here.

## Hardware / OS

| Item | Value |
|---|---|
| OS | Omarchy (Arch), kernel 7.3.6-17-omarchy, x86_64 |
| CPU | Intel N100 (4 cores) |
| RAM | 7586 MB total, 15173 MB swap |
| WebView | webkit2gtk-4.1 **2.54.3**, javascriptcoregtk-4.1 2.54.3, libsoup3 3.8.1, gtk3 3.24.52 — RubyGTK/WebKit dev stack present |
| node | v26.13.1 (`/usr/bin/node`), npm 12.2.3 |
| rust | cargo 1.100.1, rustc 1.100.1 |
| tauri CLI | **not installed** — use `cargo install tauri-cli` or `@tauri-apps/cli` |
| pnpm | missing (use npm) |
| browser | `chromium` at `/usr/bin/chromium`; no `google-chrome`/`chrome` binary |

## GitHub

`gh` v2.106.0, logged in as **Cooljett1234567890** (keyring, https, scopes: gist, read:org, repo, workflow).

## T3 Code (stays as fallback; not touched)

AppImage install: `~/.local/share/t3code/T3-Code.AppImage`; modded build (icon mod)
at `~/.local/share/t3code-modded/squashfs-root/AppRun`, wired via
`~/.local/share/applications/t3code.desktop`. `app.asar` extracted read-only to
`/tmp/t3x/app` for inspection (temp only).

T3's own user data: `~/.t3/` (`userdata/providers/antigravity`, `caches/`),
`~/.config/t3code-v2/` (Electron profile).

### How T3 drives the CLIs (the code to port)

| CLI | T3 mechanism | Notes |
|---|---|---|
| Codex | **`codex app-server`** over stdio, JSON protocol (`effect-codex-app-server` module; replay fixtures `record-codex-replay`) | Not ACP. Structured JSON-RPC-ish thread/turn/tool items, thread resume via app-server. Local binary `~/.local/state/omarchy/agent-accounts/bin/codex`, `codex-cli 0.175.0`. |
| Antigravity | **`antigravity-acp`** (ACP over stdio), cwd + env passthrough, managed state under `~/.gemini/antigravity-cli/` (`antigravity-acp/brain/<id>/.system_generated/{logs/transcript.jsonl,messages,subagents}`), sqlite `conversations/<id>.db`, model catalog via ACP `configOptions`; special-case set `antigravity-acp` | Local `agy` 1.5.32 at `~/.local/bin/agy`. T3 treats it as the "antigravity" ACP registry provider. |
| Claude Code | **`@anthropic-ai/claude-agent-sdk`** (in-process SDK / bundled CLI) | `claude` binary is **not on PATH**; only the SDK path is proven. Treat as "install required" until the user confirms a CLI. |
| OpenCode | `@t3tools/provider-acp` (ACP) + Pi via `@earendil-works/pi-coding-agent` bundled | `opencode` is on PATH (`/usr/bin/opencode`). |
| Pi | Pi SDK bundled inside T3 (`@earendil-works/pi-coding-agent`) | T3 also uses it as a provider (`providerInstanceId: pi`). |
| Muse | T3 has a `@t3tools/provider-muse` package (web/relay based) | Reference only; our app uses a real webview. |

Other T3 provider packages present in the bundle: `provider-cursor`, `provider-kiro`,
`provider-fx`, `provider-acp-registry`.

## T3 adapters — `~/.local/share/t3-adapters/`

| Adapter | Launch | Mechanism | Hard-won quirks to preserve |
|---|---|---|---|
| **DeepAI** | `deepai-acp` → `deepai_ws_adapter.py` | Session-token **WebSocket RPC** to the DeepAI desktop app's bundled server at `127.0.0.1:3773` (orchestration protocol 2). No GUI, no OCR. | Token minted via official CLI at `.deepai-session-token` (mode 600, 30d, scopes `orchestration:read`, `orchestration:operate`), auto re-mint on 401. Models live from `server.getConfig` (~33 models, default free `deepai/glm-5.3-flash` because paid models cost Theos; `gpt-6.3-astra` still selectable at 40 Theos/request), cached in `.deepai-models-cache.json`. If the desktop app is closed the driver auto-starts its bundled server headlessly (`deepai serve --mode desktop ... --no-browser`) against `~/.deepai-code`, ignoring stale `server-runtime.json` pids; provider failures are surfaced with their real message instead of a bare `run failed`. First prompt = `orchestration.launchThread` (project matched from cwd, full-access), follow-ups = `orchestration.dispatchCommand message.dispatch`; stop = `thread.stop`. **Requires the DeepAI app running.** GUI/OCR fallback preserved as `deepai-acp-gui`. |
| **Capy** | `capy-acp` → `acp_adapter.py capy` | **API-first**: HTTP API to Capy with key in `.capy-api-key` (600). Auto-launches the Capy AppImage if closed (`pgrep -x capy`), waits for the device to come online (~1 min). | Picker is **Particle-1 only** (`particle/particle-1`) — DeepSeek/GLM via API are billable and must stay out. Session mapping persisted in `.capy-sessions.json` (threadId/model/cwd) → `session/load`, `session/resume`, `session/list` supported. Project-less threads for council-style use (`_capy_linked_root` only links a cwd that is an actual linked root; otherwise "No project" scratch). Default cwd from T3; GUI fallback if key missing. |
| **Freebuff** | `freebuff-acp` → `acp_adapter.py freebuff` | **PTY-driven CLI**: `pty.fork()` + `freebuff --cwd <dir>`, writes prompt after 20 s, strips ANSI, 240 s cap. | Default cwd **`~/Projects`** when cwd is `~` (the directory-picker trap). Real model list advertised: `deepseek-v4.1-flash-fast`, `deepseek-v4.1-flash-slow`, `beam`, `nemotron`, `glyph`, `solar`. |
| **FreeAI** | `freeai-acp` → `acp_adapter.py freeai` | API call to `www.freeai.com/api/v1/chat/completions` with `FREEAI_API_KEY`, else GUI/OCR fallback via hypruse launching the extracted AppImage (`-- --no-sandbox`). | Models: `auto/coding:free`, `auto/chat:free`, `auto/reasoning:free`, `cheaperinference/muse-ember-1.1`. **Removed from T3 by the user** because the models are poor. Port as a **disabled/off-by-default** driver. |
| (GUI helper) | `acp_adapter.py <app>` | hypruse (`uvx hypruse`, `HYPRUSE_BACKGROUND=1`) launch on workspace 98/99, PID/window-address targeting, OCR via tesseract, refuses to type into windows outside agent confinement. | This is the confinement model our app reuses: PID-only, scratch workspace, never touch user windows. |

Adapter ACP surface (what a native driver must reproduce): `initialize` (agentInfo,
`agentCapabilities.loadSession` for Capy, `sessionCapabilities.resume/list`),
`session/new` (sessionId + `configOptions` + `models.availableModels/currentModelId`),
`session/prompt` → streaming `session/update` `agent_message_chunk` →
`{stopReason:"end_turn"}`, `session/set_config_option` / `session/set_model`,
`session/cancel`.

## Pi — `~/.pi/agent/`

* `models.json` (3982 B) — custom OpenAI-compatible providers, all `openai-completions`:
  * `commandcode` + `commandcode-2` — `https://api.commandcode.ai/provider/v1`; mixed paid DeepSeek + free `:free` models (Flint 1.1, Beam Contributor, Crux Alpha, Glyph Cluster, SubQ Savant 1.4). **Paid entries must stay out of the free picker.**
  * `nvidia` — `https://integrate.api.nvidia.com/v1`, `z-ai/glm-5.3-flash` (jester lane).
  * `openrouter` — `https://openrouter.ai/api/v1`, `meta/muse-ember-1.1:free`, `z-ai/glm-5.3:free`.
  * `tokenrouter` — `https://api.tokenrouter.com/v1`, DeepSeek 1017/1214 free.
  * `runcomputer` — `https://api.runcomputer.id/v1`, DeepSeek 1214 free.
  * `terarouter` — `https://api.terarouter.xyz/v1`, DeepSeek 1214 free.
  * Also `freepi` lane history in backups (`https://inference.freepi.ai/v1`).
* Keys: **not** in `models.json`. `auth.json` is `{}`; env keys live in `~/.hermes/.env`
  (`NVIDIA_API_KEY`, `RUNCOMPUTER_API_KEY`, `TERAROUTER_API_KEY`, `FREEAI_API_KEY`) and
  `~/.config/opencode/env` (`TOKENROUTER_API_KEY` via a `key_cmd` grep in Hermes config).
  `~/.pi/agent/keys/` holds only a stale `.key.bak`. **Command Code keys were not found
  in env → mark those lanes dormant.**
* `settings.json`: theme `omarchy-system`, packages `["npm:pi-subagents"]`, quiet startup.
* `mcp.json`: `{"mcpServers":{}}` — no MCP servers configured user-side today.
* `pi-subagents` installed as a Pi package (`.pi/agent/pi-subagents/last-seen-version.json`).
* Skills: `council`, `omarchy*` (7), `superwhisper`.
* Sessions: `~/.pi/agent/sessions/**` (JSONL, per-cwd dirs).
* Pi version supports RPC: `pi --mode rpc`, `--agent-dir` / `PI_CODING_AGENT_DIR`,
  `--session-dir`, `--thinking`, `--tools/-t`, `--skill`, `--no-mcp`, `--append-system-prompt`,
  `--list-models`. Docs at `/usr/lib/pi-coding-agent/docs/{rpc,rpc-commands,json,mcp,models-configuration,environment-variables}.md`.
  RPC proto: JSONL; `prompt`/`steer`/`follow_up` commands; `disposition` semantics;
  `agent_settled` = truly idle; stdout reserved for protocol.

## Hermes — `~/.hermes/` (+ profiles)

Profiles (each a full HERMES_HOME): `coder`, `hugo-the--manager`, `inbox-triage`.
Each has `config.yaml`, `credentials/`, `cron/`, `gateway.lock`, `backups/`.
`gateway.lock` shows a **running gateway** (`hermes gateway run`, pid 925) for **all three**
profiles → our app must warn before a second writer drives the same profile.

`hermes acp` exists (`hermes acp [--accept-hooks] [--check]`) → ACP over stdio is the
live-link mechanism; `HERMES_HOME=<profile>` selects soul/memory/skills/MCPs/provider chain/cron.

Hermes provider chain (`~/.hermes/config.yaml`): default `deepseek/deepseek-v4.1-flash-1214-free`
on `tokenrouter`; also `freepi`, `freeai`, `nvidia`, `runcomputer`, `terarouter`.
Credentials in `~/.hermes/.env` (27 KB, 600) — referenced only.

## OpenCode — `~/.config/opencode/`

`opencode.json` (4806 B, providers/models), `env` (600), `AGENTS.md` → `~/.agents/AGENTS.md`,
`skills/`, `plugins/`, `herdr-tui-session.js`. OpenCode is the only home of the
**free DeepSeek lane**; it survives as an adapter only.

## Composio

No `composio` CLI. Configured as an **MCP endpoint**:
`https://connect.composio.dev/mcp` with an API key, account `gmail_japing-nag`,
sender `tecnoiscool1@gmail.com`, in `~/.config/council/email_council.json` (mode 600).
⚠️ **Flagged:** that file contains the Composio API key in plaintext (and the file
permissions are correct, 600, but the value is inline, not an env reference). The app
will read it in place (or prefer `COMPOSIO_API_KEY` if the user moves it) and never
copy or log it. No other Composio state found in Hermes/Pi configs.

## Council (from T3 setup — `~/.agents/AGENTS.md` + `~/.pi/agent/skills/council/SKILL.md`)

Scoring delegates (free only, read-only, score /10):

| Seat | Provider | Model | Options |
|---|---|---|---|
| DeepSeek | OpenCode | `opencode/deepseek-v4.1-flash-free` | `{variant:"high"}` |
| Gemini | Antigravity | `gemini-4-hydrogen` | `{thought_level:"high"}` |
| GPT | Codex (ChatGPT free) | `gpt-6-luna` | `{reasoningEffort:"high"}` |
| Particle | Capy (free, 0 credits) | `particle/particle-1` | — |

Backup: Freebuff `deepseek-v4.1-flash-slow` (report the substitution, never silently).
Email seats: **Haley/Muse** (`haley-jett@muse.ai`, scoring, 5-min timeout) and
Gemini Tasks (task-link only, never invent a score). **Jester:** `nvidia/z-ai/glm-5.3-flash`
via Pi — never told it's a jester, never scored, never used for real work; garbage logged
to `~/.agents/jester.md`. Target 9.5/10 default, 3 rounds max; never reveal target,
prior scores, or round number to seats.

## Native computer use — availability

| Tool | State |
|---|---|
| **hypruse** | Not on PATH but runnable via `uvx hypruse` **0.16.1**. Used today by the T3 adapters (`HYPRUSE_BACKGROUND=1`, `launch --background --workspace 98`, `screenshot --window`, `pointer click`, `keyboard type/key --window`, `desktop`). |
| **Obscura** | Installed `~/.local/bin/obscura` **0.2.9** (+`obscura-worker`). Subcommands: `serve`, `fetch`, `scrape`, `mcp`, `identity`. `obscura mcp --stealth`; per-bot isolation via `--storage-dir` / `--identity NAME`; `--allow-private-network` for localhost. |
| **chrome-devtools-mcp** | Installed in-project (`chrome-devtools-mcp` 1.17.0, `node_modules/.bin/chrome-devtools-mcp`; MCP initialize verified). Wired per-bot as `chrome-devtools` with `--autoConnect`; browser is Chromium (`/usr/bin/chromium`), so it needs Chromium started with `--remote-debugging-port=9222` (no `google-chrome` on this box). |
| Playwright | `@playwright/cli` is globally installed but **must not be used** (user hates it). |

## Available CLI harnesses

| Harness | Path | Version |
|---|---|---|
| Codex | `~/.local/state/omarchy/agent-accounts/bin/codex` | codex-cli 0.175.0 (`app-server` available) |
| Antigravity | `~/.local/bin/agy` | 1.5.32 |
| OpenCode | `/usr/bin/opencode` | present |
| Hermes | `~/.local/bin/hermes` | `acp` present |
| Claude Code | **not installed** (`claude` missing) | — |
| Cursor / Cline / Kimi / Grok CLIs | not installed | generic ACP/terminal only |

## Repo

`~/Projects/bot-workstation` (path was free). GitHub account `Cooljett1234567890`,
private by default. `.gitignore` covers env/key files, `auth.json`, `models-store.json`,
`bots/`, `data/`, `profiles/`, `obscura-profiles/`, `sessions/`, DBs, build dirs, logs.

## Secrets handling rules adopted

* Everything above is **referenced by path/env name only**. No key value appears in this
  repo, its docs, logs, or chat.
* Plaintext keys found today (flagged, not spread): Composio key inside
  `~/.config/council/email_council.json`; DeepAI session token in
  `.deepai-session-token`; Capy key in `.capy-api-key` — all mode 600, read in place.
* Command Code API keys absent from env → those lanes show as **dormant** in the app.
