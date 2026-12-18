// Core server: HTTP + WebSocket for the UI, bot lifecycle, conversations, groups,
// orchestrator fan-out, bot-to-bot DMs, council skill, and computer-use locks.
//
// Deliberately dependency-free (Node builtins only) so nothing shadows Pi and the
// whole core stays small enough to read in one sitting.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { upgrade } from "./ws.mjs";
import { DATA, ROOT, ensure, log, readJson, writeJson, readText, writeText, appendJsonl, readJsonl, id, scrub } from "./util.mjs";
import * as store from "./botstore.mjs";
import { driverFor, driverCatalog } from "./drivers/index.mjs";
import { lanes, upsertCustomLane, resolveKeyEnv } from "./lanes.mjs";
import { scanProfiles } from "./drivers/hermes.mjs";
import { ADAPTERS } from "./drivers/t3-adapter.mjs";
import { computerStatus, setComputerLocks, laneTests, desktopLock } from "./computer.mjs";
import { runCouncil, councilState } from "./skills/council/index.mjs";
import { groupStore, routeGroupMessage } from "./groups.mjs";
import { roster, delegate } from "./orchestrator.mjs";
import { composioStatus, connectToolkit, startConnectFlow } from "./composio.mjs";
import { terminalOpen, terminalWrite, terminalClose } from "./terminal.mjs";
import { knownSite, openDedicated, profileState, obscuraProfileState, attachBrowserView } from "./browser.mjs";
import { webInfo } from "./drivers/web.mjs";
import { enqueue, cancelQueued, clearQueue, queueState, queueSnapshot, queueDepth, setQueueNotifier } from "./queue.mjs";
import { getVoiceConfig, updateVoiceConfig, speakText, transcribeAudio } from "./voice.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, "..", "ui");
const PORT = Number(process.env.BOTWS_PORT || getArg("--port") || 7787);

function getArg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

// ---------------------------------------------------------------- runtime state
const instances = new Map(); // botId -> driver instance
const sockets = new Set();
const messagesIndex = new Map(); // botId -> [messages] (in-memory mirror for the UI)

function broadcast(obj) {
  for (const s of sockets) s.send(obj);
}

setQueueNotifier((botId, state) => broadcast({ kind: "queue", botId, ...state }));

function emitFor(botId, conversationId) {
  return (event) => {
    const payload = { ...event, botId, conversationId, at: new Date().toISOString() };
    if (event.type === "message" && event.message) {
      const arr = messagesIndex.get(botId) || [];
      arr.push({ ...event.message, conversationId });
      messagesIndex.set(botId, arr.slice(-500));
      if (conversationId) {
        appendJsonl(path.join(store.botPaths(botId).convos, `${conversationId}.jsonl`), {
          kind: "message",
          ...event.message,
        });
      }
    }
    broadcast({ kind: "bot-event", ...payload });
  };
}

const runtime = { instances };

function instanceFor(botId) {
  if (instances.has(botId)) return instances.get(botId);
  const inst = makeInstance(botId);
  instances.set(botId, inst);
  runtime.instances = instances;
  return inst;
}


export function sendToBot(botId, text, { conversationId, images, groupId, from, quiet } = {}) {
  return enqueue(botId, { text, conversationId, images, groupId }, async () => {
    const bot = store.getBot(botId);
    const conv = conversationId || `c_${new Date().toISOString().slice(0, 10)}`;
    const inst = instanceFor(botId);
    // rebind emitter to this conversation
    inst.__ctx = inst.__ctx;
    const emit = emitFor(botId, conv);
    rebindEmit(inst, emit);
    if (from && from !== "user") {
      emit({ type: "message", message: { id: `m_${Date.now().toString(36)}`, role: "user", text, at: new Date().toISOString(), from } });
    } else if (!quiet) {
      emit({ type: "message", message: { id: `m_${Date.now().toString(36)}`, role: "user", text, at: new Date().toISOString() } });
    }
    const res = await inst.send({ conversationId: conv, text, images, groupId });
    return { ...res, conversationId: conv };
  });
}

// Drivers get their emit from ctx at creation; we keep a tiny hook to retarget it.
function rebindEmit(inst, emit) {
  if (inst.__setEmit) inst.__setEmit(emit);
  else if (inst.__ctx) inst.__ctx._emit = emit;
}

// Drivers get their emit through ctx; we keep a hook to retarget it per conversation.
function makeInstance(botId) {
  const bot = store.getBot(botId);
  const paths = store.botPaths(botId);
  const drv = driverFor(bot.type);
  const ctx = {
    bot,
    paths,
    log: (...a) => log(`[${bot.name}]`, ...a),
    env: () => process.env,
  };
  // Drivers destructure ctx.emit once at creation, so hand them a stable trampoline
  // that always forwards to the current conversation emitter. Rebind changes _emit.
  ctx._emit = emitFor(botId, null);
  ctx.emit = (ev) => ctx._emit(ev);
  const inst = drv.create(ctx);
  inst.__ctx = ctx;
  inst.__setEmit = (fn) => {
    ctx._emit = fn;
  };
  return inst;
}

// ---------------------------------------------------------------- bot-to-bot DM
export async function botMessage({ from, to, message, waitSeconds = 180 }) {
  const bots = store.listBots();
  const target = bots.find((b) => b.id === to || b.name.toLowerCase() === String(to).toLowerCase());
  if (!target) return { ok: false, error: `no bot named ${to}` };
  const sender = bots.find((b) => b.id === from);
  const dmConv = `dm_${[from, target.id].sort().join("_")}`;
  broadcast({
    kind: "bot-dm",
    from,
    fromName: sender?.name || from,
    to: target.id,
    toName: target.name,
    text: message,
    at: new Date().toISOString(),
  });
  const prompt =
    `[direct message from ${sender?.name || from} (bot ${from}) — reply to them, not to Jett]\n` +
    message +
    `\n\n(Answer only what you choose to share. You may save anything worth keeping into your own MEMORY.md, noted as learned from ${sender?.name || from}.)`;
  const res = await Promise.race([
    sendToBot(target.id, prompt, { conversationId: dmConv }),
    new Promise((r) => setTimeout(() => r({ ok: false, error: "timeout" }), (waitSeconds + 10) * 1000)),
  ]);
  const msgs = messagesIndex.get(target.id) || [];
  const last = [...msgs].reverse().find((m) => m.role === "assistant" && m.conversationId === dmConv);
  return { ok: !!res.ok, from: target.id, reply: last?.text || "(no reply yet)", conversationId: dmConv };
}

// ---------------------------------------------------------------- HTTP routing
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    return await staticFile(req, res, url);
  } catch (e) {
    log("ERR", e?.stack || e?.message || e);
    json(res, 500, { error: String(e?.message || e) });
  }
});

server.on("upgrade", (req, socket) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const vm = u.pathname.match(/^\/api\/bots\/([^/]+)\/browser\/view$/);
  if (vm) {
    let bot = null;
    try { bot = store.getBot(decodeURIComponent(vm[1])); } catch {}
    if (!bot) return socket.destroy();
    const viewClient = upgrade(req, socket);
    if (!viewClient) return;
    attachBrowserView(bot, viewClient, {
      width: u.searchParams.get("w"),
      height: u.searchParams.get("h"),
    }).catch((e) => {
      try {
        viewClient.send({ kind: "browser-view", state: "error", error: String(e?.message || e) });
        viewClient.close();
      } catch {}
    });
    return;
  }
  if (!req.url.startsWith("/ws")) return socket.destroy();
  const client = upgrade(req, socket);
  if (!client) return;
  sockets.add(client);
  client.send({ kind: "hello", drivers: driverCatalog(), bots: store.listBots().map(decorate), queues: queueSnapshot() });
  client.onmessage = async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.kind === "ping") return client.send({ kind: "pong" });
    if (msg.kind === "send") {
      const r = await sendToBot(msg.botId, msg.text, { conversationId: msg.conversationId });
      if (!r.ok) client.send({ kind: "error", botId: msg.botId, error: r.error });
      return client.send({ kind: "sent", botId: msg.botId, conversationId: r.conversationId });
    }
    if (msg.kind === "group-send") {
      await routeGroupMessage(msg.groupId, msg.text, msg.targetBotId, groupHooks);
      return client.send({ kind: "sent", groupId: msg.groupId });
    }
    if (msg.kind === "queue-cancel") {
      const removed = cancelQueued(msg.botId, msg.itemId);
      return client.send({ kind: "queue-cancelled", botId: msg.botId, itemId: msg.itemId, removed });
    }
    if (msg.kind === "stop") {
      clearQueue(msg.botId);
      const inst = instances.get(msg.botId);
      if (inst?.stop) await inst.stop();
      return client.send({ kind: "stopped", botId: msg.botId });
    }
    if (msg.kind === "steer") {
      const inst = instances.get(msg.botId);
      if (inst?.steer) await inst.steer(msg.text);
      return client.send({ kind: "steered", botId: msg.botId });
    }
    if (msg.kind === "terminal-open") {
      // UI sends only {cwd, botId}; merge the bot's terminal preset (command/args/env).
      const inst = msg.botId && store.getBot(msg.botId) ? instanceFor(msg.botId) : null;
      return terminalOpen(client, { ...(inst?.terminal || {}), ...msg });
    }
    if (msg.kind === "terminal-input") return terminalWrite(msg.sessionId, msg.data);
    if (msg.kind === "terminal-close") return terminalClose(msg.sessionId);
  };
});

async function api(req, res, url) {
  const p = url.pathname;

  // Voice transcription carries raw audio bytes and must be handled before JSON parsing.
  if (p === "/api/voice/transcribe" && req.method === "POST") {
    try {
      const audio = await readRawBody(req, 20 * 1024 * 1024);
      const mimeType = String(req.headers["content-type"] || "").replace(/;\s*codecs=[^;]*/ig, "").trim();
      const result = await transcribeAudio(audio, mimeType, { language: url.searchParams.get("language") || undefined });
      return json(res, 200, result);
    } catch (e) {
      return json(res, e.status || 502, { error: scrub(e.message || String(e)) });
    }
  }
  if (p === "/api/voice/config" && req.method === "GET") return json(res, 200, getVoiceConfig());
  if (p === "/api/voice/config" && req.method === "POST") {
    try {
      const body = await readBody(req);
      return json(res, 200, updateVoiceConfig(body));
    } catch (e) {
      return json(res, 400, { error: scrub(e.message || String(e)) });
    }
  }
  if (p === "/api/voice/tts" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const audio = await speakText(body.text, { voice: body.voice, rate: body.rate });
      res.writeHead(200, { "content-type": "audio/mpeg", "content-length": audio.length, "cache-control": "no-store" });
      return res.end(audio);
    } catch (e) {
      return json(res, e.status || 502, { error: scrub(e.message || String(e)) });
    }
  }
  const body = ["POST", "PATCH", "PUT", "DELETE"].includes(req.method) ? await readBody(req) : {};

  // ---- bots
  if (p === "/api/bots" && req.method === "GET") return json(res, 200, { bots: store.listBots().map(decorate) });
  if (p === "/api/bots" && req.method === "POST") {
    const bot = store.createBot(body);
    if (bot.orchestrator) clearOtherOrchestrators(bot.id);
    broadcast({ kind: "bots-changed" });
    return json(res, 200, { bot: decorate(store.getBot(bot.id)) });
  }
  let m = p.match(/^\/api\/bots\/([^/]+)$/);
  if (m) {
    const botId = m[1];
    if (req.method === "GET") return json(res, 200, { bot: decorate(store.getBot(botId)), soul: store.readSoul(botId), memory: store.readMemory(botId) });
    if (req.method === "PATCH" || req.method === "PUT") {
      const patch = { ...body };
      const updated = store.updateBot(botId, patch);
      if (updated.orchestrator) clearOtherOrchestrators(botId);
      await disposeInstance(botId);
      broadcast({ kind: "bots-changed" });
      return json(res, 200, { bot: decorate(updated) });
    }
    if (req.method === "DELETE") {
      await disposeInstance(botId);
      const r = store.deleteBot(botId, { keepFiles: body.keepFiles !== false });
      broadcast({ kind: "bots-changed" });
      return json(res, 200, r);
    }
  }
  m = p.match(/^\/api\/bots\/([^/]+)\/file\/([a-z]+)$/);
  if (m) {
    const [, botId, which] = m;
    const paths = store.botPaths(botId);
    const map = { soul: paths.soul, memory: paths.memory };
    if (req.method === "GET") return json(res, 200, { text: readText(map[which]) });
    if (req.method === "POST") {
      writeText(map[which], body.text || "");
      return json(res, 200, { ok: true });
    }
  }
  m = p.match(/^\/api\/bots\/([^/]+)\/queue$/);
  if (m && req.method === "GET") return json(res, 200, { botId: m[1], queue: queueState(m[1]) });
  if (m && req.method === "DELETE") return json(res, 200, { botId: m[1], removed: clearQueue(m[1]), queue: queueState(m[1]) });
  m = p.match(/^\/api\/bots\/([^/]+)\/conversations$/);
  if (m) return json(res, 200, { conversations: store.conversations(m[1]) });
  m = p.match(/^\/api\/bots\/([^/]+)\/conversation\/([^/]+)$/);
  if (m) return json(res, 200, { messages: readJsonl(path.join(store.botPaths(m[1]).convos, `${m[2]}.jsonl`)) });
  m = p.match(/^\/api\/bots\/([^/]+)\/models$/);
  if (m && req.method === "GET") {
    const inst = instanceFor(m[1]);
    const models = inst.listModels ? await inst.listModels() : [];
    return json(res, 200, { models });
  }
  m = p.match(/^\/api\/bots\/([^/]+)\/test$/);
  if (m && req.method === "POST") {
    const botId = m[1];
    const t0 = Date.now();
    try {
      await disposeInstance(botId);
      const r = await sendToBot(botId, body.prompt || "Reply with exactly: ready", { conversationId: `test_${Date.now()}` });
      const msgs = messagesIndex.get(botId) || [];
      const last = [...msgs].reverse().find((x) => x.role === "assistant");
      return json(res, 200, { ok: !!r.ok, ms: Date.now() - t0, reply: last?.text || "", error: r.error });
    } catch (e) {
      return json(res, 200, { ok: false, error: String(e?.message || e), ms: Date.now() - t0 });
    }
  }
  // ---- web bot: dedicated browser profile (fallback when a site refuses the webview)
  m = p.match(/^\/api\/bots\/([^/]+)\/browser$/);
  if (m) {
    const bot = store.getBot(m[1]);
    const url = bot.driver?.url || "https://muse.ai";
    const known = knownSite(url);
    if (req.method === "GET") {
      return json(res, 200, { ...known, url, profile: profileState(bot.id), obscura: obscuraProfileState(bot.id) });
    }
    if (req.method === "POST") {
      const r = await openDedicated(bot, url, { devtoolsPort: body.devtoolsPort });
      broadcast({
        kind: "bot-event",
        botId: bot.id,
        type: "notice",
        text: r.ok
          ? r.alreadyRunning
            ? `Focused ${bot.name}'s open Chromium window (${url})`
            : `Opened ${bot.name} in a dedicated Chromium profile (${url})`
          : `Could not open ${bot.name}'s browser window: ${r.error}`,
        level: r.ok ? "info" : "error",
      });
      return json(res, 200, r);
    }
  }

  // ---- workspace files (right panel)
  m = p.match(/^\/api\/bots\/([^/]+)\/workspace$/);
  if (m) {
    const root = store.botPaths(m[1]).workspace;
    const rel = url.searchParams.get("path") || ".";
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root)) return json(res, 400, { error: "outside workspace" });
    return json(res, 200, { path: rel, entries: listDir(abs) });
  }

  // ---- extra MCP servers the user wires by hand (data/mcps.json)
  if (p === "/api/mcps" && req.method === "GET") {
    const file = path.join(DATA, "mcps.json");
    const cfg = readJson(file, { mcpServers: {} }) || { mcpServers: {} };
    const available = Object.entries(cfg.mcpServers || {}).map(([name, s]) => ({
      name,
      description: s.description || "",
      url: !!s.url,
      command: s.command || "",
    }));
    return json(res, 200, { available, path: file });
  }

  // ---- lanes / drivers / profiles
  if (p === "/api/lanes" && req.method === "GET") return json(res, 200, { lanes: lanes() });
  if (p === "/api/lanes" && req.method === "POST") return json(res, 200, { lanes: upsertCustomLane(body) });
  if (p === "/api/drivers") return json(res, 200, { drivers: driverCatalog(), adapters: ADAPTERS });
  if (p === "/api/hermes/profiles") return json(res, 200, { profiles: scanProfiles() });
  if (p === "/api/roster") return json(res, 200, await roster(true));
  if (p === "/api/orchestrator/delegate" && req.method === "POST") return json(res, 200, await delegate(body));

  // ---- groups
  if (p === "/api/groups" && req.method === "GET") return json(res, 200, { groups: groupStore().list() });
  if (p === "/api/groups" && req.method === "POST") return json(res, 200, { group: groupStore().create(body) });
  m = p.match(/^\/api\/groups\/([^/]+)$/);
  if (m) {
    if (req.method === "GET") return json(res, 200, { group: groupStore().get(m[1]), messages: groupStore().messages(m[1]) });
    if (req.method === "PATCH") return json(res, 200, { group: groupStore().update(m[1], body) });
    if (req.method === "DELETE") return json(res, 200, groupStore().remove(m[1]));
  }
  m = p.match(/^\/api\/groups\/([^/]+)\/send$/);
  if (m && req.method === "POST") {
    const out = await routeGroupMessage(m[1], body.text, body.targetBotId);
    return json(res, 200, out);
  }

  // ---- bot to bot
  if (p === "/api/bot-message" && req.method === "POST") return json(res, 200, await botMessage(body));

  // ---- computer use
  if (p === "/api/computer" && req.method === "GET") return json(res, 200, await computerStatus());
  if (p === "/api/computer/locks" && req.method === "POST") return json(res, 200, setComputerLocks(body));
  if (p === "/api/computer/test" && req.method === "POST") return json(res, 200, await laneTests(body.lane, body));

  // ---- council
  if (p === "/api/council" && req.method === "POST") {
    runCouncil(body).catch((e) => log("council failed:", e.message));
    return json(res, 200, { started: true });
  }
  if (p === "/api/council/state") return json(res, 200, councilState());

  // ---- composio
  if (p === "/api/composio" && req.method === "GET") return json(res, 200, await composioStatus());
  if (p === "/api/composio/connect" && req.method === "POST") return json(res, 200, await startConnectFlow(body));
  if (p === "/api/composio/save" && req.method === "POST") return json(res, 200, connectToolkit(body));

  // ---- misc
  if (p === "/api/health") return json(res, 200, { ok: true, pid: process.pid, bots: store.listBots().length, rss: process.memoryUsage().rss });
  return json(res, 404, { error: "not found" });
}

// The sidebar needs a last-message preview across restarts, not just for bots that
// have been used since the core started. Read the newest conversation file from disk
// when the in-memory index is empty.
function previewFromDisk(botId) {
  try {
    const p = store.botPaths(botId);
    const dir = p.convos;
    if (!fs.existsSync(dir)) return null;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ f, t: fs.statSync(`${dir}/${f}`).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files) {
      const lines = fs.readFileSync(`${dir}/${f}`, "utf8").split("\n").filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const o = JSON.parse(lines[i]);
          const text = o.text || o.message?.text;
          if (o.role === "assistant" && text) return { text: String(text).slice(0, 120), at: o.at || null };
        } catch {}
      }
    }
  } catch {}
  return null;
}

function decorate(bot) {
  const inst = instances.get(bot.id);
  const mem = (messagesIndex.get(bot.id) || []).slice(-1)[0];
  const disk = mem ? null : previewFromDisk(bot.id);
  return {
    ...bot,
    status: inst?.status || "idle",
    queueDepth: queueDepth(bot.id),
    lastMessage: (mem?.text || disk?.text || "").slice(0, 90),
    lastMessageAt: mem?.at || disk?.at || null,
    gatewayWarning: inst?.gatewayWarning ? inst.gatewayWarning() : null,
    web: inst?.web || (bot.type === "web" ? webInfo(bot) : null),
    terminal: inst?.terminal || null,
  };
}

function clearOtherOrchestrators(keepId) {
  for (const b of store.listBots()) {
    if (b.id !== keepId && b.orchestrator) store.updateBot(b.id, { orchestrator: false });
  }
}

async function disposeInstance(botId) {
  clearQueue(botId);
  const inst = instances.get(botId);
  if (inst?.dispose) {
    try {
      await inst.dispose();
    } catch {}
  }
  instances.delete(botId);
}

function listDir(abs) {
  try {
    return fs
      .readdirSync(abs, { withFileTypes: true })
      .map((d) => ({ name: d.name, dir: d.isDirectory(), size: d.isDirectory() ? null : fs.statSync(path.join(abs, d.name)).size }))
      .slice(0, 300);
  } catch {
    return [];
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (d) => {
      b += d;
      if (b.length > 5_000_000) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(b ? JSON.parse(b) : {});
      } catch {
        resolve({});
      }
    });
  });
}
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        if (!settled) {
          settled = true;
          const error = new Error("Audio exceeds the 20 MB limit");
          error.status = 413;
          reject(error);
        }
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}
function json(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(s);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};
async function staticFile(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/") rel = "/index.html";
  let abs = path.join(UI_DIR, rel);
  if (!abs.startsWith(UI_DIR)) return json(res, 400, { error: "bad path" });
  if (!fs.existsSync(abs)) {
    // data images (screenshots, lane tests) are served from data/ — and a missing
    // one must 404, never fall back to index.html (that is how images silently break).
    if (rel.startsWith("/media/")) {
      const file = path.join(DATA, rel.replace("/media/", ""));
      if (file.startsWith(DATA) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { "content-type": file.endsWith(".png") ? "image/png" : "application/octet-stream" });
        return fs.createReadStream(file).pipe(res);
      }
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("no such image");
    }
    // an asset that is not an SPA route should 404 too
    if (path.extname(rel)) {
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("not found");
    }
    abs = path.join(UI_DIR, "index.html");
  }
  const ext = path.extname(abs);
  res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "cache-control": "no-store" });
  fs.createReadStream(abs).pipe(res);
}

// Global hooks used by the group/council modules so they never re-implement routing.
globalThis.__botwsSendToBot = (botId, text, opts = {}) => sendToBot(botId, text, opts);
globalThis.__botwsBotMessage = (opts = {}) => botMessage(opts);
globalThis.__botwsBroadcast = (obj) => broadcast(obj);
globalThis.__botwsMessages = (botId) => messagesIndex.get(botId) || [];
globalThis.__botwsStatus = () => {
  const out = {};
  for (const [id, inst] of instances) out[id] = (() => { try { return inst.status || "idle"; } catch { return "idle"; } })();
  return out;
};

server.listen(PORT, "127.0.0.1", () => {
  log(`Bot Workstation core on http://127.0.0.1:${PORT}`);
  ensure(path.join(DATA, "bots"));
  // Broadcast desktop lock/queue changes so the Computer pane can show the visible
  // lock ("who is driving, who is waiting") without polling from the browser.
  let lastLock = "";
  setInterval(() => {
    try {
      const l = desktopLock();
      const sig = JSON.stringify({ botId: l?.botId || null, queue: (l?.queue || []).map((q) => q.botId) });
      if (sig !== lastLock) {
        lastLock = sig;
        broadcast({ kind: "computer-lock", lock: l || null });
      }
    } catch {}
  }, 400).unref?.();
});

function shutdown() {
  for (const inst of instances.values()) inst?.dispose?.().catch?.(() => {});
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Hooks the group router needs: last assistant text per (bot, conversation) and
// a broadcast for system notices inside a group.
const groupHooks = {
  sendToBot: (botId, text, opts) => sendToBot(botId, text, opts),
  lastAssistantText: (botId, conv) => {
    const arr = messagesIndex.get(botId) || [];
    return [...arr].reverse().find((m) => m.role === "assistant" && (!conv || m.conversationId === conv))?.text || "";
  },
  emit: (obj) => broadcast(obj),
};
