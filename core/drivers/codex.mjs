// Codex bot driver — the T3 Code path, ported: spawn the official `codex app-server`
// over stdio with Jett's existing logged-in CLI, using the JSON-RPC protocol
// (initialize → thread/start → turn/start, streaming item/agentMessage/delta).
// No private APIs, no token scraping.
import { spawn } from "node:child_process";

export const meta = {
  id: "codex",
  label: "Codex (app-server)",
  kind: "harness",
  description: "Drives the local `codex app-server` exactly as T3 Code does, with your existing ChatGPT login.",
  acceptsModel: true,
};

export function create(ctx) {
  const { bot, paths, emit } = ctx;
  let proc = null;
  let buf = "";
  let reqN = 0;
  const pending = new Map();
  let threadId = null;
  let status = "idle";
  let settle = null;
  let streamId = null;

  const setStatus = (s, detail) => {
    status = s;
    emit({ type: "status", status: s, detail });
  };

  function send(obj) {
    proc.stdin.write(JSON.stringify(obj) + "\n");
  }
  function request(method, params = {}, timeoutMs = 120000) {
    const id = ++reqN;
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
    const m = msg.method || "";
    const p = msg.params || {};
    if (m === "item/agentMessage/delta") {
      if (!streamId) {
        streamId = `m_${Date.now().toString(36)}`;
        emit({ type: "delta_start", messageId: streamId });
      }
      emit({ type: "delta", messageId: streamId, text: p.delta || "" });
    } else if (m === "item/started" || m === "item/completed") {
      const item = p.item || {};
      if (item.type === "agentMessage" && m === "item/completed") {
        const id = streamId || `m_${Date.now().toString(36)}`;
        emit({ type: "message", message: { id, role: "assistant", text: item.text || "", at: new Date().toISOString() } });
        streamId = null;
      } else if (item.type === "commandExecution" || item.type === "mcpToolCall" || item.type === "fileChange") {
        emit({
          type: "tool",
          state: m === "item/completed" ? (item.status === "failed" ? "error" : "end") : "start",
          name: item.type === "mcpToolCall" ? item.tool : item.type === "commandExecution" ? item.command : item.type,
          input: item.arguments || item.command || undefined,
          output: item.aggregatedOutput || item.result || undefined,
        });
      }
    } else if (m === "turn/completed") {
      setStatus("idle");
      if (settle) {
        settle(p.turn || {});
        settle = null;
      }
    } else if (m === "error" || m === "turn/error") {
      emit({ type: "notice", text: `codex: ${p.message || JSON.stringify(p).slice(0, 300)}`, level: "error" });
    }
  }

  async function ensure() {
    if (proc && threadId) return;
    setStatus("starting");
    // T3's codexAppServerArgs: app-server plus thread_unload_delay_secs=0 (>=0.154.0).
    proc = spawn("codex", ["app-server", "-c", "thread_unload_delay_secs=0"], {
      cwd: paths.workspace,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, BOTWS_BOT_ID: bot.id },
    });
    proc.on("error", (e) => {
      ctx.log("codex spawn error:", e.message);
      const message = e.code === "ENOENT" ? "codex CLI was not found on PATH" : `codex failed to start: ${e.message}`;
      for (const [id, cb] of [...pending]) {
        pending.delete(id);
        cb({ error: { message } });
      }
      proc = null;
      threadId = null;
      if (settle) {
        settle({});
        settle = null;
      }
      setStatus("error", message);
    });
    proc.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        try {
          handle(JSON.parse(line));
        } catch {}
      }
    });
    proc.stderr.on("data", (d) => ctx.log("codex:", String(d).slice(0, 300)));
    proc.on("exit", () => {
      proc = null;
      threadId = null;
      if (settle) settle({});
      setStatus("idle");
    });
    const init = await request("initialize", { clientInfo: { name: "bot-workstation", version: "0.1.0" }, capabilities: {} }, 30000);
    if (init?.error) throw new Error(init.error.message);
    send({ jsonrpc: "2.0", method: "initialized", params: {} });
    const th = await request(
      "thread/start",
      { cwd: paths.workspace, model: bot.model, ...(bot.thinking ? { reasoningEffort: bot.thinking } : {}) },
      60000
    );
    if (th?.error) throw new Error(th.error.message);
    threadId = th.thread?.id;
    setStatus("idle");
  }

  return {
    get status() {
      return status;
    },
    async send({ text }) {
      await ensure();
      setStatus("working");
      const done = new Promise((r) => (settle = r));
      const r = await request("turn/start", { threadId, input: [{ type: "text", text }] }, 30000);
      if (r?.error) {
        setStatus("error", r.error.message);
        return { ok: false, error: r.error.message };
      }
      await Promise.race([done, new Promise((res) => setTimeout(() => res({ timeout: true }), 20 * 60 * 1000))]);
      return { ok: true };
    },
    async stop() {
      if (!proc || !threadId) return { ok: true };
      return request("turn/interrupt", { threadId }, 10000);
    },
    async listModels() {
      await ensure();
      const r = await request("model/list", {}, 20000);
      return (r?.data || []).map((m) => ({ id: m.id || m.model, name: m.displayName || m.id, provider: "codex", raw: { reasoning: m.supportedReasoningEfforts } }));
    },
    async setModel(model) {
      if (!proc) await ensure();
      if (!threadId) return { error: { message: "no thread" } };
      return request("thread/settings/update", { threadId, model }, 20000);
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
      threadId = null;
    },
  };
}
