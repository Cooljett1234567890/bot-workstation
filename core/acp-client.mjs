// Generic ACP client used by the Hermes, Antigravity and generic-command drivers.
// ACP = JSON-RPC over stdio: initialize, session/new, session/prompt,
// session/update (streaming), session/cancel. Ported from the shape T3 Code and the
// existing t3-adapters speak, so anything that already works there works here.
import { spawn } from "node:child_process";

export function createAcpClient({ command, args = [], env = {}, cwd, onEvent = () => {}, log = () => {} }) {
  let proc = null;
  let buf = "";
  let reqN = 0;
  const pending = new Map();
  let sessionId = null;
  let initialized = null;

  function send(obj) {
    proc.stdin.write(JSON.stringify(obj) + "\n");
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
      send({ jsonrpc: "2.0", id, method, params });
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
      onEvent(msg.params?.update || msg.params);
      return;
    }
    if (msg.method === "session/request_permission") {
      // auto-approve inside the bot's own workspace/scratch lanes, as T3 does with
      // full-access runtime mode; everything here is the user's own machine.
      send({ jsonrpc: "2.0", id: msg.id, result: { optionId: pickAllow(msg.params) } });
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

  async function start() {
    proc = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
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
    const r = await request("session/new", { cwd: cwdOverride || cwd, mcpServers: [] }, 60000);
    if (r?.sessionId) sessionId = r.sessionId;
    return r;
  }

  async function prompt(sessionIdToUse, text) {
    const sid = sessionIdToUse || sessionId;
    return request("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] }, 15 * 60 * 1000);
  }

  async function setModel(value) {
    if (!sessionId) return { error: { message: "no session" } };
    return request("session/set_config_option", { sessionId, configId: "model", value }, 15000);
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
  };
}
