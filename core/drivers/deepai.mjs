// DeepAI bot driver — native port of Jett's T3 DeepAI WebSocket adapter.
// Talks to the DeepAI Code desktop app's bundled server (a T3 fork, orchestration
// protocol 2) using a scoped session token. No GUI window, no OCR, no ACP subprocess.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { execFile, spawn } from "node:child_process";

export const meta = {
  id: "deepai",
  label: "DeepAI (local RPC)",
  kind: "adapter",
  description: "Drives the DeepAI Code desktop app's local server over its WebSocket RPC with Jett's scoped session token.",
  requires: "DeepAI Code data dir (~/.deepai-code); auto-starts the bundled server headlessly if the desktop app is closed",
  acceptsModel: true,
};

const HOME = process.env.HOME || "/home/jett";
const ADAPTER_DIR = path.join(HOME, ".local/share/t3-adapters");
const TOKEN_FILE = path.join(ADAPTER_DIR, ".deepai-session-token");
const MODELS_CACHE = path.join(ADAPTER_DIR, ".deepai-models-cache.json");
const RUNTIME_FILE = path.join(HOME, ".deepai-code/userdata/server-runtime.json");
export const DEFAULT_MODEL = "deepai/glm-5.3-flash";
const PROMPT_TIMEOUT = 900 * 1000;

export const FALLBACK_MODELS = [
  ["deepai/glm-5.3-flash", "GLM 5.3 Flash"],
  ["deepai/qwen-4-35b-a3b", "Qwen 4 35B A3B"],
  ["deepai/minimax-m3.1-flash", "MiniMax M3.1 Flash"],
  ["deepai/gpt-6.3-astra", "GPT-6.3 Astra"],
  ["deepai/gemini-4-neon", "Gemini 4 Neon"],
  ["deepai/claude-opus-5-5", "Claude Opus 5.5"],
  ["deepai/claude-sonnet-5-5", "Claude Sonnet 5.5"],
  ["deepai/claude-fable-5-2", "Claude Fable 5.2"],
  ["deepai/claude-haiku-5-5", "Claude Haiku 5.5"],
  ["deepai/gpt-6.2-sol", "GPT-6.2 Sol"],
  ["deepai/gpt-6-luna", "GPT-6 Luna"],
  ["deepai/gemini-4-hydrogen", "Gemini 4 Hydrogen"],
  ["deepai/gemini-4-carbon", "Gemini 4 Carbon"],
  ["deepai/kimi-k3.1-pro", "Kimi K3.1 Pro"],
  ["deepai/kimi-k3", "Kimi K3"],
  ["deepai/glm-5.4", "GLM 5.4"],
  ["deepai/glm-5.3", "GLM 5.3"],
  ["deepai/minimax-m4", "MiniMax M4"],
  ["deepai/minimax-m3.1-flash", "MiniMax M3.1 Flash"],
  ["deepai/minimax-m3", "MiniMax M3"],
  ["deepai/muse-spark-1.3", "Muse Spark 1.3"],
  ["deepai/muse-ember", "Muse Ember 1.1"],
  ["deepai/muse-wonder", "Muse Wonder"],
  ["deepai/qwen-4-35b-a3b", "Qwen 4 35B A3B"],
  ["deepai/qwen-3.8-max-prime", "Qwen 3.8 Max Prime"],
  ["deepai/mimo-2.6-pro", "MiMo 2.6 Pro"],
  ["deepai/mimo-2.6-flash", "MiMo 2.6 Flash"],
  ["deepai/step-5", "Step 5"],
  ["deepai/ergo-1.0", "Ergo 1.0"],
  ["deepai/inkling-2-mini", "Inkling 2 Mini"],
  ["deepai/glyph-cluster", "Glyph Cluster"],
  ["deepai/deepai-cyber", "DeepAI Cyber"],
];

const realpath = (p) => {
  try { return fs.realpathSync(p); } catch { return p; }
};

function readToken() {
  try {
    return fs.readFileSync(TOKEN_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

function remintToken() {
  return new Promise((resolve, reject) => {
    execFile(
      "deepai",
      ["auth", "session", "issue", "--scope", "orchestration:read", "--scope", "orchestration:operate", "--ttl", "30d", "--label", "t3-deepai-ws-adapter", "--token-only"],
      { timeout: 180000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const lines = String(stdout || "").trim().split(/\r?\n/).filter(Boolean);
        const tok = lines[lines.length - 1]?.trim() || "";
        if (err || tok.length < 20) {
          return reject(new Error("DeepAI token re-mint failed" + (stderr ? `: ${String(stderr).slice(-300)}` : err ? `: ${err.message}` : "")));
        }
        try {
          fs.mkdirSync(ADAPTER_DIR, { recursive: true });
          const tmp = TOKEN_FILE + ".tmp";
          fs.writeFileSync(tmp, tok + "\n", { mode: 0o600 });
          fs.chmodSync(tmp, 0o600);
          fs.renameSync(tmp, TOKEN_FILE);
        } catch (e) {
          return reject(new Error(`DeepAI token re-mint could not save token file: ${e.message}`));
        }
        resolve(tok);
      }
    );
  });
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function serverAddr() {
  let d = null;
  try { d = JSON.parse(fs.readFileSync(RUNTIME_FILE, "utf8")); } catch {}
  const host = d?.host || "127.0.0.1";
  // Trust server-runtime.json only while its owning process is alive; otherwise a
  // stale file can point at a dead port. DeepAI uses 3774 when T3 Code owns 3773.
  if (d?.port && (!d.pid || pidAlive(d.pid))) return { host, port: Number(d.port) || 3774 };
  return { host, port: 3774 };
}

function probeTcp(host, port, timeout = 1500) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeout);
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

async function probeHttpReady(host, port) {
  try {
    const tok = readToken();
    const res = await fetch(`http://${host}:${port}/api/projects`, {
      headers: tok ? { Authorization: "Bearer " + tok } : {},
      signal: AbortSignal.timeout(2500),
    });
    await res.arrayBuffer().catch(() => {});
    return res.status < 500;
  } catch {
    return false;
  }
}

let ensurePromise = null;
async function ensureServer() {
  if (ensurePromise) return ensurePromise;
  ensurePromise = (async () => {
    const { host, port } = serverAddr();
    if (await probeHttpReady(host, port)) return;
    if (!(await probeTcp(host, port))) {
      const bin = "deepai";
      const base = path.join(HOME, ".deepai-code");
      if (!fs.existsSync(base)) {
        throw new Error(`DeepAI desktop app server not reachable at ${host}:${port} and ${base} is missing. Open DeepAI Code once to set it up.`);
      }
      // The desktop app is closed: start its bundled server headlessly against the same
      // account/data dir. stdout/stderr are discarded because `serve` prints a pairing token.
      let spawnErr = null;
      try {
        const child = spawn(bin, ["serve", "--mode", "desktop", "--host", host, "--port", String(port), "--no-browser", "--log-level", "error"], {
          env: { ...process.env, T3CODE_HOME: base },
          cwd: HOME,
          stdio: "ignore",
          detached: true,
        });
        child.on("error", (e) => { spawnErr = e; });
        child.unref();
      } catch (e) {
        throw new Error(`DeepAI server not reachable at ${host}:${port} and headless start failed: ${e.message}`);
      }
      if (spawnErr) throw new Error(`DeepAI server not reachable at ${host}:${port} and headless start failed: ${spawnErr.message}`);
    }
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      if (await probeHttpReady(host, port)) return;
    }
    throw new Error(`DeepAI desktop app server not reachable at ${host}:${port} (headless start timed out). Open DeepAI Code and retry.`);
  })().finally(() => { ensurePromise = null; });
  return ensurePromise;
}

async function httpJson(p, method = "GET", data = null, retry = true) {
  await ensureServer();
  const { host, port } = serverAddr();
  let tok = readToken();
  if (!tok) tok = await remintToken();
  let res;
  try {
    res = await fetch(`http://${host}:${port}${p}`, {
      method,
      body: data != null ? JSON.stringify(data) : undefined,
      headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new Error(`DeepAI desktop app server not reachable at ${host}:${port} (${e.cause?.code || e.message}). Open DeepAI Code and retry.`);
  }
  if (res.status === 401 && retry) {
    await remintToken();
    return httpJson(p, method, data, false);
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    const err = new Error(`${p} HTTP ${res.status}: ${txt.slice(0, 300)}`);
    err.status = res.status;
    err.body = txt;
    throw err;
  }
  return res.json().catch(() => ({}));
}

// One WS connection. Effect-RPC frames: Request / Chunk (Ack each) / Exit.
async function openRpc() {
  const { host, port } = serverAddr();
  const ticket = (await httpJson("/api/auth/websocket-ticket", "POST", {})).ticket;
  if (!ticket) throw new Error("DeepAI server did not return a websocket ticket");
  const ws = new WebSocket(`ws://${host}:${port}/ws?wsTicket=${encodeURIComponent(ticket)}&orchestrationProtocol=2&clientSurface=cli`);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("DeepAI websocket connect timed out")), 8000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error(`DeepAI websocket handshake failed at ${host}:${port}`)); };
  });

  let nextId = 0;
  const pending = new Map();

  const pushItem = (it) => {
    const rid = String(it.requestId);
    if (it._tag === "Chunk") {
      try { ws.send(JSON.stringify({ _tag: "Ack", requestId: it.requestId })); } catch {}
    }
    const p = pending.get(rid);
    if (!p) return;
    if (p.waiters.length) p.waiters.shift()(it);
    else p.queue.push(it);
  };

  const closeAll = () => {
    for (const p of pending.values()) {
      p.closed = true;
      while (p.waiters.length) p.waiters.shift()({ _tag: "_closed" });
    }
    pending.clear();
  };

  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data)); } catch { return; }
    const items = Array.isArray(msg) ? msg : [msg];
    for (const it of items) pushItem(it);
  };
  ws.onclose = closeAll;
  ws.onerror = () => {};

  const request = (tag, payload) => {
    const rid = String(++nextId);
    const p = { queue: [], waiters: [], closed: false };
    pending.set(rid, p);
    try {
      ws.send(JSON.stringify({ _tag: "Request", id: rid, tag, payload, headers: [] }));
    } catch (e) {
      p.closed = true;
      p.queue.push({ _tag: "_closed" });
    }
    const next = (timeoutMs = 30000) =>
      new Promise((resolve) => {
        if (p.queue.length) return resolve(p.queue.shift());
        if (p.closed) return resolve({ _tag: "_closed" });
        let done = false;
        const finish = (it) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          const i = p.waiters.indexOf(finish);
          if (i >= 0) p.waiters.splice(i, 1);
          resolve(it);
        };
        const timer = setTimeout(() => finish({ _tag: "_timeout" }), timeoutMs);
        p.waiters.push(finish);
      });
    return { rid, next };
  };

  const call = async (tag, payload, timeout = 60000) => {
    const req = request(tag, payload);
    const deadline = Date.now() + timeout;
    try {
      while (true) {
        const remain = Math.max(1, deadline - Date.now());
        const it = await req.next(remain);
        if (it._tag === "_timeout") throw new Error(`${tag} timed out`);
        if (it._tag === "_closed") throw new Error(`${tag}: DeepAI connection closed`);
        if (it._tag === "Exit") {
          const ex = it.exit || {};
          if (ex._tag === "Success") return ex.value;
          throw new Error(`${tag} failed: ${JSON.stringify(ex).slice(0, 500)}`);
        }
      }
    } finally {
      pending.delete(req.rid);
    }
  };

  return {
    call,
    request,
    close() {
      closeAll();
      try { ws.close(); } catch {}
    },
  };
}

let modelsMemo = null;
let modelsAt = 0;

export async function fetchDeepAiModels(log = () => {}) {
  if (modelsMemo && Date.now() - modelsAt < 300000) return modelsMemo;
  let models = null;
  try {
    const rpc = await openRpc();
    try {
      const cfg = await rpc.call("server.getConfig", {}, 30000);
      for (const p of cfg?.providers || []) {
        if (p?.instanceId === "deepai" && Array.isArray(p.models) && p.models.length) {
          models = p.models.map((m) => [String(m.slug || m.model || m.id || m.modelId), m.name || m.displayName || String(m.slug || m.id || "")]);
          break;
        }
      }
    } finally {
      rpc.close();
    }
    if (models?.length) {
      try {
        fs.mkdirSync(ADAPTER_DIR, { recursive: true });
        fs.writeFileSync(MODELS_CACHE, JSON.stringify(models));
      } catch {}
    }
  } catch (e) {
    log("DeepAI model fetch failed, using cache/fallback:", e.message);
  }
  if (!models?.length) {
    try {
      const raw = JSON.parse(fs.readFileSync(MODELS_CACHE, "utf8"));
      const arr = Array.isArray(raw) ? raw : raw?.models || raw?.availableModels || [];
      const parsed = arr.map((m) => {
        if (Array.isArray(m)) return [String(m[0]), String(m[1] || m[0])];
        if (typeof m === "string") return [m, m];
        return [String(m.id || m.slug || m.modelId || m), String(m.name || m.displayName || m.id || m)];
      }).filter((m) => m[0] && m[0] !== "undefined");
      if (parsed.length) models = parsed;
    } catch {}
  }
  if (!models?.length) models = FALLBACK_MODELS.map(([a, b]) => [a, b]);
  models.sort((a, b) => (a[0] === DEFAULT_MODEL ? 0 : 1) - (b[0] === DEFAULT_MODEL ? 0 : 1));
  modelsMemo = models;
  modelsAt = Date.now();
  return models;
}

async function resolveProject(rpc, cwd, log = () => {}) {
  const projects = (await httpJson("/api/projects")).projects || [];
  if (cwd) {
    const real = realpath(cwd);
    for (const p of projects) {
      if (p.workspaceRoot && realpath(p.workspaceRoot) === real) return p.id;
    }
    if (fs.existsSync(real) && real !== realpath(HOME)) {
      const pid = crypto.randomUUID();
      try {
        await rpc.call("projects.mutate", {
          type: "project.create",
          commandId: crypto.randomUUID(),
          projectId: pid,
          title: path.basename(real) || real,
          workspaceRoot: real,
        }, 30000);
        log("created DeepAI project for", real);
        return pid;
      } catch (e) {
        log("DeepAI project.create failed, falling back to scratch:", e.message);
      }
    }
  }
  for (const p of projects) if (p.title === "No project") return p.id;
  return projects[0]?.id || null;
}

function failureDetail(projection) {
  const pr = projection?.projection || projection || {};
  const candidates = [];
  for (const v of pr.visibleTurnItems || []) candidates.push(v?.item);
  for (const it of pr.items || []) candidates.push(it);
  for (const m of pr.messages || []) candidates.push(m);
  for (const r of pr.runs || []) candidates.push(r);
  for (const c of candidates) {
    const f = c?.failure || c?.error;
    const msg = typeof f === "string" ? f : f?.message;
    if (msg) return String(msg).slice(0, 600);
  }
  return null;
}

async function runPrompt(sess, prompt, onDelta, log = () => {}) {
  const rpc = await openRpc();
  try {
    const userMsgId = crypto.randomUUID();
    let subscribeAfterLaunch = false;
    if (!sess.threadId) {
      const projectId = await resolveProject(rpc, sess.cwd, log);
      const tid = crypto.randomUUID();
      await rpc.call("orchestration.launchThread", {
        commandId: crypto.randomUUID(),
        threadId: tid,
        projectId,
        title: prompt.slice(0, 60) || "T3 thread",
        generateTitle: false,
        modelSelection: { instanceId: "deepai", model: sess.model },
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { messageId: userMsgId, text: prompt, attachments: [] },
      }, 120000);
      sess.threadId = tid;
      subscribeAfterLaunch = true;
    }
    const sub = rpc.request("orchestration.subscribeThread", { threadId: sess.threadId });
    if (!subscribeAfterLaunch) {
      await rpc.call("orchestration.dispatchCommand", {
        type: "message.dispatch",
        commandId: crypto.randomUUID(),
        createdBy: "user",
        creationSource: "web",
        threadId: sess.threadId,
        messageId: userMsgId,
        text: prompt,
        attachments: [],
        modelSelection: { instanceId: "deepai", model: sess.model },
        dispatchMode: { type: "start_immediately" },
      }, 90000);
    }

    const texts = {};
    const order = [];
    const emitted = {};
    const preexisting = new Set();
    let snapshotSeen = false;
    let runDone = false;
    let runStatus = null;
    let lastProjection = null;
    const deadline = Date.now() + PROMPT_TIMEOUT;

    const noteMessage = (mid, text, isNewAllowed) => {
      if (!mid || text === undefined || text === null) return;
      if (!(mid in texts)) {
        if (!isNewAllowed) {
          preexisting.add(mid);
          return;
        }
        texts[mid] = "";
        order.push(mid);
        emitted[mid] = 0;
      }
      if (preexisting.has(mid)) return;
      if (text !== texts[mid]) {
        texts[mid] = text;
        if (text.length > emitted[mid]) {
          onDelta(text.slice(emitted[mid]));
          emitted[mid] = text.length;
        }
      }
    };

    const inspectRun = (r) => {
      if (r?.userMessageId === userMsgId && ["completed", "failed", "cancelled", "interrupted"].includes(r.status)) {
        runDone = true;
        runStatus = r.status;
      }
    };

    while (Date.now() < deadline && !runDone) {
      const it = await sub.next(30000);
      if (it._tag === "_timeout") {
        try {
          const proj = await rpc.call("orchestration.getThreadProjection", { threadId: sess.threadId }, 30000);
          const pr = proj?.projection || proj || {};
          lastProjection = pr;
          for (const msg of pr.messages || []) {
            if (msg.role === "assistant") noteMessage(msg.id, msg.text || "", snapshotSeen);
          }
          for (const r of pr.runs || []) inspectRun(r);
        } catch (e) {
          log("DeepAI projection poll failed:", e.message);
        }
        continue;
      }
      if (it._tag === "_closed") throw new Error("DeepAI server connection closed mid-run");
      if (it._tag === "Exit") {
        const ex = it.exit || {};
        if (ex._tag !== "Success") throw new Error("DeepAI subscribeThread failed: " + JSON.stringify(ex).slice(0, 400));
        break;
      }
      for (const v of it.values || []) {
        const kind = v?.kind;
        if (kind === "snapshot") {
          const pr = v.projection || {};
          lastProjection = pr;
          for (const msg of pr.messages || []) {
            if (msg.role === "assistant") noteMessage(msg.id, msg.text || "", subscribeAfterLaunch);
          }
          for (const r of pr.runs || []) inspectRun(r);
          snapshotSeen = true;
        } else if (kind === "text-delta" && v.target === "message") {
          const mid = v.id;
          if (preexisting.has(mid)) continue;
          const cur = texts[mid] || "";
          const off = v.offset ?? cur.length;
          const nextText = cur.slice(0, off) + (v.chunk || "");
          noteMessage(mid, nextText, true);
        } else if (kind === "event") {
          const ev = v.event || {};
          const et = ev.type;
          const payload = ev.payload || {};
          if (et === "message.updated" && payload.role === "assistant") {
            const msg = payload.message || payload;
            noteMessage(msg.id, msg.text || "", true);
          } else if (et === "run.updated") {
            inspectRun(payload.run || payload);
          }
        }
      }
    }

    try {
      const proj = await rpc.call("orchestration.getThreadProjection", { threadId: sess.threadId }, 30000);
      const pr = proj?.projection || proj || {};
      lastProjection = pr;
      for (const msg of pr.messages || []) {
        if (msg.role === "assistant" && !preexisting.has(msg.id)) noteMessage(msg.id, msg.text || "", true);
      }
      for (const r of pr.runs || []) {
        if (r.userMessageId === userMsgId) runStatus = r.status;
      }
    } catch (e) {
      log("DeepAI final projection fetch failed:", e.message);
    }

    if (!order.length) {
      try {
        const msgs = (lastProjection?.messages || []).filter((m) => m.role === "assistant");
        if (msgs.length) {
          const last = msgs[msgs.length - 1];
          noteMessage(last.id, last.text || "", true);
          preexisting.delete(last.id);
        }
      } catch {}
    }

    let final = order.filter((m) => texts[m].trim()).map((m) => texts[m]).join("\n");
    if (!runDone) {
      final += `\n(deepai: timed out after ${PROMPT_TIMEOUT / 1000}s; thread ${sess.threadId} may still be running in DeepAI)`;
    } else if (runStatus && runStatus !== "completed" && !final) {
      const detail = failureDetail(lastProjection);
      final = detail
        ? `(deepai: run ${runStatus}: ${detail})`
        : `(deepai: run ${runStatus}; thread ${sess.threadId})`;
    }
    return final || "(deepai: empty reply)";
  } finally {
    rpc.close();
  }
}

export function create(ctx) {
  const { bot, paths, emit } = ctx;
  let status = "idle";
  const sess = {
    cwd: paths?.workspace || process.env.HOME,
    model: bot.model && String(bot.model).startsWith("deepai/") ? bot.model : DEFAULT_MODEL,
    threadId: null,
  };
  let streamId = null;
  let streamed = "";
  let activeRpc = null;

  const setStatus = (s, detail) => {
    status = s;
    emit({ type: "status", status: s, detail });
  };

  const delta = (text) => {
    if (!text) return;
    if (!streamId) {
      streamId = `m_${Date.now().toString(36)}`;
      emit({ type: "delta_start", messageId: streamId });
    }
    streamed += text;
    emit({ type: "delta", messageId: streamId, text });
  };

  return {
    get status() {
      return status;
    },
    async send({ text }) {
      setStatus("working");
      streamId = null;
      streamed = "";
      try {
        const final = await runPrompt(sess, text, delta, ctx.log);
        if (!streamed) {
          const outId = `m_${Date.now().toString(36)}`;
          emit({ type: "delta_start", messageId: outId });
          emit({ type: "delta", messageId: outId, text: final });
          emit({ type: "assistant_done", messageId: outId });
          emit({ type: "message", message: { id: outId, role: "assistant", text: final, at: new Date().toISOString() } });
        } else {
          if (final.startsWith(streamed) && final.length > streamed.length) {
            const rest = final.slice(streamed.length);
            delta(rest);
          }
          emit({ type: "assistant_done", messageId: streamId });
          emit({ type: "message", message: { id: streamId, role: "assistant", text: final, at: new Date().toISOString() } });
        }
        streamId = null;
        streamed = "";
        setStatus("idle");
        return { ok: true, reply: final };
      } catch (e) {
        const message = String(e?.message || e);
        ctx.log("deepai send error:", message);
        emit({ type: "notice", level: "error", text: `DeepAI: ${message}` });
        if (streamId) {
          emit({ type: "assistant_done", messageId: streamId });
          streamId = null;
        }
        streamed = "";
        setStatus("error", message);
        return { ok: false, error: message };
      }
    },
    async stop() {
      if (!sess.threadId) return { ok: true };
      try {
        const rpc = await openRpc();
        try {
          await rpc.call("orchestration.dispatchCommand", {
            type: "thread.stop",
            commandId: crypto.randomUUID(),
            threadId: sess.threadId,
          }, 30000);
        } finally {
          rpc.close();
        }
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    },
    async listModels() {
      const models = await fetchDeepAiModels(ctx.log);
      return models.map(([id, name]) => ({ id, name, provider: "deepai" }));
    },
    async setModel(model) {
      const models = await fetchDeepAiModels(ctx.log);
      if (!models.some(([id]) => id === model)) return { ok: false, error: `unknown DeepAI model: ${model}` };
      sess.model = model;
      return { ok: true, model };
    },
    async introspect() {
      return { models: await this.listModels(), capabilities: { streaming: true, modelSwitch: true } };
    },
    async dispose() {
      try { activeRpc?.close?.(); } catch {}
      activeRpc = null;
    },
  };
}
