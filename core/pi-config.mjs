// Per-bot Pi config generation. The app owns these files; they live in the bot's own
// isolated agent dir so two bots can never share a model list, key, MCP set or session.
import fs from "node:fs";
import path from "node:path";
import { ensure, writeJson, writeText, readText } from "./util.mjs";
import { resolveKeyEnv, PRESETS } from "./lanes.mjs";
import { wiringFor } from "./mcp.mjs";
import { rosterSync, orchestratorPrompt } from "./orchestrator.mjs";

function findPreset(modelId) {
  // model id is "lane/modelId" OR "modelId" resolved from lane config
  const [maybeLane, ...rest] = modelId.split("/");
  const lane = PRESETS.find((p) => p.id === maybeLane);
  if (lane && rest.length) return { lane, model: rest.join("/") };
  return { lane: null, model: modelId };
}

// Resolve which lane a bot's model string belongs to.
export function resolveLane(bot, laneConfig) {
  if (laneConfig) return laneConfig;
  const id = bot.lane || bot.model.split("/")[0];
  const lane = PRESETS.find((p) => p.id === id) || null;
  return lane;
}

export function modelParts(bot, laneConfig) {
  const lane = resolveLane(bot, laneConfig);
  if (lane) {
    const prefix = `${lane.id}/`;
    const model = bot.model.startsWith(prefix) ? bot.model.slice(prefix.length) : bot.model;
    return { lane, model, fullId: `${lane.id}/${model}` };
  }
  // custom lane from bot.driver
  const d = bot.driver || {};
  return {
    lane: {
      id: d.laneId || "custom",
      name: d.laneName || "Custom",
      baseUrl: d.baseUrl,
      api: d.api || "openai-completions",
      keyEnv: d.keyEnv,
      models: [{ id: bot.model, name: bot.model }],
    },
    model: bot.model,
    fullId: bot.model,
  };
}

export function writePiConfig(bot, paths) {
  const { lane, model } = modelParts(bot, bot.driver?.lane);
  ensure(paths.pi);
  const providers = {};
  const providerId = lane.id;

  const key = lane.keyEnv ? resolveKeyEnv(lane.keyEnv, path.join(paths.dir, "lane.env"), bot.id) : undefined;
  if (lane.baseUrl) {
    providers[providerId] = {
      name: lane.name || providerId,
      baseUrl: lane.baseUrl,
      api: lane.api || "openai-completions",
      // Reference the env var; never inline the key.
      ...(lane.keyEnv ? { apiKey: `$${lane.keyEnv}` } : {}),
      authHeader: true,
      models: (lane.models || []).map((m) => ({ id: m.id, name: m.name || m.id })),
    };
  }

  writeJson(path.join(paths.pi, "models.json"), {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers,
  });

  writeJson(path.join(paths.pi, "auth.json"), {});
  writeJson(path.join(paths.pi, "mcp.json"), { mcpServers: wiringFor(bot, paths) });

  writeJson(path.join(paths.pi, "settings.json"), {
    quietStartup: true,
    defaultProvider: lane.id,
    defaultModel: model,
    defaultThinkingLevel: bot.thinking || "medium",
  });

  // Identity: SOUL.md replaces pi's default system prompt; MEMORY.md is appended context.
  const soul = readText(paths.soul);
  writeText(path.join(paths.pi, "SYSTEM.md"), soul);
  writeText(
    path.join(paths.pi, "APPEND_SYSTEM.md"),
    [
      "## Memory",
      `Your long-term memory lives at ${paths.memory}. Read it before answering.`,
      "When you learn something worth keeping (including facts another bot told you), append it",
      "to MEMORY.md with a timestamp and, if it came from another bot, note `learned from <bot>`.",
      "Never read or write another bot's files; ask that bot in chat instead.",
      "",
      "## Bot network",
      `You are bot \`${bot.id}\` ("${bot.name}") on Jett's workstation.`,
      "Use the `bot_message` tool to DM another bot (one recipient, then wait for the reply).",
      "The orchestrator may DM several bots in parallel to split work.",
      ...(bot.orchestrator ? ["", orchestratorPrompt(rosterSync())] : []),
    ].join("\n")
  );
  installSkills(bot, paths);
  // AGENTS.md carries the same memory pointer for harnesses that prefer it.
  writeText(path.join(paths.pi, "AGENTS.md"), readMemoryBlock(paths));
  return { lane, model, keyPresent: !!key };
}

function readMemoryBlock(paths) {
  return readText(paths.memory, "");
}

// Drop-in skills: every folder under core/skills/<name>/ with a SKILL.md is copied into
// the bot's isolated pi dir for the skills it enabled. Adding a skill is one folder.
function installSkills(bot, paths) {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "skills");
  const want = bot.skills || [];
  for (const name of want) {
    const src = path.join(root, name, "SKILL.md");
    if (!fs.existsSync(src)) continue;
    const dest = path.join(paths.pi, "skills", name);
    ensure(dest);
    writeText(path.join(dest, "SKILL.md"), readText(src));
  }
}

export function piEnv(bot, paths, base = process.env) {
  const { lane } = modelParts(bot, bot.driver?.lane);
  const mode = bot.computer ? "1" : "0";
  const env = {
    ...base,
    PI_CODING_AGENT_DIR: paths.pi,
    PI_CODING_AGENT_SESSION_DIR: paths.sessions,
    BOTWS_BOT_ID: bot.id,
    BOTWS_BOT_NAME: bot.name,
    BOTWS_COMPUTER: mode,
    BOTWS_ROOT: path.resolve(paths.dir, "../.."),
  };
  const key = lane.keyEnv ? resolveKeyEnv(lane.keyEnv, path.join(paths.dir, "lane.env"), bot.id) : undefined;
  if (lane.keyEnv && key) env[lane.keyEnv] = key;
  return env;
}
