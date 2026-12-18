// CLI harness bot: generic ACP command (Antigravity, Codex-via-acp, any ACP harness)
// or a plain terminal command (PTY, user drives it in the pane).
//
// Antigravity follows T3 Code exactly: spawn `agy acp --gemini-dir <profile>
// --app-data-dir antigravity-acp` with T3's env allowlist and a per-bot isolated
// profile. The existing OAuth token from T3's provider profile (or
// ~/.gemini/antigravity-cli) is copied locally at 0600 — no token scraping, no
// private APIs, always the same public ACP server that T3 launches.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAcpClient } from "../acp-client.mjs";

export const meta = {
  id: "cli-acp",
  label: "CLI harness (ACP / terminal)",
  kind: "harness",
  description:
    "Drives an installed CLI over ACP (Antigravity, generic ACP) or shows its real terminal (any harness). Never reverse-engineers APIs.",
  acceptsModel: true,
};

const AGY_BIN = path.join(os.homedir(), ".local/bin/agy");
const AGY_DEFAULT = fs.existsSync(AGY_BIN) ? AGY_BIN : "agy";

export const PRESETS = {
  antigravity: {
    label: "Antigravity",
    command: AGY_DEFAULT,
    mode: "acp",
    env: {},
    note: "T3 Code's exact launch: `agy acp --gemini-dir <bot profile> --app-data-dir antigravity-acp` with the local OAuth login.",
  },
  "antigravity-agy": {
    label: "Antigravity (agy, terminal)",
    command: AGY_DEFAULT,
    mode: "terminal",
    note: "Real PTY terminal — drive it yourself.",
  },
  opencode: {
    label: "OpenCode (ACP)",
    command: "opencode",
    args: ["acp"],
    mode: "acp",
    note: "Free DeepSeek lane lives here; isolated with OPENCODE_CONFIG_DIR + XDG dirs.",
    isolateEnv: true,
  },
  "generic-acp": {
    label: "Generic ACP command",
    command: "",
    mode: "acp",
    note: "Any harness that speaks ACP over stdio.",
  },
  "generic-terminal": {
    label: "Generic terminal command",
    command: "",
    mode: "terminal",
    note: "A real PTY in the bot pane; chat abstraction not available.",
  },
};

// T3's Antigravity env allowlist/denylist (`qk` in server-Ie9T7x7j.mjs). We inherit
// the host env minus these names, then add T3's mandatory vars — same as
// antigravityEnvironment(profile, hostEnv, auth).
export const ANTIGRAVITY_STRIP_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
];


function findAntigravitySource() {
  const cands = [];
  const add = (tokenPath) => {
    try {
      const st = fs.statSync(tokenPath);
      if (!st.isFile() || st.size === 0) return;
      cands.push({
        tokenPath,
        dir: path.dirname(tokenPath),
        mtimeMs: st.mtimeMs,
      });
    } catch {}
  };
  // T3 Code provider profiles: ~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp/
  const t3Root = path.join(os.homedir(), ".t3/userdata/providers/antigravity");
  try {
    for (const d of fs.readdirSync(t3Root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      add(path.join(t3Root, d.name, "antigravity-acp", "antigravity-oauth-token"));
    }
  } catch {}
  // Standard Antigravity CLI locations.
  const g = path.join(os.homedir(), ".gemini/antigravity-cli");
  add(path.join(g, "antigravity-acp", "antigravity-oauth-token"));
  add(path.join(g, "antigravity-oauth-token"));
  cands.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return cands[0] || null;
}

function prepareAntigravityProfile(paths, d) {
  const geminiHome = d.geminiHome || path.join(paths.dir, "harness/antigravity");
  const appDataDir = path.join(geminiHome, "antigravity-acp");
  fs.mkdirSync(appDataDir, { recursive: true });
  try { fs.chmodSync(geminiHome, 0o700); } catch {}
  const localToken = path.join(appDataDir, "antigravity-oauth-token");
  const localSettings = path.join(appDataDir, "settings.json");
  const src = findAntigravitySource();
  let copied = false;
  if (src) {
    let needCopy = true;
    try {
      needCopy = fs.statSync(localToken).mtimeMs < src.mtimeMs;
    } catch {}
    if (needCopy) {
      fs.copyFileSync(src.tokenPath, localToken);
      try { fs.chmodSync(localToken, 0o600); } catch {}
      copied = true;
    }
    const srcSettings = path.join(src.dir, "settings.json");
    if (fs.existsSync(srcSettings) && !fs.existsSync(localSettings)) {
      try { fs.copyFileSync(srcSettings, localSettings); } catch {}
    }
    // Keep non-secret config parity with T3's profile (plugins/swarm etc.).
    const srcProfile = path.dirname(src.dir);
    const srcConfig = path.join(srcProfile, "config", "config.json");
    const dstConfigDir = path.join(geminiHome, "config");
    const dstConfig = path.join(dstConfigDir, "config.json");
    if (fs.existsSync(srcConfig) && !fs.existsSync(dstConfig)) {
      try {
        fs.mkdirSync(dstConfigDir, { recursive: true });
        fs.copyFileSync(srcConfig, dstConfig);
      } catch {}
    }
  }
  if (!fs.existsSync(localSettings)) {
    try {
      fs.writeFileSync(localSettings, JSON.stringify({ auth: { type: "oauth-personal" } }));
    } catch {}
  }
  return {
    geminiHome,
    appDataDir,
    tokenPath: localToken,
    haveToken: fs.existsSync(localToken),
    sourceToken: src?.tokenPath || null,
    copied,
  };
}

export function create(ctx) {
  const { bot, paths, emit } = ctx;
  const d = bot.driver || {};
  const presetId = PRESETS[d.preset] ? d.preset : "generic-acp";
  const preset = PRESETS[presetId];
  const isAntigravity = presetId === "antigravity" || presetId === "antigravity-agy";
  const agy = isAntigravity ? prepareAntigravityProfile(paths, d) : null;
  const mode = d.mode || preset.mode;
  const command = d.command || preset.command;
  const args =
    d.args ||
    (isAntigravity && mode === "acp"
      ? ["acp", "--gemini-dir", agy.geminiHome, "--app-data-dir", "antigravity-acp"]
      : preset.args || []);
  let client = null;
  let status = "idle";
  let runText = "";

  function env() {
    const base = { BOTWS_BOT_ID: bot.id, ...(preset.env || {}), ...(d.env || {}) };
    if (isAntigravity) {
      base.GEMINI_HOME = agy.geminiHome;
      base.AGY_ACP_FORCE_FILE_STORAGE = "1";
      base.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
      base.PYTHONUNBUFFERED = "1";
      base.ELECTRON_RUN_AS_NODE = "1";
      base.BROWSER = "/bin/false";
      if (mode === "acp") base.SSH_CONNECTION = process.env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0";
    }
    if (preset.isolateEnv || d.isolateEnv) {
      base.OPENCODE_CONFIG_DIR = path.join(paths.dir, "harness/opencode");
      base.XDG_CONFIG_HOME = path.join(paths.dir, "harness/xdg-config");
      base.XDG_DATA_HOME = path.join(paths.dir, "harness/xdg-data");
      base.XDG_STATE_HOME = path.join(paths.dir, "harness/xdg-state");
      base.XDG_CACHE_HOME = path.join(paths.dir, "harness/xdg-cache");
    }
    return base;
  }

  function setStatus(s, detail) {
    status = s;
    emit({ type: "status", status: s, detail });
  }

  function modelItems() {
    const ms = client?.models;
    if (ms?.availableModels?.length) {
      return ms.availableModels.map((m) => ({
        id: m.modelId,
        name: m.name || m.modelId,
        provider: isAntigravity ? "antigravity" : presetId,
      }));
    }
    const cfg = client?.configOptions?.find?.((o) => o.id === "model" || o.category === "model");
    if (cfg?.options?.length) {
      return cfg.options.map((o) => ({ id: o.value, name: o.name || o.value, provider: presetId }));
    }
    return [];
  }

  async function ensure() {
    if (!command) throw new Error("no command configured for this CLI bot");
    if (mode === "terminal") return null; // the UI drives the PTY through the app
    if (isAntigravity && !agy.haveToken) {
      throw new Error(
        "Antigravity is not signed in: no antigravity-oauth-token found in T3's provider profile or ~/.gemini/antigravity-cli. Sign in to Antigravity in T3 Code first."
      );
    }
    if (client) return client;
    setStatus("starting");
    client = createAcpClient({
      command,
      args,
      cwd: paths.workspace,
      env: env(),
      stripEnv: isAntigravity ? ANTIGRAVITY_STRIP_ENV : [],
      onEvent: (u) => {
        if (u.sessionUpdate === "agent_message_chunk") {
          const t = u.content?.type === "text" ? u.content.text : "";
          if (t) {
            runText += t;
            emit({ type: "delta", messageId: "cli-live", text: t });
          }
        } else if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
          emit({ type: "tool", state: u.status === "completed" ? "end" : "start", name: u.title || u.kind || "tool", input: u.rawInput, output: u.rawOutput });
        } else if (u.sessionUpdate === "proc_exit") {
          client = null;
          setStatus("idle");
        }
      },
      log: ctx.log,
    });
    const init = await client.start();
    if (init?.error) {
      setStatus("error", init.error.message);
      const e = new Error(init.error.message);
      client = null;
      throw e;
    }
    await client.newSession(paths.workspace);
    if (isAntigravity) {
      const info = client.info || {};
      emit({
        type: "driver",
        driver: { name: info.name || command, version: info.version || null },
      });
      emit({
        type: "notice",
        text: `Antigravity ACP ready — ${modelItems().map((m) => m.id).slice(0, 2).join(", ") || "no models"} (profile ${agy.geminiHome})`,
        level: "info",
      });
      const ids = modelItems().map((m) => m.id);
      const cfgModel = client.configOptions?.find?.((o) => o.id === "model" || o.category === "model");
      const wanted = bot.model;
      if (wanted && ids.includes(wanted)) {
        const r = await client.setModel(wanted);
        if (r?.error) emit({ type: "notice", text: `model ${wanted} not applied: ${r.error.message}`, level: "warn" });
      } else if (wanted && cfgModel?.options?.some((o) => o.value === wanted)) {
        const r = await client.setConfigOption("model", wanted);
        if (r?.error) emit({ type: "notice", text: `model ${wanted} not applied: ${r.error.message}`, level: "warn" });
      }
    }
    setStatus("idle");
    return client;
  }

  return {
    get status() {
      return status;
    },
    get antigravity() {
      return agy ? { geminiHome: agy.geminiHome, tokenAvailable: agy.haveToken, copied: agy.copied } : null;
    },
    async send({ text }) {
      if (mode === "terminal") {
        return { ok: false, error: "terminal bot: use the Terminal tab — chat is not available for this harness." };
      }
      await ensure();
      setStatus("working");
      runText = "";
      emit({ type: "delta_start", messageId: "cli-live" });
      const r = await client.prompt(null, text);
      const textOut = r?.error ? `(${command} error: ${r.error.message})` : runText.trim() || "(no reply)";
      emit({ type: "assistant_done", messageId: "cli-live" });
      emit({ type: "message", message: { id: `m_${Date.now().toString(36)}`, role: "assistant", text: textOut, at: new Date().toISOString() } });
      if (r?.error) {
        setStatus("error", r.error.message);
        return { ok: false, error: r.error.message };
      }
      setStatus("idle");
      return { ok: true, reply: textOut };
    },
    async stop() {
      await client?.cancel();
      return { ok: true };
    },
    async listModels() {
      if (mode === "terminal") return [];
      await ensure();
      return modelItems();
    },
    async setModel(model) {
      if (!client) await ensure();
      const ids = modelItems().map((m) => m.id);
      if (ids.includes(model)) return client?.setModel(model);
      const cfgModel = client?.configOptions?.find?.((o) => o.id === "model" || o.category === "model");
      if (cfgModel?.options?.some((o) => o.value === model)) return client?.setConfigOption("model", model);
      return { error: { message: `model ${model} is not offered by this harness` } };
    },
    async dispose() {
      await client?.dispose();
      client = null;
    },
    terminal:
      mode === "terminal"
        ? { command, args, env: env(), cwd: paths.workspace, ...(isAntigravity ? { stripEnv: ANTIGRAVITY_STRIP_ENV } : {}) }
        : null,
  };
}
