// Capy native driver: the Capy HTTP API with a local session map, ported from the
// Python T3 adapter (`run_capy_api`). Particle-1 is the only model exposed here:
// every other Capy model is billable or not part of the free council seat.
// Quirks preserved: project-less device threads (no worktree checkout), linked-root
// fallback only for folders Capy already links, auto-launching the app when the
// device is offline, and the persisted thread map at ~/.local/share/t3-adapters.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync, execFile } from "node:child_process";
import { id, scrub } from "../util.mjs";

export const meta = {
  id: "capy",
  label: "Capy (Particle-1 API)",
  kind: "adapter",
  description:
    "Native Capy HTTP API driver with persisted thread sessions. Free Particle-1 only; project-less device threads, auto-launches the Capy app when offline.",
  requires: "Capy app on this machine (auto-launched) and ~/.local/share/t3-adapters/.capy-api-key (or CAPY_API_KEY)",
  acceptsModel: true,
};

const HOME = process.env.HOME || os.homedir();
const ADAPTER_DIR = path.join(HOME, ".local", "share", "t3-adapters");
const KEY_FILE = path.join(ADAPTER_DIR, ".capy-api-key");
const SESS_FILE = path.join(ADAPTER_DIR, ".capy-sessions.json");
const TRUST_FILE = path.join(HOME, ".config", "Capy", "device-trust.json");
const WORKSPACES_FILE = path.join(HOME, ".capy", "device", "workspaces.json");
// Resolve the installed Capy AppImage dynamically: the updater can move the
// installed file to `~/.cache/@capydesktop-updater/pending/capy-<new>.AppImage`
// while the desktop entry still points at the old version. Pick the newest
// executable AppImage found in either location.
function findCapyGui() {
  const dirs = [
    "/home/jett/Applications",
    path.join(HOME, "Applications"),
    path.join(HOME, ".cache", "@capydesktop-updater", "pending"),
  ];
  const candidates = [];
  for (const dir of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^capy-.*\.AppImage$/i.test(name)) continue;
      const p = path.join(dir, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.size > 0) candidates.push({ p, name });
      } catch {}
    }
  }
  const ver = (name) => (name.match(/capy-(\d+)\.(\d+)\.(\d+)/) || []).slice(1).map(Number);
  candidates.sort((a, b) => {
    const va = ver(a.name);
    const vb = ver(b.name);
    for (let i = 0; i < 3; i++) if ((va[i] || 0) !== (vb[i] || 0)) return (vb[i] || 0) - (va[i] || 0);
    return a.name.localeCompare(b.name);
  });
  return candidates[0]?.p || "/home/jett/Applications/capy-0.11.1-x86_64.AppImage";
}
const GUI = findCapyGui();
const API = "https://api.capy.ai/api/v1";

export const DEFAULT_MODEL = "particle/particle-1";
export const CAPY_MODELS = [{ id: DEFAULT_MODEL, name: "Particle-1 (free)" }];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readKey() {
  if (process.env.CAPY_API_KEY) return process.env.CAPY_API_KEY.trim();
  try {
    return fs.readFileSync(KEY_FILE, "utf8").trim();
  } catch {
    return "";
  }
}

// ── persisted session map (sid -> {threadId, model, cwd, updated}) ────────────
function readSessionsFromDisk() {
  try {
    const d = JSON.parse(fs.readFileSync(SESS_FILE, "utf8"));
    return d && typeof d === "object" && !Array.isArray(d) ? d : {};
  } catch {
    return {};
  }
}

let sessions = null;
function sessionsMap() {
  if (!sessions) sessions = readSessionsFromDisk();
  return sessions;
}

function saveSessions() {
  const items = Object.entries(sessionsMap())
    .sort((a, b) => (b[1]?.updated || 0) - (a[1]?.updated || 0))
    .slice(0, 100);
  const data = Object.fromEntries(items);
  fs.mkdirSync(ADAPTER_DIR, { recursive: true });
  const tmp = `${SESS_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, SESS_FILE);
  try {
    fs.chmodSync(SESS_FILE, 0o600);
  } catch {}
}

function persistSession(sid, tid, model, cwd) {
  if (!sid) return;
  sessionsMap()[sid] = { threadId: tid, model, cwd: cwd || null, updated: Date.now() / 1000 };
  try {
    saveSessions();
  } catch {
    // The thread still works; the mapping just won't survive a restart.
  }
}

function forgetSession(sid) {
  if (!sid) return;
  if (Object.prototype.hasOwnProperty.call(sessionsMap(), sid)) {
    delete sessionsMap()[sid];
    try {
      saveSessions();
    } catch {}
  }
}

export function capyStoredSessions() {
  return readSessionsFromDisk();
}

// ── device / app helpers ------------------------------------------------------
function deviceId() {
  try {
    const trust = JSON.parse(fs.readFileSync(TRUST_FILE, "utf8"));
    const first = Object.values(trust.threads || {})[0];
    return first?.deviceId || null;
  } catch {
    return null;
  }
}

function linkedRoot(cwd) {
  if (!cwd) return null;
  try {
    const d = JSON.parse(fs.readFileSync(WORKSPACES_FILE, "utf8"));
    const roots = (d.folders || []).map((f) => f.root).filter(Boolean).map((r) => fs.realpathSync(r));
    const real = fs.realpathSync(cwd);
    return roots.includes(real) ? real : null;
  } catch {
    return null;
  }
}

function capyRunning() {
  try {
    execFileSync("pgrep", ["-x", "capy"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function launchCapyApp() {
  return new Promise((resolve) => {
    const env = { ...process.env, HYPRUSE_BACKGROUND: "1" };
    execFile(
      "uvx",
      ["hypruse", "launch", "--background", "--workspace", "98", "--wait", "25", GUI, "--json"],
      { env, timeout: 60000, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        try {
          const last = String(stdout || "").trim().split("\n").pop();
          resolve(!!JSON.parse(last).ok);
        } catch {
          resolve(!err);
        }
      }
    );
  });
}

async function ensureCapyApp() {
  if (capyRunning()) return true;
  await launchCapyApp();
  for (let i = 0; i < 30; i++) {
    if (capyRunning()) return true;
    await sleep(1000);
  }
  return capyRunning();
}

// ── HTTP ----------------------------------------------------------------------
async function capyHttp(method, url, key, body, timeoutMs = 120000) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: body != null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const err = new Error(`capy ${method} ${new URL(url).pathname} failed: ${e.message}`);
    err.status = 0;
    err.body = "";
    throw err;
  }
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`capy HTTP ${res.status}: ${scrub(text.slice(0, 500))}`);
    err.status = res.status;
    err.body = text.slice(0, 500);
    throw err;
  }
  try {
    return JSON.parse(text || "{}");
  } catch {
    throw new Error(`capy returned invalid JSON from ${new URL(url).pathname}: ${scrub(text.slice(0, 200))}`);
  }
}

function itemsOf(d) {
  if (Array.isArray(d)) return d;
  if (!d || typeof d !== "object") return [];
  return d.items || d.projects || d.messages || d.data || [];
}

async function threadTexts(key, tid) {
  const texts = [];
  let after = null;
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const url = `${API}/threads/${encodeURIComponent(tid)}/messages${after ? `?after=${encodeURIComponent(after)}` : ""}`;
    const d = await capyHttp("GET", url, key);
    for (const m of itemsOf(d)) {
      if (m?.source === "assistant" || m?.source === "agent" || m?.role === "assistant" || m?.role === "agent") {
        const c = m.text ?? m.content ?? "";
        texts.push(typeof c === "string" ? c : JSON.stringify(c));
      }
    }
    after = d && typeof d === "object" && !Array.isArray(d) ? d.cursor : null;
    if (!after || seen.has(after)) break;
    seen.add(after);
  }
  return texts;
}

async function createThread(key, prompt, model, cwd, log) {
  const device = deviceId();
  if (device) await ensureCapyApp();
  const body = { requestId: crypto.randomUUID().replace(/-/g, ""), message: prompt, model: { modelId: model } };
  let linked = linkedRoot(cwd);
  if (device && linked) body.device = { deviceId: device, workspace: { kind: "linked", root: linked } };
  else if (device) body.device = { deviceId: device, workspace: { kind: "worktree" } };

  let delay = 5000;
  let t = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      t = await capyHttp("POST", `${API}/threads`, key, body);
      break;
    } catch (e) {
      const err = String(e.body || e.message || "").slice(0, 500);
      if (linked && (err.includes("does not link") || err.toLowerCase().includes("linked"))) {
        linked = null;
        if (device) body.device = { deviceId: device, workspace: { kind: "worktree" } };
        body.requestId = crypto.randomUUID().replace(/-/g, "");
        continue;
      }
      if (err.includes("device is offline") && attempt < 5) {
        log?.("capy device offline; launching app", `attempt ${attempt + 1}`);
        await ensureCapyApp();
        await sleep(delay);
        delay = Math.min(delay * 2, 30000);
        continue;
      }
      if (err.includes("device is offline")) {
        throw new Error("capy device still offline after launching the app and retrying for ~1m; open Capy on the Fortis and retry");
      }
      throw new Error(`capy create thread ${e.status || ""}: ${scrub(err)}`.trim());
    }
  }
  if (!t) throw new Error("capy create thread: no response");
  const tid = t.id || t.threadId || t.thread?.id;
  if (!tid) throw new Error(`capy create thread: no id in ${scrub(JSON.stringify(t).slice(0, 300))}`);
  return tid;
}

async function sendMessage(key, tid, prompt, model, log) {
  const body = {
    text: prompt,
    delivery: "queue",
    clientKey: crypto.randomUUID().replace(/-/g, ""),
    model: { modelId: model },
  };
  let delay = 5000;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return await capyHttp("POST", `${API}/threads/${encodeURIComponent(tid)}/message`, key, body);
    } catch (e) {
      const err = String(e.body || e.message || "").slice(0, 500);
      if (err.includes("device is offline") && attempt < 5) {
        log?.("capy device offline; launching app", `attempt ${attempt + 1}`);
        await ensureCapyApp();
        await sleep(delay);
        delay = Math.min(delay * 2, 30000);
        continue;
      }
      if (err.includes("device is offline")) {
        throw new Error("capy device still offline after launching the app and retrying for ~1m; open Capy on the Fortis and retry");
      }
      if (e.status) e.message = `capy send ${e.status}: ${scrub(err)}`;
      throw e;
    }
  }
  throw new Error("capy send: no response");
}

function askText(ask) {
  if (ask && typeof ask === "object") return String(ask.text || JSON.stringify(ask));
  return String(ask || "");
}

async function waitForReply(key, tid, baseline, isCancelled, log) {
  await sleep(3000); // thread can read idle briefly before the agent picks up
  let idleNoNew = 0;
  for (let i = 0; i < 180; i++) {
    if (isCancelled()) return "(capy request cancelled)";
    const st = await capyHttp("GET", `${API}/threads/${encodeURIComponent(tid)}`, key);
    const status = st.status || "";
    if (status === "idle" || status === "failed" || status === "archived") {
      const texts = await threadTexts(key, tid);
      if (texts.length > baseline) return texts[texts.length - 1];
      if (st.ask) return `(capy API thread ${tid} blocked: ${askText(st.ask)})`;
      if (status === "failed" || status === "archived") {
        return `(capy API thread ${tid} ended ${status} with no new assistant message)`;
      }
      idleNoNew++;
      if (idleNoNew >= 18) {
        return `(capy API thread ${tid} stayed idle with no new reply; check it in Capy)`;
      }
    } else {
      idleNoNew = 0;
    }
    await sleep(5000);
  }
  const texts = await threadTexts(key, tid);
  return texts.length > baseline
    ? texts[texts.length - 1]
    : `(capy API thread ${tid} timed out after 15m; check it in Capy)`;
}

// ── driver instance -----------------------------------------------------------
export function create(ctx) {
  const { bot, paths, log } = ctx;
  let status = "idle";
  let cancelled = false;
  let sid = bot.driver?.sessionId || bot.id;
  let selectedModel = bot.model || DEFAULT_MODEL;

  const emit = (ev) => {
    try {
      ctx.emit(ev);
    } catch {}
  };
  const setStatus = (s, detail = "") => {
    status = s;
    emit({ type: "status", status: s, detail });
  };
  const notice = (text, level = "info") => emit({ type: "notice", text, level });
  const debug = (...a) => {
    if (process.env.CAPY_DEBUG) log?.("[capy]", ...a);
  };

  function modelForSend() {
    if (!selectedModel) selectedModel = DEFAULT_MODEL;
    if (selectedModel !== DEFAULT_MODEL) {
      throw new Error(
        `Capy is Particle-1 only (got ${selectedModel}); DeepSeek/GLM via the Capy API are billable and blocked`
      );
    }
    return selectedModel;
  }

  return {
    meta,
    get status() {
      return status;
    },
    async send({ text, conversationId }) {
      cancelled = false;
      const key = readKey();
      if (!key) {
        const error = "capy API key missing: save it to ~/.local/share/t3-adapters/.capy-api-key or set CAPY_API_KEY";
        notice(error, "error");
        setStatus("error", error);
        return { ok: false, error };
      }
      let model;
      try {
        model = modelForSend();
      } catch (e) {
        notice(e.message, "error");
        setStatus("error", e.message);
        return { ok: false, error: e.message };
      }
      setStatus("working");
      try {
        let tid = sessionsMap()[sid]?.threadId || null;
        let prefix = "";
        // A stored thread that disappears/404s/asks about a worktree falls through to a fresh thread.
        if (tid) {
          let st;
          try {
            st = await capyHttp("GET", `${API}/threads/${encodeURIComponent(tid)}`, key);
          } catch (e) {
            if (e.status !== 404) throw e;
            forgetSession(sid);
            tid = null;
            prefix = "(previous Capy thread was unavailable; started a new thread, prior context lost)\n";
          }
          if (tid) {
            if (st.archived || st.status === "archived") {
              await capyHttp("POST", `${API}/threads/${encodeURIComponent(tid)}/unarchive`, key, {});
              st = await capyHttp("GET", `${API}/threads/${encodeURIComponent(tid)}`, key);
            }
            if (st.ask && !["working", "running", "queued", "pending", "waiting"].includes(st.status)) {
              const ask = askText(st.ask);
              if (ask.includes("worktree") || ask.includes("No commits")) {
                forgetSession(sid);
                tid = null;
                prefix = "(previous Capy thread was blocked preparing a worktree; started a fresh no-project thread, prior context lost)\n";
              } else {
                const out = `(capy API thread ${tid} blocked: ${ask})`;
                setStatus("idle");
                emit({ type: "message", message: { id: id("m"), role: "assistant", text: out, at: new Date().toISOString() } });
                return { ok: true, reply: out };
              }
            }
            if (tid) {
              const baseline = (await threadTexts(key, tid)).length;
              await ensureCapyApp();
              try {
                await sendMessage(key, tid, text, model, debug);
              } catch (e) {
                if (e.status !== 404) throw e;
                forgetSession(sid);
                tid = null;
                prefix = "(previous Capy thread was unavailable; started a new thread, prior context lost)\n";
              }
              if (tid) {
                persistSession(sid, tid, model, paths?.workspace || null);
                const reply = await waitForReply(key, tid, baseline, () => cancelled, debug);
                const out = prefix + reply;
                if (prefix) notice(prefix.trim(), "warn");
                setStatus("idle");
                emit({ type: "message", message: { id: id("m"), role: "assistant", text: out, at: new Date().toISOString() } });
                return { ok: true, reply: out, threadId: tid };
              }
            }
          }
        }
        debug("creating thread", model, paths?.workspace || "(no cwd)");
        tid = await createThread(key, text, model, paths?.workspace || null, debug);
        debug("created", tid);
        persistSession(sid, tid, model, paths?.workspace || null);
        const reply = await waitForReply(key, tid, 0, () => cancelled, debug);
        const out = prefix + reply;
        if (prefix) notice(prefix.trim(), "warn");
        setStatus("idle");
        emit({ type: "message", message: { id: id("m"), role: "assistant", text: out, at: new Date().toISOString() } });
        return { ok: true, reply: out, threadId: tid };
      } catch (e) {
        const error = scrub(String(e?.message || e));
        notice(error, "error");
        setStatus("error", error);
        return { ok: false, error };
      }
    },
    async stop() {
      cancelled = true;
      return { ok: true };
    },
    async listModels() {
      return CAPY_MODELS.map((m) => ({ ...m }));
    },
    async setModel(model) {
      const wanted = String(model || "");
      if (wanted !== DEFAULT_MODEL) {
        return { ok: false, error: "Capy is Particle-1 only; billable Capy models are blocked" };
      }
      selectedModel = wanted;
      const rec = sessionsMap()[sid];
      if (rec) {
        rec.model = wanted;
        rec.updated = Date.now() / 1000;
        try {
          saveSessions();
        } catch {}
      }
      return { ok: true, model: wanted };
    },
    async introspect() {
      return {
        models: CAPY_MODELS.map((m) => ({ ...m })),
        sessionId: sid,
        capabilities: { streaming: false, modelSwitch: false, sessionLoad: true, sessionList: true },
      };
    },
    async listSessions() {
      return Object.entries(readSessionsFromDisk()).map(([sessionId, rec]) => ({
        sessionId,
        cwd: rec.cwd || paths?.workspace || HOME,
        title: `Capy thread ${String(rec.threadId || "").slice(0, 20)}`,
        model: rec.model || DEFAULT_MODEL,
        updated: rec.updated,
      }));
    },
    async loadSession(sessionId) {
      const rec = readSessionsFromDisk()[sessionId];
      if (!rec) return { ok: false, error: `unknown Capy session ${sessionId}` };
      sid = sessionId;
      if (rec.model === DEFAULT_MODEL) selectedModel = rec.model;
      return { ok: true, sessionId: sid, model: selectedModel, cwd: rec.cwd || null };
    },
    async resumeSession(sessionId) {
      const rec = readSessionsFromDisk()[sessionId];
      if (!rec) return { ok: false, error: `unknown Capy session ${sessionId}` };
      sid = sessionId;
      if (rec.model === DEFAULT_MODEL) selectedModel = rec.model;
      return { ok: true, sessionId: sid, model: selectedModel, cwd: rec.cwd || null };
    },
    dispose() {
      cancelled = true;
    },
  };
}
