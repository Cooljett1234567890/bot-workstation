# Architecture

```
ui/            plain ES modules + CSS variables (the whole front end)
core/          Node core: registry, drivers, MCP shims, group/council logic
  server.mjs       HTTP + WS, bot lifecycle, DM/group routing
  botstore.mjs     the registry (a bot = a folder + bot.json)
  drivers/         one module per bot type (see docs/MODDING.md)
  mcp/             app-native MCP servers (hypruse shim, botnet)
  extensions/      isolation guard loaded into every API bot
  skills/          drop-in skill folders (council)
src-tauri/     Rust shell: WebKitGTK window, sidecar spawn/kill, RAM reporting
data/          runtime state — gitignored (bots, locks, lanes, sessions)
```

## Process model

* One **core** process owns the registry and the WebSocket the UI speaks.
* One **Pi subprocess per active API bot** (`pi --mode rpc`), spawned on first use,
  disposed when the bot is edited or idle. Node exists only inside that child.
* Hermes bots spawn `hermes acp` with `HERMES_HOME` set to the existing profile —
  live link, no copy.
* Codex bots spawn `codex app-server` and use its JSON-RPC protocol, the same
  path T3 Code uses.
* Adapter bots call the existing scripts in `~/.local/share/t3-adapters/` over ACP,
  so the hard-won quirks stay in one place.

## Isolation

| Layer | Mechanism |
|---|---|
| Model/key/MCP/session | each bot has its own `PI_CODING_AGENT_DIR`; nothing is shared |
| Files | `core/extensions/isolation-guard.mjs` blocks tool calls that reach another bot's folder |
| Sharing | only `bot_message` / `bot_recall` (the botnet MCP), answered by the target bot |
| Browser | per-bot Obscura `--storage-dir` |
| Computer | one shared desktop, serialized by `data/computer.lock` |

## The one shared computer

Three lanes, one UI component, one badge:

* **Computer** — hypruse shim (`core/mcp/hypruse.mjs`): scratch workspace only,
  only windows this bot launched, lock held across input.
* **Obscura** — per-bot profile, parallel across bots.
* **Chrome** — backup on the real Chromium, one bot at a time.

Routing is by task, not by appearance: desktop/app work → Computer, pages → Obscura,
fallback → Chrome (and the bot says why).
