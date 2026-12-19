// API bot driver: one Pi subprocess per bot in RPC mode (JSONL over stdio), with the
// bot's own isolated agent dir. Nothing is shared between bots except the app core.
import { spawn } from "node:child_process";
import path from "node:path";
import { writePiConfig, piEnv, modelParts } from "../pi-config.mjs";
import { ensure, appendJsonl } from "../util.mjs";

export const meta = {
  id: "api-pi",
  label: "API bot (embedded Pi)",
  kind: "api",
  description: "Your own API lane, driven by a private Pi process. Own models.json, keys, MCPs, sessions.",
  acceptsModel: true,
};

export function create(ctx) {
  const { bot, paths, emit } = ctx;
  let proc = null;
  let buf = "";
  let pending = new Map();
  let reqN = 0;
  let streaming = null; // { messageId, text }
  let currentConv = null;
  let status = "idle";
  let settleResolve = null;
  let cancelTurn = null;
  let lastError = null;

  function setStatus(s, detail) {
    status = s;
    emit({ type: "status", status: s, detail });
  }

  async function ensureProc() {
    if (proc) return proc;
    const cfg = writePiConfig(bot, paths);
    const env = piEnv(bot, paths);
    setStatus("starting");
    const guard = path.join(path.resolve(new URL("../..", import.meta.url).pathname), "core/extensions/isolation-guard.mjs");
    const approvalGate = path.join(path.resolve(new URL("../..", import.meta.url).pathname), "core/extensions/approval-gate.mjs");
    const args = [
      "--mode",
      "rpc",
      "-e", guard,
      "-e", approvalGate,
      "--agent-dir",
      paths.pi,
      "--session-dir",
      paths.sessions,
      "--provider",
      cfg.lane.id,
      "--model",
      cfg.model,
      "--thinking",
      bot.thinking || "medium",
      "--approve", // the bot's own workspace is trusted
    ];
    if (bot.skills?.length) {
      for (const s of bot.skills) {
        const p = path.join(paths.dir, "skills", s);
        // fall back to the workstation's drop-in skills folder
        args.push("--skill", p);
      }
    }
    if (cfg.lane.keyEnv && !env[cfg.lane.keyEnv]) {
      setStatus("error", `lane key missing: ${cfg.lane.keyEnv} (bot is dormant until the key exists in your env)`);
      throw new Error(`no API key for lane ${cfg.lane.id} (${cfg.lane.keyEnv})`);
    }
    proc = spawn("pi", args, { cwd: paths.workspace, env, stdio: ["pipe", "pipe", "pipe"] });
    proc.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let rec;
        try {
          rec = JSON.parse(line);
        } catch {
          continue;
        }
        handleRecord(rec);
      }
    });
    proc.stderr.on("data", (d) => {
      lastError = String(d).slice(0, 2000);
      ctx.log("pi stderr:", String(d).slice(0, 400));
    });
    proc.on("exit", (code) => {
      proc = null;
      if (settleResolve) settleResolve({ aborted: false });
      pending.clear();
      setStatus(code === 0 ? "idle" : "error", code === 0 ? undefined : `pi exited (${code}) ${lastError || ""}`.slice(0, 300));
    });
    // wait for a successful get_state so we know the model resolved
    const st = await command({ type: "get_state" }, 30000);
    if (!st || st.success === false) {
      setStatus("error", `could not start pi: ${st?.error || "no response"}`);
      throw new Error(`pi start failed: ${st?.error || "no response"}`);
    }
    setStatus("idle");
    return proc;
  }

  function command(obj, timeoutMs = 120000) {
    return new Promise((resolve) => {
      if (!proc) return resolve({ success: false, error: "not running" });
      const id = `r${++reqN}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ success: false, error: "timeout" });
      }, timeoutMs);
      pending.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      proc.stdin.write(JSON.stringify({ ...obj, id }) + "\n");
    });
  }

  function handleRecord(rec) {
    if (rec.type === "response" && rec.id && pending.has(rec.id)) {
      pending.get(rec.id)(rec);
      pending.delete(rec.id);
      return;
    }
    switch (rec.type) {
      case "message_start": {
        if (rec.message?.role === "assistant") {
          streaming = { messageId: `m_${Date.now().toString(36)}`, text: "" };
          emit({ type: "delta_start", messageId: streaming.messageId });
        }
        break;
      }
      case "message_update": {
        const ev = rec.assistantMessageEvent || {};
        if (ev.type === "text_delta" && streaming) {
          streaming.text += ev.delta || "";
          emit({ type: "delta", messageId: streaming.messageId, text: ev.delta || "" });
        } else if (ev.type === "thinking_delta") {
          emit({ type: "thinking", text: ev.delta || "" });
        }
        break;
      }
      case "message_end": {
        const m = rec.message;
        if (!m) break;
        if (m.role === "assistant") {
          const textOut = contentToText(m.content);
          const id = streaming?.messageId || `m_${Date.now().toString(36)}`;
          if (textOut.trim()) {
            emit({ type: "message", message: { id, role: "assistant", text: textOut, at: new Date().toISOString(), usage: m.usage, model: m.model } });
          }
          streaming = null;
        } else if (m.role === "toolResult") {
          // surfaced via tool_execution_end
        }
        break;
      }
      case "tool_execution_start":
        emit({ type: "tool", state: "start", name: rec.toolName, input: rec.args, id: rec.toolCallId });
        break;
      case "tool_execution_end":
        emit({
          type: "tool",
          state: rec.isError ? "error" : "end",
          name: rec.toolName,
          id: rec.toolCallId,
          output: truncate(resultToText(rec.result), 4000),
        });
        break;
      case "agent_start":
        setStatus("working");
        break;
      case "agent_settled":
        setStatus("idle");
        if (settleResolve) {
          settleResolve(rec);
          settleResolve = null;
        }
        break;
      case "compaction_start":
        emit({ type: "notice", text: "compactando contexto…", level: "info" });
        break;
      default:
        break;
    }
  }

  function contentToText(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .map((c) => (c.type === "text" ? c.text : c.type === "thinking" ? "" : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  function resultToText(r) {
    if (!r) return "";
    if (typeof r === "string") return r;
    if (Array.isArray(r.content)) return contentToText(r.content) || JSON.stringify(r).slice(0, 3000);
    return JSON.stringify(r).slice(0, 3000);
  }
  function truncate(s, n) {
    return s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more chars)` : s;
  }

  return {
    get status() {
      return status;
    },
    meta,
    async send({ conversationId, text, images }) {
      currentConv = conversationId || currentConv;
      let cancelled = false;
      const cancel = () => { cancelled = true; };
      cancelTurn = cancel;
      await ensureProc();
      if (cancelled) {
        if (cancelTurn === cancel) cancelTurn = null;
        setStatus("idle");
        return { ok: false, cancelled: true, error: "stopped" };
      }
      // reset the per-conversation session when the convo changes
      setStatus("working");
      const done = new Promise((res) => (settleResolve = res));
      const cmd = { type: "prompt", message: text };
      if (images?.length) cmd.images = images;
      // pi may answer the prompt RPC only after the turn settles; race it against
      // the settlement event so Stop can cancel immediately instead of waiting for
      // a prompt response or a 20s command timeout.
      const cmdP = command(cmd, 20000).then((r) => {
        if (r && r.success === false) return { failed: r };
        return new Promise(() => {}); // success ack: keep waiting for agent_settled
      });
      const settled = await Promise.race([
        done,
        cmdP,
        sleep(15 * 60 * 1000).then(() => ({ aborted: false, timeout: true })),
      ]);
      if (cancelTurn === cancel) cancelTurn = null;
      if (settled.failed) {
        const error = settled.failed.error || "prompt failed";
        setStatus("error", error);
        return { ok: false, error };
      }
      if (settled.aborted || cancelled) return { ok: false, cancelled: true, error: "stopped" };
      if (settled.timeout) return { ok: false, timeout: true, error: "turn timed out" };
      return { ok: true };
    },
    async steer(t) {
      if (!proc) return { ok: false };
      return command({ type: "steer", message: t }, 10000);
    },
    async stop() {
      try { cancelTurn?.(); } catch {}
      if (!proc) {
        if (settleResolve) { const r = settleResolve; settleResolve = null; r({ aborted: true }); }
        setStatus("idle");
        return { ok: true };
      }
      const r = await command({ type: "abort" }, 2000);
      if (settleResolve) { const done = settleResolve; settleResolve = null; done({ aborted: true }); }
      setStatus("idle");
      return r && r.success === false ? r : { ok: true, ...(r || {}) };
    },
    async setModel(model) {
      const { lane } = modelParts({ ...bot, model });
      const r = await command({ type: "set_model", provider: lane.id, model }, 15000);
      return r;
    },
    async listModels() {
      const { lane } = modelParts(bot, bot.driver?.lane);
      return (lane.models || []).map((m) => ({ id: m.id, name: m.name, provider: lane.id }));
    },
    async dispose() {
      if (!proc) return;
      try {
        proc.stdin.end();
      } catch {}
      const p = proc;
      proc = null;
      setTimeout(() => {
        try {
          p.kill("SIGTERM");
        } catch {}
      }, 1500);
    },
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
