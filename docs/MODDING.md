# Modding

Everything that matters is a file you can edit. No compiled-in names, models or paths.

## Add a bot type (one module + one line)

1. `core/drivers/mytool.mjs`:

```js
export const meta = { id: "mytool", label: "My tool", kind: "harness", acceptsModel: true };

export function create(ctx) {
  const { bot, paths, emit } = ctx;
  return {
    status: "idle",
    async send({ text }) {
      emit({ type: "message", message: { role: "assistant", text: "hello", at: new Date().toISOString() } });
      return { ok: true };
    },
    async dispose() {},
  };
}
```

2. `core/drivers/index.mjs`: `import * as mytool from "./mytool.mjs";` then add
   `"mytool": mytool` to `DRIVERS`.

Events you may emit: `status`, `message`, `delta_start`/`delta`, `tool`, `notice`,
`computer`. Full contract in `core/drivers/driver.mjs`.

## Add a skill

Drop a folder in `core/skills/<name>/` with `SKILL.md` (frontmatter: `name`,
`description`), then add the name to a bot's `skills` array (bot.json or the editor).
Skills are plain Markdown — the council skill is the worked example.

## Change the theme

`ui/style.css` is variables only:

```css
:root { --accent: #7aa2f7; --radius: 12px; --font: "Inter", sans-serif; --sidebar-w: 268px; }
```

Add a theme by copying the variable block under `[data-theme="mytheme"]` and setting
`data-theme` in `ui/index.html` (or the Settings modal). Dev mode reloads CSS instantly.

## Add a tool

* **MCP server**: put it in `data/mcps.json` under `mcpServers`, then toggle it per bot
  in Edit → Tools & MCPs. It is wired into that bot's `pi/mcp.json` only.
* **Built-in app tool**: add a tool to `core/mcp/hypruse.mjs`'s `TOOLS` array (same
  pattern as `hypr_launch`) or make a small MCP module and register it in `core/mcp.mjs`.
* **Behavior-level hook** (blocking, rewriting): a Pi extension in
  `core/extensions/` — `isolation-guard.mjs` is the worked example.

## Add an API lane

`data/lanes.json`:

```json
[{ "id": "mylane", "name": "My lane", "baseUrl": "https://host/v1",
   "api": "openai-completions", "keyEnv": "MYLANE_API_KEY",
   "models": [{ "id": "model-id", "name": "Model" }] }]
```

The key itself lives in an env file (`~/.config/opencode/env`, `~/.hermes/.env`, or a
per-bot `lane.env` with mode 600). The app only ever stores the env var name.

## Customize the UI

`ui/app.js` is one module with small named functions (`renderBots`, `renderThread`,
`openBotEditor`, …). Change markup there; no rebuild needed in dev.
