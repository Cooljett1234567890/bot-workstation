// API lanes: provider presets imported from Jett's existing Pi/OpenCode/Hermes setups.
// Keys are NEVER stored here or inlined into bot configs — each lane names an env var
// that is resolved from the user's existing key files at spawn time.
import fs from "node:fs";
import { readJson, writeText, ensure } from "./util.mjs";
import { vaultLaneEnv, botScopedSecretName } from "./vault.mjs";

const HOME = process.env.HOME || "/home/jett";

export const LANE_FILES = [
  `${HOME}/.config/opencode/env`, // OPENROUTER/TOKENROUTER/NVIDIA/RUNCOMPUTER/TERAROUTER
  `${HOME}/.hermes/.env`, // FREEPI/FREEAI/NVIDIA/RUNCOMPUTER/TERAROUTER
];

export const BOT_LANE_FILE = "lane.env"; // per-bot file (mode 600) for keys the user adds

// Linear parsers, first hit wins. Values are read but never logged.
function readKeyValueFiles() {
  const out = {};
  try {
    for (const [k, v] of Object.entries(vaultLaneEnv() || {})) if (v) out[k] = v;
  } catch {}
  for (const f of LANE_FILES) {
    let txt = "";
    try {
      txt = fs.readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const line of txt.split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (!m) continue;
      const [, k, raw] = m;
      let v = raw.trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!out[k]) out[k] = v;
    }
  }
  return out;
}

export function keyAvailability() {
  const fileKeys = readKeyValueFiles();
  const names = new Set([...Object.keys(fileKeys), ...Object.keys(process.env)]);
  const have = {};
  for (const n of names) if (n.endsWith("_API_KEY") || n.endsWith("_KEY")) have[n] = true;
  return { have, fileKeys };
}

export function resolveKeyEnv(name, botLanePath, botId = null) {
  if (!name) return undefined;
  if (process.env[name]) return process.env[name];
  try {
    const env = vaultLaneEnv() || {};
    if (botId) {
      const scoped = env[botScopedSecretName(botId, name)];
      if (scoped) return scoped;
    }
    const v = env[name];
    if (v) return v;
  } catch {}
  if (botLanePath) {
    const bot = readKeyValueFileSafe(botLanePath);
    if (bot[name]) return bot[name];
  }
  const { fileKeys } = keyAvailability();
  return fileKeys[name];
}

function readKeyValueFileSafe(p) {
  try {
    const txt = fs.readFileSync(p, "utf8");
    const out = {};
    for (const line of txt.split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
      if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
    }
    return out;
  } catch {
    return {};
  }
}

// Presets are data, not code: edit this file or drop a JSON override in
// data/lanes.json to add a lane. `key` is an ENV NAME, never a value.
export const PRESETS = [
  {
    id: "tokenrouter",
    name: "TokenRouter",
    baseUrl: "https://api.tokenrouter.com/v1",
    api: "openai-completions",
    keyEnv: "TOKENROUTER_API_KEY",
    models: [
      { id: "deepseek/deepseek-v4.1-flash-1214-free", name: "DeepSeek 1214 (free)" },
      { id: "deepseek/deepseek-v4.1-flash-1017-free", name: "DeepSeek 1017 (free)" },
      { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    api: "openai-completions",
    keyEnv: "OPENROUTER_API_KEY",
    models: [
      { id: "z-ai/glm-5.3:free", name: "GLM-5.3 (free)" },
      { id: "meta/muse-ember-1.1:free", name: "Muse Ember 1.1 (free)" },
    ],
  },
  {
    id: "nvidia",
    name: "NVIDIA NIM",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    api: "openai-completions",
    keyEnv: "NVIDIA_API_KEY",
    models: [{ id: "z-ai/glm-5.3-flash", name: "GLM-5.3-Flash" }],
  },
  {
    id: "runcomputer",
    name: "RunComputer",
    baseUrl: "https://api.runcomputer.id/v1",
    api: "openai-completions",
    keyEnv: "RUNCOMPUTER_API_KEY",
    models: [{ id: "deepseek-v4.1-flash-1214-free", name: "DeepSeek 1214 (free)" }],
  },
  {
    id: "terarouter",
    name: "TeraRouter",
    baseUrl: "https://api.terarouter.xyz/v1",
    api: "openai-completions",
    keyEnv: "TERAROUTER_API_KEY",
    models: [{ id: "deepseek-v4.1-flash-1214:free", name: "DeepSeek 1214 (free)" }],
  },
  {
    id: "freepi",
    name: "FreePi",
    baseUrl: "https://inference.freepi.ai/v1",
    api: "openai-completions",
    keyEnv: "FREEPI_API_KEY",
    models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek v4.1 Flash" }],
  },
  {
    id: "commandcode",
    name: "Command Code (DeepSeek lane)",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    api: "openai-completions",
    keyEnv: "COMMANDCODE_API_KEY", // not present in env -> lane shows as dormant
    dormant: true,
    models: [
      { id: "recursive/flint-v1.1:free", name: "Flint 1.1 (free)" },
      { id: "reflection/beam-contributor:free", name: "Beam Contributor (free)" },
      { id: "stealth/crux-alpha:free", name: "Crux Alpha (free)" },
      { id: "stealth/glyph-cluster:free", name: "Glyph Cluster (free)" },
      { id: "subquadratic/subq-savant-1.4:free", name: "SubQ Savant 1.4 (free)" },
    ],
  },
];

export function lanes() {
  const { have } = keyAvailability();
  const custom = readJson(`${process.cwd()}/data/lanes.json`, []) || [];
  const all = [...PRESETS, ...(Array.isArray(custom) ? custom : [])];
  return all.map((l) => {
    const ready = !!have[l.keyEnv];
    return { ...l, ready: ready && !l.dormant, dormant: l.dormant || !ready, custom: !PRESETS.includes(l) };
  });
}

// Write/merge a lane preset into a user override file (data/lanes.json).
export function upsertCustomLane(lane) {
  const p = `${process.cwd()}/data/lanes.json`;
  const cur = readJson(p, []) || [];
  const i = cur.findIndex((l) => l.id === lane.id);
  if (i >= 0) cur[i] = lane;
  else cur.push(lane);
  ensure(`${process.cwd()}/data`);
  writeText(p, JSON.stringify(cur, null, 2));
  return cur;
}
