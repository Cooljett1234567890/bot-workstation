// Core server: HTTP + WebSocket for the UI, bot lifecycle, conversations, groups,
// orchestrator fan-out, bot-to-bot DMs, council skill, and computer-use locks.
//
// Deliberately dependency-free (Node builtins only) so nothing shadows Pi and the
// whole core stays small enough to read in one sitting.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { upgrade } from "./ws.mjs";
import { DATA, ROOT, ensure, log, readJson, writeJson, readText, writeText, appendJsonl, readJsonl, id, scrub, scrubDeep } from "./util.mjs";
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
import { enqueue, cancelQueued, cancelDelivery, clearQueue, queueState, queueSnapshot, queueDepth, setQueueNotifier } from "./queue.mjs";
import { getVoiceConfig, updateVoiceConfig, speakText, transcribeAudio } from "./voice.mjs";
import { createDeliveryStore, reconcileRecord } from "./deliveries.mjs";
import { listApprovals, getApproval, requestApproval, decideApproval, setApprovalNotifier } from "./approvals.mjs";
import { setRoutineRunner, setRoutineNotifier, startScheduler, stopScheduler, listRoutines, getRoutine, createRoutine, updateRoutine, removeRoutine, runRoutineNow, routineHistory } from "./scheduler.mjs";
import { vault, vaultStatus, listSecrets, setSecret, removeSecret, vaultUseSecret, vaultAudit, vaultAllowlistFor, vaultBrokerToken } from "./vault.mjs";
import { mobile, enabled as mobileEnabled, setEnabled as setMobileEnabled, pair as pairMobile, exchange as exchangeMobile, verify as verifyMobile, revoke as revokeMobile, revokeAll as revokeAllMobile, sessions as mobileSessions, activePairing as activeMobilePairing } from "./mobile.mjs";
import { buildNeeds, markConversationRead, seedNeedsState, conversationMessages, listArtifacts, resolveArtifactPath, workspaceOverview } from "./needs.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, "..", "ui");
const PORT = Number(process.env.BOTWS_PORT || getArg("--port") || 7787);
if (!process.env.BOTWS_PORT) process.env.BOTWS_PORT = String(PORT);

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

setQueueNotifier((botId, state) => { broadcast({ kind: "queue", botId, ...state }); scheduleNeeds(); });

// ---------------------------------------------------------------- items A-E helpers
const deliveryStore = createDeliveryStore();
deliveryStore.setNotifier((record, event) => {
  broadcast(scrubDeep({ kind: "delivery", event, delivery: record }));
  scheduleNeeds();
});
const inFlightDeliveries = new Set();
let needsTimer = null;
let tailnetServer = null;
setApprovalNotifier(
  (approval) => { broadcast(scrubDeep({ kind: "approval", approval })); scheduleNeeds(); },
  (resolved) => { broadcast(scrubDeep({ kind: "approval-resolved", ...resolved })); scheduleNeeds(); },
);

function scheduleNeeds() {
  if (needsTimer) return;
  needsTimer = setTimeout(() => {
    needsTimer = null;
    try { broadcast(scrubDeep({ kind: "needs", needs: needsSnapshot() })); } catch {}
  }, 60);
  if (typeof needsTimer.unref === "function") needsTimer.unref();
}

function isLoopback(addr) {
  const a = String(addr || "");
  return !a || a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}
function tokenFromReq(req) {
  const h = String(req.headers.authorization || "");
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function statusMap() {
  const out = {};
  for (const [bid, inst] of instances) {
    try { out[bid] = inst.status || "idle"; } catch { out[bid] = "idle"; }
  }
  return out;
}

function allMessages(botId) {
  try { return scrubDeep(conversationMessages(botId, null, messagesIndex.get(botId) || [])); } catch { return []; }
}

function latestConversationId(botId) {
  try {
    const dir = store.botPaths(botId).convos;
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ c: f.slice(0, -6), t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    if (files.length) return files[0].c;
  } catch {}
  const mem = [...(messagesIndex.get(botId) || [])].reverse().find((m) => m.conversationId);
  return mem?.conversationId || `c_${new Date().toISOString().slice(0, 10)}`;
}

function hasUserDeliveryEcho(botId, conversationId, deliveryId) {
  if (!botId || !conversationId || !deliveryId) return false;
  const msgs = allMessages(botId);
  return msgs.some((m) => m.role === "user" && m.conversationId === conversationId && String(m.deliveryId || "") === String(deliveryId));
}

function findReplyForDelivery(botId, conversationId, deliveryId) {
  const msgs = allMessages(botId).filter((m) => m.conversationId === conversationId);
  const u = msgs.findIndex((m) => m.role === "user" && String(m.deliveryId || "") === String(deliveryId));
  if (u < 0) return null;
  for (let i = u + 1; i < msgs.length; i++) {
    if (msgs[i].role === "user") break;
    if (msgs[i].role === "assistant") return msgs[i];
  }
  return null;
}

function needsSnapshot() {
  const bots = store.listBots();
  const groups = (() => {
    try {
      return groupStore().list().map((g) => ({ ...g, messages: groupStore().messages(g.id).slice(-200) }));
    } catch { return []; }
  })();
  return buildNeeds({
    dataDir: DATA,
    bots,
    deliveryStore,
    approvals: listApprovals(),
    routines: listRoutines(),
    queues: queueSnapshot(),
    groups,
    messagesForBot: (botId) => allMessages(botId),
    statuses: statusMap(),
    now: new Date(),
  });
}

async function dispatchDelivery(id) {
  let rec = deliveryStore.get(id);
  if (!rec) return { ok: false, error: `delivery not found: ${id}` };
  if (rec.state !== "pending") {
    return { ok: rec.state === "sending" || rec.state === "accepted" || rec.state === "replied", duplicate: true, delivery: rec };
  }
  if (inFlightDeliveries.has(id)) return { ok: true, inFlight: true, duplicate: true, delivery: rec };
  const bot = (() => { try { return store.getBot(rec.botId); } catch { return null; } })();
  if (!bot) {
    try { deliveryStore.markFailed(id, `no such bot: ${rec.botId}`); } catch {}
    scheduleNeeds();
    return { ok: false, error: `no such bot: ${rec.botId}`, delivery: deliveryStore.get(id) };
  }
  const conv = rec.conversationId || `c_${new Date().toISOString().slice(0, 10)}`;
  if (!rec.conversationId) { try { rec = deliveryStore.update(id, { conversationId: conv }); } catch {} }
  // Reconcile by id before re-dispatching: if the user echo already landed,
  // never start a second provider turn. Treat it as accepted/replied instead.
  if (hasUserDeliveryEcho(rec.botId, conv, id)) {
    try {
      if (rec.state === "pending") rec = deliveryStore.markSending(id);
      const echoedReply = findReplyForDelivery(rec.botId, conv, id);
      let cur = deliveryStore.get(id);
      if (cur?.state === "sending") cur = deliveryStore.markAccepted(id);
      if (echoedReply && cur?.state === "accepted") cur = deliveryStore.markReplied(id, { replyMessageId: echoedReply.id || null });
      scheduleNeeds();
      return { ok: true, duplicate: true, reconciled: true, reply: echoedReply?.text || "", conversationId: conv, delivery: cur || deliveryStore.get(id) };
    } catch (e) { log("delivery echo reconcile failed:", id, e?.message || e); }
  }
  try { rec = deliveryStore.markSending(id); } catch (e) { return { ok: false, error: e.message, delivery: deliveryStore.get(id) }; }
  inFlightDeliveries.add(id);
  const alreadyEchoed = hasUserDeliveryEcho(rec.botId, conv, id);
  try {
    const r = await sendToBot(rec.botId, rec.text, { conversationId: conv, deliveryId: id, quiet: alreadyEchoed });
    if (!r.ok) {
      try { deliveryStore.markFailed(id, r.cancelled ? "stopped" : (r.error || "send failed")); } catch {}
      scheduleNeeds();
      return { ok: false, error: r.error || "send failed", cancelled: !!r.cancelled, delivery: deliveryStore.get(id) };
    }
    let cur = deliveryStore.get(id);
    if (cur?.state === "sending") cur = deliveryStore.markAccepted(id);
    const reply = findReplyForDelivery(rec.botId, conv, id);
    if (reply && cur?.state === "accepted") {
      cur = deliveryStore.markReplied(id, { replyMessageId: reply.id || null });
    }
    scheduleNeeds();
    return { ok: true, reply: reply?.text || "", conversationId: conv, delivery: cur || deliveryStore.get(id) };
  } catch (e) {
    try { deliveryStore.markFailed(id, e?.message || String(e)); } catch {}
    scheduleNeeds();
    return { ok: false, error: scrub(String(e?.message || e)), delivery: deliveryStore.get(id) };
  } finally {
    inFlightDeliveries.delete(id);
    scheduleNeeds();
  }
}

function sendMessageDelivery({ id: reqId, botId, text, conversationId, groupId, source } = {}) {
  if (!botId) throw Object.assign(new Error("botId required"), { status: 400 });
  if (reqId) {
    const existing = deliveryStore.get(reqId);
    if (existing) {
      if (existing.state === "pending") dispatchDelivery(existing.id).catch(() => {});
      return { ok: existing.state !== "failed", duplicate: true, record: deliveryStore.get(existing.id) || existing, delivery: deliveryStore.get(existing.id) || existing, error: existing.state === "failed" ? existing.error : undefined };
    }
  }
  if (String(text ?? "").length === 0 && !reqId) throw Object.assign(new Error("text required"), { status: 400 });
  const { record, duplicate } = deliveryStore.create({ id: reqId || undefined, botId, text: String(text ?? ""), conversationId, groupId, source: source || "chat" });
  if (!duplicate) dispatchDelivery(record.id).catch((e) => log("delivery dispatch failed:", e?.message || e));
  const cur = deliveryStore.get(record.id) || record;
  return { ok: true, duplicate, record: cur, delivery: cur };
}

function retryDeliveryRecord(id, botId) {
  const rec = deliveryStore.get(id, botId);
  if (!rec) throw Object.assign(new Error("delivery not found"), { status: 404 });
  const pending = deliveryStore.retry(id, rec.botId);
  dispatchDelivery(id).catch((e) => log("delivery retry failed:", e?.message || e));
  return { ok: true, delivery: deliveryStore.get(id) || pending };
}
function dismissDeliveryRecord(id, botId) {
  const rec = deliveryStore.get(id, botId);
  if (!rec) throw Object.assign(new Error("delivery not found"), { status: 404 });
  const out = deliveryStore.dismiss(id, rec.botId);
  try { deliveryStore.update(id, { dismissed: true }, rec.botId); } catch {}
  scheduleNeeds();
  return { ok: true, delivery: deliveryStore.get(id) || out };
}

// Targeted stop used by routine timeout/abort: only the matching delivery's
// queued job (or the driver turn if it is the one running) is cancelled. Other
// user deliveries queued behind it stay intact.
async function cancelDeliveryRun(botId, deliveryId) {
  const hit = cancelDelivery(botId, deliveryId);
  if (hit.running) {
    const inst = instances.get(botId);
    if (inst?.stop) { try { await inst.stop(); } catch {} }
  }
  scheduleNeeds();
  return hit;
}

async function stopBot(botId) {
  clearQueue(botId);
  for (const rec of deliveryStore.list({ botId })) {
    if (rec.state === "pending" || rec.state === "sending") { try { deliveryStore.markFailed(rec.id, "stopped"); } catch {} }
  }
  const inst = instances.get(botId);
  if (inst?.stop) { try { await inst.stop(); } catch {} }
  scheduleNeeds();
  return { ok: true, botId };
}

function markRead({ botId, conversationId, upTo } = {}) {
  if (!botId) throw Object.assign(new Error("botId required"), { status: 400 });
  let conv = conversationId || null;
  if (!conv) {
    const msgs = allMessages(botId);
    if (upTo) {
      const hit = msgs.find((m) => String(m.id) === String(upTo));
      conv = hit?.conversationId || null;
    }
    conv = conv || latestConversationId(botId);
  }
  const marker = markConversationRead({ dataDir: DATA, botId, conversationId: conv, upTo: upTo || undefined });
  scheduleNeeds();
  return { ok: true, botId, conversationId: conv, marker, needs: needsSnapshot() };
}

function tailnetIp() {
  if (process.env.BOTWS_TAILNET_IP) return process.env.BOTWS_TAILNET_IP;
  try {
    const out = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: 2500 }).trim().split(/\s+/)[0];
    if (/^100\./.test(out)) return out;
  } catch {}
  try {
    const out = execFileSync("ip", ["-4", "-o", "addr", "show", "dev", "tailscale0"], { encoding: "utf8", timeout: 2000 });
    const m = out.match(/inet\s+(100\.\d+\.\d+\.\d+)/);
    if (m) return m[1];
  } catch {}
  return null;
}

function syncTailnetListener(wantEnabled) {
  if (process.env.BOTWS_NO_TAILNET_BIND === "1") return;
  if (wantEnabled) {
    if (tailnetServer) return;
    const ip = tailnetIp();
    if (!ip) { log("mobile: no tailnet IP found; tailnet listener not started (localhost only)"); return; }
    try {
      tailnetServer = http.createServer(handleRequest);
      tailnetServer.on("upgrade", (req, socket) => handleUpgrade(req, socket, { tailnet: true }));
      tailnetServer.on("error", (e) => { log("mobile tailnet listener error:", e?.message || e); tailnetServer = null; });
      tailnetServer.listen(PORT, ip, () => log(`mobile tailnet listener on http://${ip}:${PORT}/m/`));
    } catch (e) { log("mobile tailnet bind failed:", e?.message || e); tailnetServer = null; }
  } else if (tailnetServer) {
    try { tailnetServer.close(); } catch {}
    tailnetServer = null;
  }
}

function emitFor(botId, conversationId) {
  return (event) => {
    const payload = { ...event, botId, conversationId, at: new Date().toISOString() };
    if (event.type === "message" && event.message) {
      const msg = { ...event.message };
      if (!msg.id) msg.id = `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      if (!msg.at) msg.at = payload.at;
      const safeMsg = scrubDeep(msg);
      payload.message = safeMsg;
      const arr = messagesIndex.get(botId) || [];
      arr.push({ ...safeMsg, conversationId });
      messagesIndex.set(botId, arr.slice(-500));
      if (conversationId) {
        appendJsonl(path.join(store.botPaths(botId).convos, `${conversationId}.jsonl`), {
          kind: "message",
          ...safeMsg,
          conversationId,
        });
      }
      const clean = scrubDeep({ kind: "message", botId, conversationId, message: safeMsg, at: payload.at });
      broadcast(clean);
      scheduleNeeds();
    }
    if (event.type === "status") {
      broadcast(scrubDeep({ kind: "status", botId, status: event.status || "idle", detail: event.detail || null, at: payload.at }));
      scheduleNeeds();
    }
    broadcast(scrubDeep({ kind: "bot-event", ...payload }));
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


export function sendToBot(botId, text, { conversationId, images, groupId, from, quiet, deliveryId } = {}) {
  return enqueue(botId, { text, conversationId, images, groupId, deliveryId }, async () => {
    const bot = store.getBot(botId);
    const conv = conversationId || `c_${new Date().toISOString().slice(0, 10)}`;
    const inst = instanceFor(botId);
    const emit = emitFor(botId, conv);
    rebindEmit(inst, emit);
    if (from && from !== "user") {
      emit({ type: "message", message: { id: deliveryId || `m_${Date.now().toString(36)}`, role: "user", text, at: new Date().toISOString(), from, deliveryId: deliveryId || null } });
    } else if (!quiet) {
      emit({ type: "message", message: { id: deliveryId || `m_${Date.now().toString(36)}`, role: "user", text, at: new Date().toISOString(), deliveryId: deliveryId || null } });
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
  broadcast(scrubDeep({
    kind: "bot-dm",
    from,
    fromName: sender?.name || from,
    to: target.id,
    toName: target.name,
    text: message,
    at: new Date().toISOString(),
  }));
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
// A webpage in the user's browser can always reach 127.0.0.1, so the localhost
// admin surface must never trust browser context. Browsers attach an Origin
// header to cross-site requests (and to every WebSocket handshake); native
// clients (curl, scripts, the Tauri shell) send none. Anything that mutates
// state must either be same-origin or come without an Origin at all.
function originAllowed(req) {
  const o = req.headers.origin;
  if (!o) return true;
  const host = String(req.headers.host || "").toLowerCase();
  const allowed = new Set();
  if (host) for (const scheme of ["http", "https"]) allowed.add(`${scheme}://${host}`);
  for (const x of String(process.env.BOTWS_ALLOWED_ORIGINS || "").split(",")) {
    const v = x.trim().toLowerCase();
    if (v) allowed.add(v);
  }
  return allowed.has(String(o).toLowerCase());
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    const method = (req.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && !originAllowed(req)) {
      return json(res, 403, { error: "cross-origin request blocked" });
    }
    if (!isLoopback(req.socket.remoteAddress)) {
      if (url.pathname === "/api/m/exchange" && req.method === "POST") { /* pairing exchange is public (rate-limited + code) */ }
      else if (url.pathname.startsWith("/api/m/")) {
        if (!mobileEnabled()) return json(res, 403, { error: "Mobile access is disabled" });
        const tok = tokenFromReq(req);
        const sess = tok ? verifyMobile(tok) : null;
        if (!sess) return json(res, 401, { error: "mobile session token required" });
        req.__mobile = sess;
      } else if (url.pathname.startsWith("/api/")) {
        // The tailnet listener is the mobile PWA surface only: a paired phone
        // token must never unlock the desktop admin API, even when valid.
        return json(res, 403, { error: "not available on the tailnet listener" });
      } else if (!(url.pathname === "/m" || url.pathname.startsWith("/m/") || url.pathname === "/manifest.webmanifest" || url.pathname === "/sw.js" || url.pathname === "/favicon.ico")) {
        return json(res, 403, { error: "not available on the tailnet listener" });
      }
    }
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    return await staticFile(req, res, url);
  } catch (e) {
    log("ERR", e?.stack || e?.message || e);
    json(res, 500, { error: scrub(String(e?.message || e)) });
  }
}
const server = http.createServer(handleRequest);

// A paired mobile token can chat/stop/manage deliveries, never drive the desktop
// terminal, steering or group/orchestrator actions.
const MOBILE_WS_KINDS = new Set(["send", "stop", "queue-cancel", "delivery-sync", "delivery-retry", "delivery-dismiss"]);

function handleUpgrade(req, socket, { tailnet = false } = {}) {
  const u = new URL(req.url, "http://127.0.0.1");
  // WebSockets have no CORS preflight: without this, any webpage in the user's
  // browser could open /ws and drive bots (terminal-open + terminal-input is RCE).
  if (!originAllowed(req)) {
    try { socket.write("HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\ncross-origin request blocked"); } catch {}
    return socket.destroy();
  }
  if (tailnet && !u.pathname.startsWith("/ws")) return socket.destroy();
  const vm = !tailnet && u.pathname.match(/^\/api\/bots\/([^/]+)\/browser\/view$/);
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
  if (u.pathname !== "/ws") return socket.destroy();
  const wsToken = u.searchParams.get("token");
  if (tailnet && !wsToken) {
    const c = upgrade(req, socket);
    if (c) c.close(4001, "unauthorized");
    return;
  }
  let mobileSess = null;
  if (wsToken) {
    const sess = verifyMobile(wsToken);
    if (!sess) {
      const c = upgrade(req, socket);
      if (c) c.close(4001, "unauthorized");
      return;
    }
    mobileSess = sess;
  }
  const client = upgrade(req, socket);
  if (!client) return;
  client.__mobile = mobileSess;
  sockets.add(client);
  client.send({ kind: "hello", drivers: driverCatalog(), bots: store.listBots().map(decorate), queues: queueSnapshot(), needs: needsSnapshot() });
  client.onmessage = async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.kind === "ping") return client.send({ kind: "pong" });
    if (mobileSess && !MOBILE_WS_KINDS.has(msg.kind)) {
      return client.send({ kind: "error", error: "not available on mobile" });
    }
    if (msg.kind === "send") {
      if (msg.botId && !store.getBot(msg.botId)) {
        client.send({ kind: "error", botId: msg.botId, error: `no such bot: ${msg.botId}` });
        return client.send({ kind: "sent", botId: msg.botId, ok: false });
      }
      const out = sendMessageDelivery({ id: msg.id || msg.deliveryId, botId: msg.botId, text: msg.text, conversationId: msg.conversationId, source: "chat" });
      if (out.error) client.send({ kind: "error", botId: msg.botId, error: out.error });
      else client.send({ kind: "sent", botId: msg.botId, id: out.record?.id, deliveryId: out.record?.id, conversationId: out.record?.conversationId || msg.conversationId });
      return;
    }
    if (msg.kind === "delivery-sync") {
      const ids = Array.isArray(msg.ids) ? msg.ids : [];
      const states = ids.map((id) => { try { return deliveryStore.get(id) || null; } catch { return null; } });
      return client.send({ kind: "delivery-state", ids, states });
    }
    if (msg.kind === "delivery-retry") {
      try {
        const rec = deliveryStore.get(msg.id, msg.botId);
        if (!rec) return client.send({ kind: "error", error: "delivery not found" });
        const out = retryDeliveryRecord(msg.id, rec.botId);
        return client.send({ kind: "delivery", event: "retry", delivery: out.delivery });
      } catch (e) {
        return client.send({ kind: "error", error: scrub(String(e?.message || e)) });
      }
    }
    if (msg.kind === "delivery-dismiss") {
      try {
        const rec = deliveryStore.get(msg.id, msg.botId);
        if (!rec) return client.send({ kind: "error", error: "delivery not found" });
        const out = dismissDeliveryRecord(msg.id, rec.botId);
        return client.send({ kind: "delivery", event: "dismiss", delivery: out.delivery });
      } catch (e) {
        return client.send({ kind: "error", error: scrub(String(e?.message || e)) });
      }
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
      await stopBot(msg.botId);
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
}
server.on("upgrade", (req, socket) => handleUpgrade(req, socket));

async function mobileApi(req, res, url, p, body) {
  if (p === "/api/m/needs" && req.method === "GET") return json(res, 200, needsSnapshot());
  if (p === "/api/m/needs/read" && req.method === "POST") {
    try { return json(res, 200, markRead(body)); }
    catch (e) { return json(res, e.status || 400, { error: scrub(String(e?.message || e)) }); }
  }
  if (p === "/api/m/bots" && req.method === "GET") {
    return json(res, 200, { bots: store.listBots().map((b) => {
      const d = decorate(b);
      return { ...d, conversationId: latestConversationId(b.id), lastReply: d.lastMessage || "" };
    }) });
  }
  if (p === "/api/m/approvals" && req.method === "GET") return json(res, 200, { approvals: listApprovals() });
  let m = p.match(/^\/api\/m\/approvals\/([^/]+)$/);
  if (m && req.method === "POST") {
    const id = decodeURIComponent(m[1]);
    const decision = body.decision ?? (body.allow === true ? "allow" : body.allow === false ? "deny" : "deny");
    const out = decideApproval(id, decision);
    scheduleNeeds();
    return json(res, out.ok ? 200 : 404, out);
  }
  m = p.match(/^\/api\/m\/deliveries\/([^/]+)\/(retry|dismiss)$/);
  if (m && req.method === "POST") {
    try {
      const id = decodeURIComponent(m[1]);
      return json(res, 200, m[2] === "retry" ? retryDeliveryRecord(id, body.botId) : dismissDeliveryRecord(id, body.botId));
    } catch (e) { return json(res, e.status || 400, { error: scrub(String(e?.message || e)) }); }
  }
  m = p.match(/^\/api\/m\/bots\/([^/]+)\/messages$/);
  if (m && req.method === "GET") {
    const botId = decodeURIComponent(m[1]);
    if (!store.getBot(botId)) return json(res, 404, { error: "no such bot" });
    const conv = url.searchParams.get("conversation") || url.searchParams.get("conversationId") || latestConversationId(botId);
    const live = (messagesIndex.get(botId) || []).filter((x) => !x.conversationId || x.conversationId === conv);
    const messages = scrubDeep(conversationMessages(botId, conv, live));
    return json(res, 200, { conversationId: conv, messages });
  }
  m = p.match(/^\/api\/m\/bots\/([^/]+)$/);
  if (m && req.method === "GET") {
    const botId = decodeURIComponent(m[1]);
    const bot = (() => { try { return store.getBot(botId); } catch { return null; } })();
    if (!bot) return json(res, 404, { error: "no such bot" });
    return json(res, 200, { bot: decorate(bot), conversationId: latestConversationId(botId), conversations: store.conversations(botId) });
  }
  if (p === "/api/m/send" && req.method === "POST") {
    try { return json(res, 200, sendMessageDelivery({ ...body, source: "mobile" })); }
    catch (e) { return json(res, e.status || 400, { error: scrub(String(e?.message || e)) }); }
  }
  if (p === "/api/m/stop" && req.method === "POST") {
    const botId = body.botId || body.id;
    if (!botId) return json(res, 400, { error: "botId required" });
    return json(res, 200, await stopBot(botId));
  }
  if (p === "/api/m/artifacts/open" && req.method === "GET") return serveArtifact(res, url);
  return json(res, 404, { error: "not found" });
}

function serveArtifact(res, url) {
  try {
    const botId = url.searchParams.get("botId");
    const relPath = url.searchParams.get("relPath") || url.searchParams.get("path");
    const bot = botId ? store.getBot(botId) : null;
    const kind = url.searchParams.get("kind") === "attachment" ? "attachment" : "workspace";
    const abs = resolveArtifactPath({ dataDir: DATA, bot, relPath, kind });
    const st = fs.statSync(abs);
    const ext = path.extname(abs).toLowerCase();
    const type = MIME[ext] || (ext === ".md" || ext === ".txt" || ext === ".log" ? "text/plain; charset=utf-8" : "application/octet-stream");
    const safeName = encodeURIComponent(path.basename(abs));
    res.writeHead(200, {
      "content-type": type,
      "content-length": st.size,
      "cache-control": "no-store",
      "content-disposition": `inline; filename*=UTF-8''${safeName}`,
      "x-content-type-options": "nosniff",
    });
    fs.createReadStream(abs).pipe(res);
  } catch (e) {
    json(res, 400, { error: scrub(String(e?.message || e)) });
  }
}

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

  // ---- mobile pairing + API (token-authenticated except exchange)
  if (p === "/api/m/exchange" && req.method === "POST") {
    try {
      const key = String(req.socket.remoteAddress || "global");
      const out = exchangeMobile(body.code, key);
      return json(res, 200, { ...out, ok: true });
    } catch (e) {
      return json(res, e.status || 400, { error: scrub(String(e?.message || e)), code: e.code || "ERROR" });
    }
  }
  if (p.startsWith("/api/m/")) {
    if (req.__mobile == null) {
      const tok = tokenFromReq(req);
      if (!mobileEnabled()) return json(res, 403, { error: "Mobile access is disabled" });
      const sess = tok ? verifyMobile(tok) : null;
      if (!sess) return json(res, 401, { error: "mobile session token required" });
      req.__mobile = sess;
    }
    return await mobileApi(req, res, url, p, body);
  }

  // ---- deliveries
  if (p === "/api/deliveries" && req.method === "GET") {
    return json(res, 200, { deliveries: deliveryStore.list({ status: url.searchParams.get("status") || undefined, botId: url.searchParams.get("botId") || undefined }) });
  }
  if (p === "/api/deliveries" && req.method === "POST") {
    try { return json(res, 200, sendMessageDelivery({ ...body, source: body.source || "chat" })); }
    catch (e) { return json(res, e.status || 400, { error: scrub(String(e?.message || e)) }); }
  }
  let m = p.match(/^\/api\/deliveries\/([^/]+)$/);
  if (m && req.method === "GET") {
    const d = deliveryStore.get(decodeURIComponent(m[1]), url.searchParams.get("botId") || undefined);
    return d ? json(res, 200, { delivery: d }) : json(res, 404, { error: "delivery not found" });
  }
  m = p.match(/^\/api\/deliveries\/([^/]+)\/(retry|dismiss|cancel)$/);
  if (m && req.method === "POST") {
    try {
      const id = decodeURIComponent(m[1]);
      const action = m[2];
      if (action === "retry") return json(res, 200, retryDeliveryRecord(id, body.botId));
      if (action === "dismiss") return json(res, 200, dismissDeliveryRecord(id, body.botId));
      const rec = deliveryStore.get(id, body.botId);
      if (!rec) return json(res, 404, { error: "delivery not found" });
      if (rec.state === "replied") return json(res, 400, { error: "delivery already finished" });
      const out = deliveryStore.markFailed(id, "cancelled", rec.botId);
      scheduleNeeds();
      return json(res, 200, { ok: true, delivery: out });
    } catch (e) { return json(res, 400, { error: scrub(String(e?.message || e)) }); }
  }

  // ---- approvals
  if (p === "/api/approvals" && req.method === "GET") return json(res, 200, { approvals: listApprovals() });
  if (p === "/api/approvals/request" && req.method === "POST") {
    const bot = (() => { try { return body.botId ? store.getBot(body.botId) : null; } catch { return null; } })();
    const policy = String(bot?.approvals || "ask").toLowerCase();
    let decision;
    if (policy === "auto" || policy === "allow") decision = "allow";
    else if (policy === "never" || policy === "deny" || policy === "off") decision = "deny";
    else decision = await requestApproval({ botId: body.botId, kind: body.kind, tool: body.tool, title: body.title, detail: body.detail, timeoutMs: body.timeoutMs });
    return json(res, 200, { decision, policy });
  }
  m = p.match(/^\/api\/approvals\/([^/]+)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (req.method === "GET") {
      const a = getApproval(id);
      return a ? json(res, 200, { approval: a }) : json(res, 404, { error: "approval not found" });
    }
    if (req.method === "POST") {
      const decision = body.decision ?? (body.allow === true ? "allow" : body.allow === false ? "deny" : "deny");
      const out = decideApproval(id, decision);
      scheduleNeeds();
      return json(res, out.ok ? 200 : 404, out);
    }
  }

  // ---- needs-you canvas / workspace / artifacts
  if (p === "/api/needs" && req.method === "GET") return json(res, 200, needsSnapshot());
  if (p === "/api/needs/read" && req.method === "POST") {
    try { return json(res, 200, markRead(body)); }
    catch (e) { return json(res, e.status || 400, { error: scrub(String(e?.message || e)) }); }
  }
  if (p === "/api/workspace" && req.method === "GET") return json(res, 200, workspaceOverview({ dataDir: DATA, bots: store.listBots() }));
  if (p === "/api/artifacts" && req.method === "GET") {
    return json(res, 200, listArtifacts({ dataDir: DATA, bots: store.listBots(), botId: url.searchParams.get("botId") || null, max: Number(url.searchParams.get("max")) || 200 }));
  }
  if (p === "/api/artifacts/open" && req.method === "GET") return serveArtifact(res, url);

  // ---- routines (in-app scheduler)
  if (p === "/api/routines" && req.method === "GET") return json(res, 200, { routines: listRoutines() });
  if (p === "/api/routines" && req.method === "POST") {
    try {
      const routine = createRoutine(body);
      broadcast({ kind: "routines", routines: listRoutines() });
      scheduleNeeds();
      return json(res, 200, { routine });
    } catch (e) { return json(res, 400, { error: scrub(String(e?.message || e)) }); }
  }
  m = p.match(/^\/api\/routines\/([^/]+)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (req.method === "GET") {
      const routine = getRoutine(id);
      return routine ? json(res, 200, { routine, history: routineHistory(id) }) : json(res, 404, { error: "routine not found" });
    }
    if (req.method === "PATCH" || req.method === "PUT") {
      try {
        const routine = updateRoutine(id, body);
        broadcast({ kind: "routines", routines: listRoutines() });
        scheduleNeeds();
        return json(res, 200, { routine });
      } catch (e) { return json(res, 400, { error: scrub(String(e?.message || e)) }); }
    }
    if (req.method === "DELETE") {
      try {
        const out = removeRoutine(id);
        broadcast({ kind: "routines", routines: listRoutines() });
        scheduleNeeds();
        return json(res, 200, out);
      } catch (e) { return json(res, 404, { error: scrub(String(e?.message || e)) }); }
    }
  }
  m = p.match(/^\/api\/routines\/([^/]+)\/(run|history)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (m[2] === "history" && req.method === "GET") return json(res, 200, { history: routineHistory(id) });
    if (m[2] === "run" && req.method === "POST") {
      if (!getRoutine(id)) return json(res, 404, { error: "routine not found" });
      runRoutineNow(id).catch((e) => log("routine run failed:", e?.message || e));
      return json(res, 200, { started: true, id });
    }
  }

  // ---- encrypted vault (desktop management; secret values are write-only)
  const secretViews = (filter = null) => listSecrets()
    .filter((s) => !filter || filter(s))
    .map((s) => {
      const bots = [];
      for (const b of store.listBots()) {
        try { if (vaultAllowlistFor(b).includes(s.name)) bots.push({ id: b.id, name: b.name }); } catch {}
      }
      return { ...s, bots };
    });
  if (p === "/api/vault" && req.method === "GET") {
    const hdrBot = String(req.headers["x-botws-bot-id"] || "");
    const hdrTok = String(req.headers["x-botws-bot-token"] || "");
    if (hdrBot || hdrTok) {
      const bot = hdrBot ? (() => { try { return store.getBot(hdrBot); } catch { return null; } })() : null;
      const expected = hdrBot && bot ? vaultBrokerToken(hdrBot) : "";
      const a = Buffer.from(hdrTok), b = Buffer.from(String(expected || ""));
      if (!bot || !a.length || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return json(res, 401, { error: "broker authentication required" });
      }
      const allowed = vaultAllowlistFor(bot);
      const secrets = secretViews((x) => allowed.includes(x.name)).map((s) => ({ ...s, bots: s.bots.filter((b) => b.id === bot.id) }));
      const audit = vaultAudit().filter((x) => x.botId === bot.id).slice(-30);
      return json(res, 200, { ...vaultStatus(), secrets, audit });
    }
    return json(res, 200, { ...vaultStatus(), secrets: secretViews(), audit: vaultAudit().slice(-30) });
  }
  if (p === "/api/vault" && req.method === "POST") {
    try {
      if (body.name && body.value != null) setSecret(body.name, String(body.value));
      else if (body.name && body.value == null && body.action === "delete") removeSecret(body.name);
      else return json(res, 400, { error: "name and value required" });
      return json(res, 200, { ok: true, ...vaultStatus(), secrets: listSecrets() });
    } catch (e) { return json(res, 400, { error: scrub(String(e?.message || e)) }); }
  }
  if (p === "/api/vault/secrets" && req.method === "POST") {
    try {
      if (!body.name || body.value == null) return json(res, 400, { error: "name and value required" });
      const name = String(body.name);
      setSecret(name, String(body.value));
      const s = listSecrets().find((x) => x.name === name);
      return json(res, 200, { ok: true, secret: { name, updatedAt: s?.updatedAt || null } });
    } catch (e) { return json(res, 400, { error: scrub(String(e?.message || e)) }); }
  }
  if (p === "/api/vault/audit" && req.method === "GET") {
    return json(res, 200, { audit: vaultAudit().slice(-100) });
  }
  m = p.match(/^\/api\/vault\/secrets\/([^/]+)$/);
  if (m) {
    const name = decodeURIComponent(m[1]);
    if (req.method === "PUT") {
      try {
        if (body.value == null) return json(res, 400, { error: "value required" });
        setSecret(name, String(body.value));
        const s = listSecrets().find((x) => x.name === name);
        return json(res, 200, { ok: true, secret: { name, updatedAt: s?.updatedAt || null } });
      } catch (e) { return json(res, 400, { error: scrub(String(e?.message || e)) }); }
    }
    if (req.method === "DELETE") {
      try { removeSecret(name); return json(res, 200, { ok: true }); }
      catch (e) { return json(res, 400, { error: scrub(String(e?.message || e)) }); }
    }
  }
  m = p.match(/^\/api\/vault\/([^/]+)$/);
  if (m) {
    const name = decodeURIComponent(m[1]);
    if (req.method === "DELETE") {
      try { removeSecret(name); return json(res, 200, { ok: true, ...vaultStatus(), secrets: listSecrets() }); }
      catch (e) { return json(res, 400, { error: scrub(String(e?.message || e)) }); }
    }
    if (req.method === "GET") {
      const s = listSecrets().find((x) => x.name === name);
      return s ? json(res, 200, { secret: s }) : json(res, 404, { error: "secret not found" });
    }
  }
  if (p === "/api/vault/use" && req.method === "POST") {
    try {
      const bot = body.botId ? store.getBot(body.botId) : null;
      const provided = String(req.headers["x-botws-bot-token"] || body.brokerToken || "");
      const expected = body.botId && bot ? vaultBrokerToken(body.botId) : "";
      const a = Buffer.from(provided), b = Buffer.from(String(expected || ""));
      if (!a.length || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return json(res, 401, { ok: false, error: "broker authentication required" });
      }
      const out = await vaultUseSecret({ botId: body.botId, bot, name: body.name, action: body.action, why: body.why });
      return json(res, out?.ok === false ? 400 : 200, scrubDeep(out));
    } catch (e) { return json(res, 400, { ok: false, error: scrub(String(e?.message || e)) }); }
  }

  // ---- mobile access management (desktop localhost)
  if (p === "/api/mobile" && req.method === "GET") {
    const ip = tailnetIp();
    return json(res, 200, {
      enabled: mobileEnabled(),
      tailscaleIp: ip,
      urls: ip ? [`http://${ip}:${PORT}/m/`] : [],
      sessions: mobileSessions(),
      pairing: activeMobilePairing(),
      listening: !!tailnetServer,
    });
  }
  if (p === "/api/mobile/enable" && req.method === "POST") {
    const on = setMobileEnabled(body.enabled !== false);
    syncTailnetListener(on);
    return json(res, 200, { ok: true, enabled: on, tailscaleIp: tailnetIp(), listening: !!tailnetServer });
  }
  if (p === "/api/mobile/pair" && req.method === "POST") {
    try {
      const ip = tailnetIp();
      const baseUrl = body.baseUrl || (ip ? `http://${ip}:${PORT}` : `http://127.0.0.1:${PORT}`);
      const out = pairMobile({ label: body.label || "Mobile device", ttlMs: body.ttlMs, baseUrl });
      return json(res, 200, out);
    } catch (e) { return json(res, e.status || 400, { error: scrub(String(e?.message || e)) }); }
  }
  if (p === "/api/mobile/exchange" && req.method === "POST") {
    try { return json(res, 200, { ...exchangeMobile(body.code, String(req.socket.remoteAddress || "global")), ok: true }); }
    catch (e) { return json(res, e.status || 400, { error: scrub(String(e?.message || e)), code: e.code || "ERROR" }); }
  }
  if (p === "/api/mobile/revoke" && req.method === "POST") {
    if (body.all === true) return json(res, 200, { ok: true, revoked: revokeAllMobile() });
    const ok = revokeMobile(body.id);
    return json(res, ok ? 200 : 404, { ok, id: body.id || null });
  }

  // ---- desktop send/stop aliases (used by mobile fallback & scripts)
  if (p === "/api/send" && req.method === "POST") {
    try { return json(res, 200, sendMessageDelivery({ ...body, source: body.source || "chat" })); }
    catch (e) { return json(res, e.status || 400, { error: scrub(String(e?.message || e)) }); }
  }
  if (p === "/api/stop" && req.method === "POST") {
    const botId = body.botId || body.id;
    if (!botId) return json(res, 400, { error: "botId required" });
    return json(res, 200, await stopBot(botId));
  }

  // ---- bots
  if (p === "/api/bots" && req.method === "GET") return json(res, 200, { bots: store.listBots().map(decorate) });
  if (p === "/api/bots" && req.method === "POST") {
    const bot = store.createBot(body);
    if (bot.orchestrator) clearOtherOrchestrators(bot.id);
    broadcast({ kind: "bots-changed" });
    return json(res, 200, { bot: decorate(store.getBot(bot.id)) });
  }
  m = p.match(/^\/api\/bots\/([^/]+)$/);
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
  if (m) return json(res, 200, { messages: scrubDeep(readJsonl(path.join(store.botPaths(m[1]).convos, `${m[2]}.jsonl`))) });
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
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
};
async function staticFile(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  // %-encoded dots survive the tailnet /m allowlist (checked on the raw
  // pathname) and only become ".." here — reject traversal outright.
  if (rel.split("/").includes("..")) return json(res, 400, { error: "bad path" });
  if (rel === "/") rel = "/index.html";
  if (rel === "/m") { res.writeHead(302, { location: "/m/" }); return res.end(); }
  // Relative shell assets (/app.js, /style.css, /icon.svg) resolve from the
  // document root inside the bundled app but must never shadow the desktop UI.
  if (rel === "/app.js" || rel === "/style.css" || rel === "/icon.svg") rel = "/m" + rel;
  let abs = path.join(UI_DIR, rel);
  if (!abs.startsWith(UI_DIR)) return json(res, 400, { error: "bad path" });
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) abs = path.join(abs, "index.html");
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

function reconcileDeliveriesOnBoot() {
  try {
    deliveryStore.load();
    for (const rec of deliveryStore.list()) {
      if (rec.state === "sending") {
        const conv = rec.conversationId || `c_${new Date().toISOString().slice(0, 10)}`;
        const has = hasUserDeliveryEcho(rec.botId, conv, rec.id);
        const out = reconcileRecord(rec, has);
        try {
          if (out.record.state === "accepted") {
            const cur = deliveryStore.transition(rec.id, "accepted", { acceptedAt: out.record.acceptedAt || new Date().toISOString() }, rec.botId);
            const reply = findReplyForDelivery(rec.botId, conv, rec.id);
            if (reply) deliveryStore.markReplied(rec.id, { replyMessageId: reply.id || null }, rec.botId);
            void cur;
          } else {
            deliveryStore.transition(rec.id, "pending", {}, rec.botId);
            dispatchDelivery(rec.id).catch(() => {});
          }
        } catch (e) { log("delivery reconcile failed:", rec.id, e?.message || e); }
      } else if (rec.state === "accepted" && !rec.replyMessageId) {
        const conv = rec.conversationId || `c_${new Date().toISOString().slice(0, 10)}`;
        const reply = findReplyForDelivery(rec.botId, conv, rec.id);
        if (reply) { try { deliveryStore.markReplied(rec.id, { replyMessageId: reply.id || null }, rec.botId); } catch {} }
      } else if (rec.state === "pending" && !rec.dismissed) {
        dispatchDelivery(rec.id).catch(() => {});
      }
    }
  } catch (e) { log("delivery boot reconcile error:", e?.message || e); }
}

function setupRoutines() {
  setRoutineNotifier((ev) => { broadcast(scrubDeep(ev)); scheduleNeeds(); });
  setRoutineRunner(async (routine, ctx) => {
    if (!routine.botId) return { ok: false, summary: "routine has no bot" };
    if (!store.getBot(routine.botId)) return { ok: false, summary: `no such bot: ${routine.botId}` };
    const conv = `routine_${routine.id}`;
    const { record, duplicate } = deliveryStore.create({
      id: ctx.deliveryId,
      botId: routine.botId,
      conversationId: conv,
      text: routine.prompt,
      source: "routine",
    });
    if (duplicate) {
      if (record.state === "replied" || record.state === "accepted" || record.state === "sending") return { ok: true, summary: "already delivered" };
      if (record.state === "failed") return { ok: false, summary: record.error || "delivery failed" };
    }
    const onAbort = () => { cancelDeliveryRun(routine.botId, ctx.deliveryId).catch(() => {}); };
    if (ctx.signal) ctx.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const r = await dispatchDelivery(record.id);
      if (ctx.signal?.aborted) return { ok: false, summary: "routine timed out" };
      if (!r.ok) return { ok: false, summary: r.error || "send failed" };
      return { ok: true, summary: r.reply || "sent" };
    } finally {
      if (ctx.signal) ctx.signal.removeEventListener("abort", onAbort);
    }
  });
  startScheduler();
}

server.listen(PORT, "127.0.0.1", () => {
  log(`Bot Workstation core on http://127.0.0.1:${PORT}`);
  ensure(path.join(DATA, "bots"));
  try { seedNeedsState({ dataDir: DATA, bots: store.listBots() }); } catch (e) { log("needs seed skipped:", e?.message || e); }
  reconcileDeliveriesOnBoot();
  try { setupRoutines(); } catch (e) { log("scheduler start failed:", e?.message || e); }
  syncTailnetListener(mobileEnabled());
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
  try { stopScheduler(); } catch {}
  try { tailnetServer?.close(); } catch {}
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
