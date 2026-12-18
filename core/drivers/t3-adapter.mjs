// Adapter-app bot driver: T3 adapters reimplemented behind one interface, keeping the
// quirks that took hours to win. Each adapter is a small strategy; add a new one by
// adding an entry to ADAPTERS.
//
//   deepai    → session-token WebSocket RPC to the DeepAI desktop app (127.0.0.1:3773)
//   capy      → API-first (Particle-1 only), disk-persisted thread mapping, auto-launch
//   freebuff  → PTY-driven CLI, default cwd ~/Projects
//   freeai    → API, present but DISABLED by default (user removed it from T3)
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ensure, readJson } from "../util.mjs";

export const meta = {
  id: "t3-adapter",
  label: "Adapter app (DeepAI / Capy / Freebuff / FreeAI)",
  kind: "adapter",
  description: "Ports of Jett's T3 adapters as native drivers, quirks preserved.",
  acceptsModel: true,
};

const HOME = process.env.HOME;
const ADAPTER_DIR = path.join(HOME, ".local/share/t3-adapters");
const keyFile = (n) => path.join(ADAPTER_DIR, n);

function readSecret(p) {
  try {
    return fs.readFileSync(p, "utf8").trim();
  } catch {
    return null;
  }
}

export const ADAPTERS = {
  deepai: {
    label: "DeepAI",
    models: async () => {
      const cache = readJson(keyFile(".deepai-models-cache.json"), null);
      const list = cache?.models || cache?.availableModels || [];
      if (Array.isArray(list) && list.length) return list.map((m) => ({ id: m.id || m.modelId || m, name: m.name || m.id || m }));
      return [{ id: "deepai/gpt-6.3-astra", name: "Astra (default)" }];
    },
    requires: "DeepAI app running (its local server on 127.0.0.1:3773)",
    tokenFile: keyFile(".deepai-session-token"),
  },
  capy: {
    label: "Capy",
    // Particle-1 ONLY: DeepSeek/GLM via the API are billable and must stay out.
    models: async () => [{ id: "particle/particle-1", name: "Particle-1 (free)" }],
    requires: "Capy app (auto-launched if closed)",
    tokenFile: keyFile(".capy-api-key"),
  },
  freebuff: {
    label: "Freebuff",
    models: async () => [
      { id: "deepseek-v4.1-flash-fast", name: "DeepSeek V4.1 Flash Fast" },
      { id: "deepseek-v4.1-flash-slow", name: "DeepSeek V4.1 Flash Slow" },
      { id: "beam", name: "Beam" },
      { id: "nemotron", name: "Nemotron" },
      { id: "glyph", name: "Glyph" },
      { id: "solar", name: "Solar" },
    ],
    requires: "freebuff CLI on PATH",
  },
  freeai: {
    label: "FreeAI (disabled)",
    disabled: true,
    models: async () => [
      { id: "auto/coding:free", name: "Auto Coding (free)" },
      { id: "auto/chat:free", name: "Auto Chat (free)" },
      { id: "auto/reasoning:free", name: "Auto Reasoning (free)" },
    ],
    requires: "FREEAI_API_KEY (user removed this from T3: models are poor)",
    tokenFile: keyFile(".freeai-api-key"),
  },
};

// Talk to the existing adapters as subprocesses over ACP (their native interface).
// This reuses the hard-won quirks verbatim instead of re-deriving them.
export function create(ctx) {
  const { bot, paths, emit } = ctx;
  const which = bot.driver?.adapter || "capy";
  const adapter = ADAPTERS[which];
  const scriptByAdapter = {
    deepai: path.join(ADAPTER_DIR, "deepai-acp"),
    capy: path.join(ADAPTER_DIR, "capy-acp"),
    freebuff: path.join(ADAPTER_DIR, "freebuff-acp"),
    freeai: path.join(ADAPTER_DIR, "freeai-acp"),
  };
  let proc = null;
  let buf = "";
  let reqN = 0;
  const pending = new Map();
  let sessionId = null;
  let status = "idle";
  let settle = null;
  let streamId = null;
  let runText = "";

  const setStatus = (s, detail) => {
    status = s;
    emit({ type: "status", status: s, detail });
  };

  function send(o) {
    if (proc) proc.stdin.write(JSON.stringify(o) + "\n");
  }
  function request(method, params, timeoutMs = 300000) {
    const id = `a${++reqN}`;
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        pending.delete(id);
        resolve({ error: { message: "timeout" } });
      }, timeoutMs);
      pending.set(id, (r) => {
        clearTimeout(t);
        resolve(r);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  }

  function handle(msg) {
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg.error ? { error: msg.error } : msg.result);
      pending.delete(msg.id);
      return;
    }
    if (msg.method === "session/update") {
      const u = msg.params?.update || {};
      if (u.sessionUpdate === "agent_message_chunk") {
        const t = u.content?.type === "text" ? u.content.text : "";
        if (!streamId) {
          streamId = `m_${Date.now().toString(36)}`;
          emit({ type: "delta_start", messageId: streamId });
        }
        runText += t;
        emit({ type: "delta", messageId: streamId, text: t });
      }
    }
  }

  async function ensure() {
    if (proc && sessionId) return;
    if (adapter.disabled) throw new Error(`${adapter.label} is disabled (models are poor; kept off by default)`);
    setStatus("starting");
    const launch = scriptByAdapter[which];
    if (!fs.existsSync(launch)) throw new Error(`adapter script missing: ${launch}`);
    proc = spawn(launch, [], { cwd: paths.workspace, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, BOTWS_BOT_ID: bot.id } });
    proc.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        try {
          handle(JSON.parse(line));
        } catch {}
      }
    });
    proc.stderr.on("data", (d) => ctx.log(`${which}:`, String(d).slice(0, 300)));
    proc.on("exit", () => {
      proc = null;
      sessionId = null;
      if (settle) settle();
      setStatus("idle");
    });
    const init = await request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 30000);
    if (init?.error) throw new Error(init.error.message);
    const s = await request("session/new", { cwd: paths.workspace, mcpServers: [] }, 60000);
    if (s?.error) throw new Error(s.error.message);
    sessionId = s.sessionId;
    const model = bot.model || s.models?.currentModelId;
    if (model) await request("session/set_config_option", { sessionId, configId: "model", value: model }, 15000);
    setStatus("idle");
  }

  return {
    get status() {
      return status;
    },
    adapter,
    async send({ text }) {
      await ensure();
      setStatus("working");
      runText = "";
      const done = new Promise((r) => (settle = r));
      const r = await request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, 15 * 60 * 1000);
      const textOut = r?.error ? `(${which} error: ${r.error.message})` : runText.trim() || "(no reply)";
      const outId = streamId || `m_${Date.now().toString(36)}`;
      if (streamId) emit({ type: "assistant_done", messageId: streamId });
      emit({ type: "message", message: { id: outId, role: "assistant", text: textOut, at: new Date().toISOString() } });
      streamId = null;
      if (r?.error) {
        setStatus("error", r.error.message);
        return { ok: false, error: r.error.message };
      }
      setStatus("idle");
      return { ok: true };
    },
    async stop() {
      send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
      return { ok: true };
    },
    async listModels() {
      return adapter.models();
    },
    async dispose() {
      if (!proc) return;
      try {
        proc.stdin.end();
      } catch {}
      try {
        proc.kill("SIGTERM");
      } catch {}
      proc = null;
    },
  };
}
