# Bot Workstation

One desktop app, many isolated bots. A bot registry + shell — not a new agent harness.

Each bot is a folder + config entry (name, avatar, SOUL.md, MEMORY.md, workspace,
type, model, MCP set, status). Bots run on *this* laptop, not a cloud computer.

- **Shell:** Tauri (Rust) + TypeScript, WebKitGTK webview. No Electron.
- **Drivers:** pluggable modules behind `core/drivers/driver.mjs` (API bot = embedded
  Pi in RPC mode; Hermes = live `hermes acp` link; CLI harnesses; T3 adapters; web bot).
- **Files:** everything a bot is lives in plain files under `data/bots/<id>/`.
- See `docs/ARCHITECTURE.md`, `docs/MODDING.md`, `docs/inventory.md`, `STATUS.md`.
