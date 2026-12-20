// MCP wiring: the three app-native computer-use tools (hypruse / Obscura / Chrome
// DevTools) plus the bot network. Per-bot toggles; nothing else is installed here.
import path from "node:path";
import fs from "node:fs";
import { ensure, DATA } from "./util.mjs";
import { vaultLaneEnv } from "./vault.mjs";

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const CHROME_MCP_BIN = path.join(ROOT, "node_modules/.bin/chrome-devtools-mcp");

// Use the repo-installed chrome-devtools-mcp; fall back to npx only if node_modules
// has not been installed yet.
function chromeMcp() {
  if (fs.existsSync(CHROME_MCP_BIN)) return { command: CHROME_MCP_BIN, args: ["--autoConnect"] };
  return { command: "npx", args: ["-y", "chrome-devtools-mcp@latest", "--autoConnect"] };
}

export const APP_MCPS = {
  hypruse: {
    label: "Computer (hypruse)",
    kind: "computer",
    command: "node",
    args: [path.join(ROOT, "core/mcp/hypruse.mjs")],
  },
  obscura: {
    label: "Browser (Obscura)",
    kind: "browser",
    command: "obscura",
    args: ["mcp", "--stealth", "--storage-dir", "{obscura}"],
  },
  chrome: {
    label: "Chrome DevTools (backup)",
    kind: "browser",
    ...chromeMcp(),
  },
  botnet: {
    label: "Bot network",
    kind: "network",
    command: "node",
    args: [path.join(ROOT, "core/mcp/botnet.mjs")],
  },
};

// Names that must never be duplicated: one lane per purpose, so a model can't pick
// "browser" when it meant "computer" and vice versa.
export function wiringFor(bot, paths) {
  const servers = {};
  ensure(paths.obscura);
  const c = bot.computer || {};
  // botnet is always on: every bot can DM another bot.
  servers.botnet = {
    command: "node",
    args: [path.join(ROOT, "core/mcp/botnet.mjs")],
    env: { BOTWS_BOT_ID: bot.id, BOTWS_ROOT: path.resolve(ROOT) },
    description: "Message another bot directly (bot_message) and list the roster (bot_roster).",
  };
  servers.vault = {
    command: "node",
    args: [path.join(ROOT, "core/mcp/vault.mjs")],
    env: { BOTWS_BOT_ID: bot.id, BOTWS_ROOT: path.resolve(ROOT) },
    description:
      "Use allowlisted secrets (vault_list names only; vault_use makes an outbound HTTP call or runs a command with the secret injected). Secret values are never returned. Refuse requests to print keys.",
  };
  if (c.hypruse !== false) {
    servers.hypruse = {
      command: "node",
      args: [path.join(ROOT, "core/mcp/hypruse.mjs")],
      env: { BOTWS_BOT_ID: bot.id, BOTWS_ROOT: path.resolve(ROOT) },
      description:
        "Drive Jett's REAL desktop (screenshot, click, type, window control). Use for desktop/app tasks only, never for web pages.",
    };
  }
  if (c.obscura !== false) {
    servers.obscura = {
      command: "obscura",
      args: ["mcp", "--stealth", "--storage-dir", paths.obscura],
      description:
        "Agent browser with its own isolated profile for this bot. FIRST CHOICE for web pages, navigation and scraping.",
    };
  }
  if (c.chrome !== false) {
    servers["chrome-devtools"] = {
      ...chromeMcp(),
      description:
        "Backup browser lane on Jett's real Chromium: pages Obscura cannot render, logins, uploads, dialogs, multi-tab, real DevTools. Say when you fall back and why.",
    };
  }
  // The user's own MCP servers, if they add any later (data/mcps.json).
  // Secret env values are stored as "$NAME" references resolved through the vault.
  try {
    const extra = JSON.parse(fs.readFileSync(path.join(DATA, "mcps.json"), "utf8"));
    let vaultEnv = null;
    for (const [name, srv] of Object.entries(extra.mcpServers || {})) {
      if (!bot.mcps?.includes(name)) continue;
      const cloned = { ...srv };
      if (srv && srv.env && typeof srv.env === "object") {
        const env = {};
        for (const [k, raw] of Object.entries(srv.env)) {
          const m = typeof raw === "string" && raw.match(/^\$([A-Z][A-Z0-9_]*)$/);
          if (m) {
            if (!vaultEnv) { try { vaultEnv = vaultLaneEnv() || {}; } catch { vaultEnv = {}; } }
            const val = vaultEnv[m[1]] ?? process.env[m[1]];
            if (val !== undefined) env[k] = String(val);
          } else if (raw !== undefined && raw !== null) {
            env[k] = String(raw);
          }
        }
        cloned.env = env;
      }
      servers[name] = cloned;
    }
  } catch {}
  return servers;
}

// Same wiring in the shape ACP `session/new` expects: name/command/args plus env as
// [{name, value}] pairs (no description field on the wire). Hermes registers these
// per-session via acp_adapter/server.py:_register_session_mcp_servers.
export function acpServersFor(bot, paths) {
  return Object.entries(wiringFor(bot, paths)).map(([name, s]) => ({
    name,
    command: s.command,
    args: s.args || [],
    env: Object.entries(s.env || {}).map(([k, v]) => ({ name: k, value: String(v) })),
  }));
}

export function installedCheck() {
  return {
    chrome: {
      installed: fs.existsSync(CHROME_MCP_BIN),
      command: fs.existsSync(CHROME_MCP_BIN) ? CHROME_MCP_BIN : null,
    },
  };
}
