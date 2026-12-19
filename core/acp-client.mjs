// Generic ACP client used by the Hermes, Antigravity and generic-command drivers.
// ACP = JSON-RPC over stdio: initialize, session/new, session/prompt,
// session/update (streaming), session/cancel. Ported from the shape T3 Code and the
// existing t3-adapters speak, so anything that already works there works here.
import { spawn } from "node:child_process";

export function createAcpClient({
  command,
  args = [],
  env = {},
  cwd,
  onEvent = () => {},
  log = () => {},
  // T3's Antigravity launcher strips a fixed set of inherited vars before injecting
  // its own allowlist (GEMINI_HOME, AGY_*, BROWSER, ...). Keep that parity here.
  stripEnv = [],
  inheritEnv = true,
  // ACP-shaped MCP servers sent with session/new: [{ name, command, args, env: [{name, value}] }].
  // The agent registers them per-session (acp_adapter/server.py:_register_session_mcp_servers).
  mcpServers = [],
}) {
  let proc = null;
  let buf = "";
  let reqN = 0;
  const pending = new Map();
  let sessionId = null;
  let initialized = null;
  let sessionInfo = null;
  const strip = new Set(stripEnv.map((k) => k.toUpperCase()));

  function buildEnv() {
    const base = inheritEnv ? { ...process.env } : {};
    if (strip.size) {
      for (const k of Object.keys(base)) if (strip.has(k.toUpperCase())) delete base[k];
    }
    return { ...base, ...env };
  }

  function failPending(message) {
    for (const [id, cb] of [...pending]) {
      pending.delete(id);
      cb({ error: { message } });
    }
  }

  function send(obj) {
    if (!proc || !proc.stdin || proc.stdin.destroyed) return false;
    try {
      proc.stdin.write(JSON.stringify(obj) + "\n");
      return true;
    } catch {
      return false;
    }
  }
  function request(method, params, timeoutMs = 120000) {
    const id = `acp${++reqN}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ error: { message: "timeout" } });
      }, timeoutMs);
      pending.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      if (!send({ jsonrpc: "2.0", id, method, params })) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ error: { message: `${command || "process"} is not running` } });
      }
    });
  }

  function handle(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id && (msg.result !== undefined || msg.error !== undefined)) {
      const cb = pending.get(msg.id);
      if (cb) {
        pending.delete(msg.id);
        cb(msg.error ? { error: msg.error } : msg.result);
      }
      return;
    }
    if (msg.method === "session/update") {
      const u = msg.params?.update || msg.params || {};
      if (u.sessionUpdate === "config_option_update" && Array.isArray(u.configOptions)) {
        if (sessionInfo) sessionInfo.configOptions = u.configOptions;
      }
      if (u.sessionUpdate === "available_models_update" && u.models) {
        if (sessionInfo) sessionInfo.models = u.models;
      }
      onEvent(u);
      return;
    }
    if (msg.method === "session/request_permission") {
      askPermission(msg).catch((e) => {
        log("approval request failed:", e?.message || e);
        send({ jsonrpc: "2.0", id: msg.id, result: denyResult(msg.params) });
      });
      return;
    }
    if (msg.method?.startsWith("fs/") || msg.method?.startsWith("terminal/")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not supported" } });
    }
    log("acp event:", msg.method || "?");
  }
  function pickAllow(params) {
    const opts = params?.options || [];
    const allow = opts.find((o) => /allow|approve|accept|yes/i.test(o.optionId + o.name)) || opts[0];
    return allow?.optionId || "allow";
  }
  function denyResult(params) {
    const opts = params?.options || [];
    const deny = opts.find((o) => /deny|reject|cancel|no/i.test(o.optionId + o.name));
    if (deny?.optionId) return { outcome: { outcome: "selected", optionId: deny.optionId } };
    return { outcome: { outcome: "cancelled" } };
  }
  async function askPermission(msg) {
    const e = buildEnv();
    const core = e.BOTWS_CORE || `http://127.0.0.1:${e.BOTWS_PORT || 7787}`;
    const botId = e.BOTWS_BOT_ID || "";
    const tc = msg.params?.toolCall || {};
    const title = String(tc.title || tc.kind || tc.name || "tool action").slice(0, 200);
    let detail = "";
    try { detail = JSON.stringify(tc.rawInput ?? msg.params?.options ?? {}).slice(0, 1200); } catch {}
    let decision = "deny";
    try {
      const res = await fetch(core + "/api/approvals/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botId, kind: tc.kind || "acp", tool: tc.kind || "acp", title, detail }),
      });
      const data = await res.json();
      if (res.ok && data?.decision === "allow") decision = "allow";
    } catch {}
    const result = decision === "allow"
      ? { outcome: { outcome: "selected", optionId: pickAllow(msg.params) } }
      : denyResult(msg.params);
    send({ jsonrpc: "2.0", id: msg.id, result });
  }

  async function start() {
    if (!command) return { error: { message: "no command configured" } };
    proc = spawn(command, args, { cwd, env: buildEnv(), stdio: ["pipe", "pipe", "pipe"] });
    proc.on("error", (e) => {
      log("acp spawn error:", e.message);
      const p = proc;
      proc = null;
      initialized = null;
      sessionId = null;
      sessionInfo = null;
      failPending(`${command} failed to start: ${e.message}`);
      onEvent({ sessionUpdate: "proc_exit", code: null, error: e.message });
      try { p?.kill("SIGTERM"); } catch {}
    });
    proc.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (line.trim()) handle(line);
      }
    });
    proc.stderr.on("data", (d) => log("acp stderr:", String(d).slice(0, 300)));
    proc.on("exit", (code) => {
      proc = null;
      initialized = null;
      sessionId = null;
      sessionInfo = null;
      failPending(`${command || "process"} exited before responding (code ${code})`);
      onEvent({ sessionUpdate: "proc_exit", code });
    });
    initialized = await request(
      "initialize",
      { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false } },
      45000
    );
    return initialized;
  }

  async function newSession(cwdOverride) {
    const r = await request("session/new", { cwd: cwdOverride || cwd, mcpServers }, 60000);
    if (r?.sessionId) {
      sessionId = r.sessionId;
      sessionInfo = r;
    }
    return r;
  }

  async function prompt(sessionIdToUse, text) {
    const sid = sessionIdToUse || sessionId;
    return request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] }, 15 * 60 * 1000);
  }

  async function setModel(value) {
    if (!sessionId) return { error: { message: "no session" } };
    // ACP v2 draft: session/set_model; fall back to the v1 config option shape.
    const r = await request("session/set_model", { sessionId, modelId: value }, 15000);
    if (!r?.error) {
      if (sessionInfo?.models) sessionInfo.models.currentModelId = value;
      return r;
    }
    return request("session/set_config_option", { sessionId, configId: "model", value }, 15000);
  }

  async function setMode(modeId) {
    if (!sessionId) return { error: { message: "no session" } };
    const r = await request("session/set_mode", { sessionId, modeId }, 15000);
    if (!r?.error && sessionInfo?.modes) sessionInfo.modes.currentModeId = modeId;
    return r;
  }

  async function setConfigOption(configId, value) {
    if (!sessionId) return { error: { message: "no session" } };
    return request("session/set_config_option", { sessionId, configId, value }, 15000);
  }

  async function cancel() {
    if (!sessionId) return;
    send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
  }

  async function dispose() {
    if (!proc) return;
    try {
      proc.stdin.end();
    } catch {}
    try {
      proc.kill("SIGTERM");
    } catch {}
    proc = null;
  }

  return {
    start,
    newSession,
    prompt,
    setModel,
    setMode,
    setConfigOption,
    cancel,
    dispose,
    get sessionId() {
      return sessionId;
    },
    get info() {
      return initialized?.agentInfo || initialized?.agentInfo;
    },
    get capabilities() {
      return initialized?.agentCapabilities || {};
    },
    get models() {
      return sessionInfo?.models || null;
    },
    get modes() {
      return sessionInfo?.modes || null;
    },
    get configOptions() {
      return sessionInfo?.configOptions || [];
    },
  };
}
