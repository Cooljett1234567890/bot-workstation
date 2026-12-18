// CLI harness bot: generic ACP command (Antigravity, Codex-via-acp, any ACP harness)
// or a plain terminal command (PTY, user drives it in the pane).
//
// Antigravity follows T3 Code exactly: spawn `antigravity-acp` with the workspace as
// cwd and its state dir passthrough. No private APIs, no token scraping — this is the
// same local ACP server T3 launches, using Jett's existing login.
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

export const PRESETS = {
  antigravity: {
    label: "Antigravity",
    command: "antigravity-acp",
    mode: "acp",
    env: {},
    note: "Same local ACP server T3 Code uses; state under ~/.gemini/antigravity-cli.",
  },
  "antigravity-agy": {
    label: "Antigravity (agy, terminal)",
    command: "agy",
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

export function create(ctx) {
  const { bot, paths, emit } = ctx;
  const d = bot.driver || {};
  const preset = PRESETS[d.preset] || PRESETS["generic-acp"];
  const command = d.command || preset.command;
  const mode = d.mode || preset.mode;
  const args = d.args || preset.args || [];
  let client = null;
  let status = "idle";
  let runText = "";

  function env() {
    const base = { BOTWS_BOT_ID: bot.id, ...(preset.env || {}), ...(d.env || {}) };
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

  async function ensure() {
    if (!command) throw new Error("no command configured for this CLI bot");
    if (mode === "terminal") return null; // the UI drives the PTY through the app
    if (client) return client;
    setStatus("starting");
    client = createAcpClient({
      command,
      args,
      cwd: paths.workspace,
      env: env(),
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
      throw new Error(init.error.message);
    }
    await client.newSession(paths.workspace);
    setStatus("idle");
    return client;
  }

  return {
    get status() {
      return status;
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
      return { ok: true };
    },
    async stop() {
      await client?.cancel();
      return { ok: true };
    },
    async setModel(model) {
      return client?.setModel(model);
    },
    async dispose() {
      await client?.dispose();
      client = null;
    },
    terminal: mode === "terminal" ? { command, args, env: env(), cwd: paths.workspace } : null,
  };
}
