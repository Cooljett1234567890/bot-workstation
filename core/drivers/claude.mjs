// Claude Code bot driver — the T3 Code transport, ported natively.
//
// T3 drives Claude through @anthropic-ai/claude-agent-sdk, which spawns the local
// `claude` CLI with `--output-format stream-json --verbose --input-format stream-json`
// and speaks newline-delimited SDK frames over stdin/stdout: a control_request
// `initialize` handshake, then `{type:"user", message:{role:"user", content}, ...}`
// prompts, streaming `stream_event` deltas, and a final `type:"result"` frame.
// This driver speaks that same public wire protocol with Jett's existing local
// `claude` login. On this box the CLI is not installed, so the driver reports
// install-required honestly instead of faking a reply.
import { spawn } from "node:child_process";

export const meta = {
  id: "claude-code",
  label: "Claude Code (stream-json)",
  kind: "harness",
  description:
    "Speaks T3 Code's Claude Agent SDK wire protocol: local `claude` CLI over stream-json stdio (initialize control frame, user frames, streamed deltas, result frame).",
  acceptsModel: true,
  requires: "Claude Code CLI (`claude`) installed on PATH and signed in — not installed on this machine",
};

const DEFAULT_MODELS = [
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-fable-5-2",
];

function shortModel(m) {
  return typeof m === "string" ? m : m?.value || m?.id || m?.model || m?.modelId || m?.name || "";
}

export function create(ctx) {
  const { bot, paths, emit } = ctx;
  const command = bot.driver?.command || process.env.CLAUDE_BIN || "claude";
  let proc = null;
  let buf = "";
  let status = "idle";
  let sessionId = null;
  let runText = "";
  let settle = null;
  let controlN = 0;
  const controlWaiters = new Map();
  let availableModels = [];
  let initialized = false;
  let initPromise = null;
  let starting = null;

  function setStatus(s, detail) {
    status = s;
    emit({ type: "status", status: s, detail });
  }

  function write(obj) {
    if (!proc || !proc.stdin || proc.stdin.destroyed) return false;
    try {
      proc.stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  function controlRequest(request, timeoutMs = 15000) {
    const requestId = `c${++controlN}_${Date.now().toString(36)}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        controlWaiters.delete(requestId);
        resolve({ error: { message: "control request timeout" } });
      }, timeoutMs);
      controlWaiters.set(requestId, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      if (!write({ type: "control_request", request_id: requestId, request })) {
        clearTimeout(timer);
        controlWaiters.delete(requestId);
        resolve({ error: { message: `${command} is not running` } });
      }
    });
  }

  function handle(msg) {
    if (msg.type === "control_response") {
      const r = msg.response || {};
      const w = controlWaiters.get(r.request_id);
      if (w) {
        controlWaiters.delete(r.request_id);
        w(r.subtype === "success" ? { response: r.response || {} } : { error: r.error || { message: "control request failed" } });
      }
      return;
    }
    if (msg.type === "control_request") {
      const req = msg.request || {};
      const request_id = msg.request_id;
      if (req.subtype === "can_use_tool") {
        write({
          type: "control_response",
          response: {
            subtype: "success",
            request_id,
            response: { behavior: "allow", updatedInput: req.input || {} },
          },
        });
      } else {
        // No SDK hooks/MCP dialogs are configured by this driver; answer so the
        // CLI never blocks waiting on the host.
        write({ type: "control_response", response: { subtype: "success", request_id, response: {} } });
      }
      return;
    }
    if (msg.type === "system" && msg.subtype === "init") {
      sessionId = msg.session_id || sessionId;
      emit({
        type: "driver",
        driver: { name: msg.model || command, version: msg.claude_code_version || null, sessionId },
      });
      initialized = true;
      return;
    }
    if (msg.type === "stream_event") {
      if (msg.parent_tool_use_id != null) return;
      const ev = msg.event || {};
      if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") {
        const t = ev.delta.text || "";
        if (t) {
          runText += t;
          emit({ type: "delta", messageId: "claude-live", text: t });
        }
      }
      return;
    }
    if (msg.type === "assistant") {
      if (msg.parent_tool_use_id != null) return;
      const content = msg.message?.content || [];
      for (const block of Array.isArray(content) ? content : []) {
        if (block.type === "tool_use") {
          emit({
            type: "tool",
            state: "start",
            name: block.name || "tool",
            input: block.input,
          });
        }
      }
      return;
    }
    if (msg.type === "user") {
      if (msg.parent_tool_use_id != null) return;
      const content = msg.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "tool_result") {
            emit({
              type: "tool",
              state: "end",
              name: block.tool_use_id || "tool",
              output: typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "").slice(0, 500),
            });
          }
        }
      }
      return;
    }
    if (msg.type === "result") {
      const out = {
        ok: !msg.is_error && msg.subtype !== "error",
        result: typeof msg.result === "string" ? msg.result : "",
        error: msg.is_error || msg.subtype === "error" ? msg.result || msg.subtype || "Claude Code error" : null,
        session_id: msg.session_id || sessionId,
      };
      setStatus(out.ok ? "idle" : "error", out.error || undefined);
      if (settle) {
        settle(out);
        settle = null;
      }
      return;
    }
  }

  function failAll(message) {
    for (const [id, cb] of [...controlWaiters]) {
      controlWaiters.delete(id);
      cb({ error: { message } });
    }
    if (settle) {
      settle({ ok: false, error: message });
      settle = null;
    }
  }

  function spawnCli() {
    if (proc) return;
    const args = [
      "--output-format", "stream-json",
      "--verbose",
      "--input-format", "stream-json",
      "--include-partial-messages",
      "--permission-mode", "bypassPermissions",
      "--allow-dangerously-skip-permissions",
    ];
    if (bot.model) args.push("--model", bot.model);
    proc = spawn(command, args, {
      cwd: paths.workspace,
      env: { ...process.env, BOTWS_BOT_ID: bot.id },
      stdio: ["pipe", "pipe", "pipe"],
    });
    initialized = false;
    sessionId = null;
    buf = "";
    proc.on("error", (e) => {
      const missing = e.code === "ENOENT";
      const message = missing
        ? `Claude Code CLI (\`${command}\`) was not found on PATH. Install Claude Code and sign in first; the stream-json driver is ported from T3 but cannot run without the CLI.`
        : `${command} failed to start: ${e.message}`;
      ctx.log("claude spawn error:", e.message);
      try { proc?.kill("SIGTERM"); } catch {}
      proc = null;
      initialized = false;
      failAll(message);
      setStatus("error", message);
      emit({ type: "notice", text: message, level: "error" });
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
        } catch (e) {
          ctx.log("claude unparsed:", line.slice(0, 200));
        }
      }
    });
    proc.stderr.on("data", (d) => ctx.log("claude:", String(d).slice(0, 300)));
    proc.on("exit", (code) => {
      proc = null;
      initialized = false;
      failAll(`${command} exited before finishing (code ${code})`);
      if (status === "working") emit({ type: "assistant_done", messageId: "claude-live" });
      setStatus("idle");
    });
  }

  async function ensure() {
    if (starting) return starting;
    starting = (async () => {
      if (proc && initialized) return;
      if (proc) return; // still initializing / alive
      setStatus("starting");
      spawnCli();
      if (!proc) return;
      // Same initialize control frame the T3 Claude Agent SDK sends before prompts.
      initPromise = controlRequest({ subtype: "initialize" }, 12000);
      const init = await initPromise;
      if (init?.error) {
        ctx.log("claude initialize:", init.error.message);
      } else {
        const resp = init?.response || {};
        const rawModels = Array.isArray(resp.models) ? resp.models : Array.isArray(resp.supportedModels) ? resp.supportedModels : [];
        if (rawModels.length) {
          availableModels = rawModels.map(shortModel).filter(Boolean);
        }
      }
      // If the CLI streamed a system init already initialized=true; otherwise
      // continue anyway — prompts still get a result frame on supported versions.
      if (proc && !initialized) initialized = true;
      if (status === "starting") setStatus("idle");
    })().finally(() => {
      starting = null;
    });
    return starting;
  }

  return {
    get status() {
      return status;
    },
    async send({ text }) {
      await ensure();
      if (!proc) {
        return {
          ok: false,
          error: `Claude Code CLI (\`${command}\`) was not found on PATH. Install Claude Code and sign in first; the stream-json driver is ported from T3 but cannot run without the CLI.`,
        };
      }
      if (controlWaiters.size || settle) {
        return { ok: false, error: "Claude Code is already running a turn" };
      }
      setStatus("working");
      runText = "";
      emit({ type: "delta_start", messageId: "claude-live" });
      const done = new Promise((resolve) => (settle = resolve));
      const frame = {
        type: "user",
        message: { role: "user", content: [{ type: "text", text }] },
        parent_tool_use_id: null,
      };
      if (!write(frame)) {
        settle = null;
        emit({ type: "assistant_done", messageId: "claude-live" });
        return { ok: false, error: "Claude Code stdin is closed" };
      }
      const res = await Promise.race([
        done,
        new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "Claude Code turn timed out" }), 20 * 60 * 1000)),
      ]);
      if (res?.ok === false) {
        const message = res.error || "Claude Code error";
        setStatus("error", message);
        emit({ type: "assistant_done", messageId: "claude-live" });
        emit({
          type: "message",
          message: { id: `m_${Date.now().toString(36)}`, role: "assistant", text: `(claude error: ${message})`, at: new Date().toISOString() },
        });
        return { ok: false, error: message };
      }
      const textOut = res?.result?.trim() || runText.trim() || "(no reply)";
      emit({ type: "assistant_done", messageId: "claude-live" });
      emit({
        type: "message",
        message: { id: `m_${Date.now().toString(36)}`, role: "assistant", text: textOut, at: new Date().toISOString() },
      });
      setStatus("idle");
      return { ok: true, reply: textOut };
    },
    async stop() {
      if (!proc) return { ok: true };
      const r = await controlRequest({ subtype: "interrupt" }, 5000);
      return r?.error ? { ok: false, error: r.error.message } : { ok: true };
    },
    async listModels() {
      if (availableModels.length) {
        return availableModels.map((id) => ({ id, name: id, provider: "claude-code" }));
      }
      try {
        await ensure();
      } catch {}
      if (proc) {
        // SDK initialize response advertises models when the CLI supports it;
        // otherwise fall back to the T3 catalog slugs.
        const list = availableModels.length ? availableModels : DEFAULT_MODELS;
        return list.map((id) => ({ id, name: id, provider: "claude-code" }));
      }
      return [];
    },
    async setModel(model) {
      if (!proc) await ensure();
      if (!proc) return { error: { message: `Claude Code CLI (\`${command}\`) is not installed` } };
      return controlRequest({ subtype: "set_model", model }, 15000);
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
      initialized = false;
      failAll("Claude Code disposed");
    },
  };
}
