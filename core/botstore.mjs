// Bot registry. A bot is a folder + a config entry. Plain files, editable by hand.
//
// data/bots/<id>/
//   bot.json      identity + config (name, avatar, type, lane, mcps, toggles)
//   SOUL.md       who the bot is (replaces pi's system prompt tail / injected as instructions)
//   MEMORY.md     what the bot has learned (bot-owned, appended by the bot itself)
//   workspace/    the bot's cwd
//   pi/           isolated PI_CODING_AGENT_DIR for API bots
//   sessions/     driver session state
//   obscura/      per-bot browser profile
//   conversations/<conv>.jsonl
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure, id, readJson, writeJson, readText, writeText } from "./util.mjs";

export const BOTS_DIR = path.join(DATA, "bots");

// Silhouettes must be distinct per bot, so they are assigned at creation time and
// stored in bot.json rather than derived (8 shapes, then reuse with other colours).
export const SHAPE_KEYS = ["hex", "wedge", "squircle", "tablet", "pebble", "blob", "teardrop", "cloud"];

export function nextShape() {
  const used = new Set(listBots().map((b) => b.avatarShape).filter(Boolean));
  return SHAPE_KEYS.find((k) => !used.has(k)) || SHAPE_KEYS[used.size % SHAPE_KEYS.length];
}

export const DEFAULTS = {
  type: "api-pi",
  model: "tokenrouter/deepseek/deepseek-v4.1-flash-1214-free",
  thinking: "medium",
  avatar: null, // data URI or path; UI falls back to a real provider icon
  orchestrator: false,
  computer: { hypruse: true, obscura: true, chrome: true },
  composio: { entityId: null, toolkits: [] },
  mcps: [],
  skills: ["council"],
};

export function botPaths(botId) {
  const dir = path.join(BOTS_DIR, botId);
  return {
    dir,
    config: path.join(dir, "bot.json"),
    soul: path.join(dir, "SOUL.md"),
    memory: path.join(dir, "MEMORY.md"),
    workspace: path.join(dir, "workspace"),
    pi: path.join(dir, "pi"),
    sessions: path.join(dir, "sessions"),
    obscura: path.join(dir, "obscura"),
    convos: path.join(dir, "conversations"),
  };
}

export function listBots() {
  ensure(BOTS_DIR);
  return fs
    .readdirSync(BOTS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => readJson(path.join(BOTS_DIR, d.name, "bot.json"), null))
    .filter(Boolean)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.name.localeCompare(b.name));
}

export function getBot(botId) {
  const cfg = readJson(path.join(BOTS_DIR, botId, "bot.json"), null);
  if (!cfg) throw new Error(`no such bot: ${botId}`);
  return cfg;
}

export function createBot(input = {}) {
  const botId = input.id || id("bot");
  const cfg = {
    id: botId,
    name: input.name || "New bot",
    avatar: input.avatar ?? DEFAULTS.avatar,
    avatarShape: input.avatarShape || nextShape(),
    avatarColor: input.avatarColor || null,
    type: input.type || DEFAULTS.type,
    description: input.description || "",
    model: input.model || DEFAULTS.model,
    thinking: input.thinking || DEFAULTS.thinking,
    lane: input.lane || null,
    orchestrator: !!input.orchestrator,
    computer: { ...DEFAULTS.computer, ...(input.computer || {}) },
    composio: { ...DEFAULTS.composio, ...(input.composio || {}) },
    mcps: input.mcps || [],
    skills: input.skills || DEFAULTS.skills,
    driver: input.driver || {},
    createdAt: new Date().toISOString(),
    order: Date.now() % 100000,
  };
  const p = botPaths(botId);
  ensure(p.workspace);
  ensure(p.pi);
  ensure(p.sessions);
  ensure(p.obscura);
  ensure(p.convos);
  writeJson(p.config, cfg);
  writeText(
    p.soul,
    input.soul ||
      `# ${cfg.name}\n\nYou are ${cfg.name}, a bot on Jett's bot workstation.\nBe concise and useful.\n`
  );
  writeText(p.memory, input.memory || `# ${cfg.name} — memory\n\n`);
  return cfg;
}

export function updateBot(botId, patch) {
  const p = botPaths(botId);
  const cfg = getBot(botId);
  const next = {
    ...cfg,
    ...patch,
    id: botId,
    computer: { ...(cfg.computer || {}), ...(patch.computer || {}) },
    composio: { ...(cfg.composio || {}), ...(patch.composio || {}) },
    driver: { ...(cfg.driver || {}), ...(patch.driver || {}) },
  };
  writeJson(p.config, next);
  if (typeof patch.soul === "string") writeText(p.soul, patch.soul);
  if (typeof patch.memory === "string") writeText(p.memory, patch.memory);
  return next;
}

export function deleteBot(botId, { keepFiles = true } = {}) {
  const p = botPaths(botId);
  if (keepFiles) {
    // remove the tile, keep soul/memory/workspace under data/deleted/
    const dest = path.join(DATA, "deleted", `${botId}-${Date.now()}`);
    ensure(path.dirname(dest));
    try {
      fs.renameSync(p.dir, dest);
    } catch {
      return { deleted: false, kept: false };
    }
    return { deleted: true, keptAt: dest };
  }
  fs.rmSync(p.dir, { recursive: true, force: true });
  return { deleted: true, kept: false };
}

export function readSoul(botId) {
  return readText(botPaths(botId).soul);
}
export function readMemory(botId) {
  return readText(botPaths(botId).memory);
}

export function conversations(botId) {
  const dir = botPaths(botId).convos;
  ensure(dir);
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => {
      const convId = f.replace(/\.jsonl$/, "");
      const lines = readText(path.join(dir, f)).split("\n").filter(Boolean);
      let last = null;
      let n = 0;
      for (const l of lines) {
        try {
          const o = JSON.parse(l);
          n++;
          if (o.kind === "message") last = o;
        } catch {}
      }
      const st = fs.statSync(path.join(dir, f));
      return { id: convId, title: last?.text?.slice(0, 60) || "New conversation", messages: n, updatedAt: st.mtime.toISOString() };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
