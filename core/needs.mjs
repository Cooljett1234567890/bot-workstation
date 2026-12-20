// Needs-you canvas aggregation + read state + artifact scanning.
// Deterministic order: blocked -> working -> unread -> rooms -> artifacts.
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure, readJson, writeJson, scrub } from "./util.mjs";
import * as store from "./botstore.mjs";

const STATE_FILE = "needs-state.json";
const MAX_UNREAD = 40;
const MAX_ARTIFACTS = 200;

function statePath(dataDir) { return path.join(dataDir || DATA, STATE_FILE); }

export function loadNeedsState(dataDir) {
  const raw = readJson(statePath(dataDir), null);
  if (!raw || typeof raw !== "object" || !raw.read || typeof raw.read !== "object") return { read: {} };
  return raw;
}

function saveNeedsState(dataDir, state) {
  ensure(dataDir || DATA);
  writeJson(statePath(dataDir), state);
  try { fs.chmodSync(statePath(dataDir), 0o600); } catch {}
}

export function readMarkerKey(botId, conversationId) { return `${botId}::${conversationId || "default"}`; }

export function markConversationRead({ dataDir, botId, conversationId, upTo, at } = {}) {
  if (!botId) throw new Error("botId required");
  const st = loadNeedsState(dataDir);
  const conv = conversationId || "default";
  const msgs = conversationMessages(botId, conv);
  let hit = null;
  if (upTo) hit = msgs.find((m) => String(m.id) === String(upTo)) || msgs.find((m) => String(m.at) === String(upTo));
  const last = msgs[msgs.length - 1];
  const stamp = at || hit?.at || last?.at || new Date().toISOString();
  st.read[readMarkerKey(botId, conv)] = {
    at: new Date(stamp).toISOString ? new Date(stamp).toISOString() : String(stamp),
    messageId: upTo || last?.id || null,
    updatedAt: new Date().toISOString(),
  };
  saveNeedsState(dataDir, st);
  return st.read[readMarkerKey(botId, conv)];
}

// Seed markers for conversations that already exist so old history does not
// suddenly flood Needs-you on first boot. New assistant replies become unread.
export function seedNeedsState({ dataDir, bots } = {}) {
  const p = statePath(dataDir);
  if (fs.existsSync(p)) return false;
  const st = { read: {} };
  for (const bot of bots || store.listBots()) {
    for (const conv of listConversationIds(bot.id)) {
      const msgs = conversationMessages(bot.id, conv);
      const last = msgs[msgs.length - 1];
      if (last) st.read[readMarkerKey(bot.id, conv)] = { at: last.at || new Date().toISOString(), messageId: last.id || null, updatedAt: new Date().toISOString() };
    }
  }
  saveNeedsState(dataDir, st);
  return true;
}

function listConversationIds(botId) {
  try {
    const dir = store.botPaths(botId).convos;
    return fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6));
  } catch { return []; }
}

export function conversationMessages(botId, conversationId, live = null) {
  const out = [];
  const seen = new Set();
  if (Array.isArray(live)) {
    for (const m of live) {
      if (!m || m.role !== "assistant" && m.role !== "user") continue;
      if (conversationId && m.conversationId && m.conversationId !== conversationId) continue;
      const key = m.id || `${m.role}:${m.at}:${m.text?.slice(0, 20)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...m, conversationId: m.conversationId || conversationId || "default" });
    }
  }
  const convs = conversationId ? [conversationId] : listConversationIds(botId);
  for (const conv of convs) {
    let lines = [];
    try { lines = fs.readFileSync(path.join(store.botPaths(botId).convos, `${conv}.jsonl`), "utf8").split("\n"); } catch {}
    for (const line of lines) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.kind && o.kind !== "message") continue;
      if (!o.role) continue;
      const m = { id: o.id || null, role: o.role, text: String(o.text || ""), at: o.at || null, conversationId: o.conversationId || conv, deliveryId: o.deliveryId || null };
      if (m.role !== "assistant" && m.role !== "user") continue;
      const key = m.id || `${m.role}:${m.at}:${m.text.slice(0, 20)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(m);
    }
  }
  out.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
  return out;
}

function walkWorkspace(root, base = "") {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(path.join(root, base), { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === ".git" || e.name === "node_modules") continue;
    const rel = base ? `${base}/${e.name}` : e.name;
    const abs = path.join(root, rel);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...walkWorkspace(root, rel));
    else if (e.isFile()) {
      try {
        const st = fs.statSync(abs);
        out.push({ relPath: rel, name: e.name, size: st.size, mtime: st.mtime.toISOString(), mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  return out;
}

function attachmentRefsForBot(botId, dataDir = DATA) {
  const refs = [];
  const dir = path.join(dataDir, "bots", botId, "conversations");
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")); } catch { return refs; }
  for (const f of files) {
    let lines = [];
    try { lines = fs.readFileSync(path.join(dir, f), "utf8").split("\n"); } catch { continue; }
    for (const line of lines) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const raw = Array.isArray(o.attachments) ? o.attachments : o.attachment ? [o.attachment] : [];
      for (const a of raw) {
        let rel = null;
        if (typeof a === "string") rel = a;
        else if (a && typeof a === "object") rel = a.relPath || a.path || a.file || a.name || null;
        if (!rel) continue;
        rel = String(rel).replace(/\\/g, "/");
        if (rel.startsWith("attachments/")) rel = rel.slice("attachments/".length);
        if (rel.startsWith("/") || rel.split("/").includes("..")) continue;
        refs.push(rel);
      }
    }
  }
  return refs;
}

const artifactScanCache = new Map(); // dataDir -> Map(botId -> { sig, items })

function scanTreeSig(rootDir, base, out) {
  let entries = [];
  try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(rootDir, e.name);
    let st;
    try { st = fs.lstatSync(p); } catch { continue; }
    const rel = path.relative(base, p);
    out.push(`${rel}:${st.mtimeMs}:${st.size}`);
    if (e.isDirectory() && !e.isSymbolicLink()) scanTreeSig(p, base, out);
  }
}

function artifactScanSig(dataDir, botId) {
  const dirs = [
    path.join(dataDir, "bots", botId, "workspace"),
    path.join(dataDir, "bots", botId, "attachments"),
    path.join(dataDir, "bots", botId, "conversations"),
  ];
  const parts = [];
  for (const d of dirs) {
    try {
      const st = fs.statSync(d);
      const walk = [`root:${st.mtimeMs}:${st.size}`];
      scanTreeSig(d, d, walk);
      parts.push(walk.sort().join(","));
    } catch { parts.push("-"); }
  }
  return parts.join("|");
}

function computeBotArtifacts(dataDir, bot) {
  const items = [];
  const workspaceRoot = path.resolve(dataDir, "bots", bot.id, "workspace");
  const attachmentsRoot = path.resolve(dataDir, "bots", bot.id, "attachments");
  const add = (kind, root, f) => {
    items.push({
      id: `${bot.id}:${kind}:${f.relPath}`,
      botId: bot.id,
      botName: bot.name,
      name: f.name,
      relPath: f.relPath,
      kind,
      size: f.size,
      mtime: f.mtime,
      _ms: f.mtimeMs,
      _abs: path.join(root, f.relPath),
      url: `/api/artifacts/open?botId=${encodeURIComponent(bot.id)}&relPath=${encodeURIComponent(f.relPath)}${kind === "attachment" ? "&kind=attachment" : ""}`,
    });
  };
  for (const f of walkWorkspace(workspaceRoot)) add("workspace", workspaceRoot, f);
  for (const f of walkWorkspace(attachmentsRoot)) add("attachment", attachmentsRoot, f);
  // Conversation message attachments: only those whose file actually exists
  // under the bot's confined attachments directory (symlinks rejected).
  for (const rel of attachmentRefsForBot(bot.id, dataDir)) {
    try {
      const abs = resolveArtifactPath({ dataDir, bot, relPath: rel, kind: "attachment" });
      const st = fs.statSync(abs);
      items.push({
        id: `${bot.id}:attachment:${rel}`,
        botId: bot.id,
        botName: bot.name,
        name: path.basename(rel),
        relPath: rel,
        kind: "attachment",
        size: st.size,
        mtime: st.mtime.toISOString(),
        _ms: st.mtimeMs,
        _abs: abs,
        url: `/api/artifacts/open?botId=${encodeURIComponent(bot.id)}&relPath=${encodeURIComponent(rel)}&kind=attachment`,
      });
    } catch {}
  }
  return items;
}

export function listArtifacts({ dataDir = DATA, bots = store.listBots(), botId = null, max = MAX_ARTIFACTS } = {}) {
  const out = [];
  let cache = artifactScanCache.get(dataDir);
  if (!cache) { cache = new Map(); artifactScanCache.set(dataDir, cache); }
  for (const bot of bots) {
    if (botId && bot.id !== botId) continue;
    const sig = artifactScanSig(dataDir, bot.id);
    let entry = cache.get(bot.id);
    if (!entry || entry.sig !== sig) {
      entry = { sig, items: computeBotArtifacts(dataDir, bot) };
      cache.set(bot.id, entry);
    }
    out.push(...entry.items);
  }
  // Deduplicate by real file and prefer attachment kind for referenced attachments.
  const seen = new Map();
  for (const a of out) {
    const key = `${a.botId}:${a._abs || a.id}`;
    const prev = seen.get(key);
    if (!prev || (prev.kind === "workspace" && a.kind === "attachment")) seen.set(key, a);
  }
  const deduped = [...seen.values()];
  deduped.sort((a, b) => (b._ms || 0) - (a._ms || 0) || a.id.localeCompare(b.id));
  const sliced = deduped.slice(0, max).map(({ _ms, _abs, ...rest }) => rest);
  return { artifacts: sliced, total: deduped.length };
}

export function resolveArtifactPath({ dataDir = DATA, bot, relPath, kind = "workspace" } = {}) {
  if (!bot) throw new Error("no such bot");
  const what = kind === "attachment" ? "attachment" : "workspace";
  if (kind !== "workspace" && kind !== "attachment") throw new Error("unknown artifact kind");
  const root = path.resolve(dataDir, "bots", bot.id, kind === "attachment" ? "attachments" : "workspace");
  const abs = path.resolve(root, String(relPath || ""));
  if (abs === root || !abs.startsWith(root + path.sep)) throw new Error(`outside ${what}`);
  let realRoot;
  let realAbs;
  try {
    realRoot = fs.realpathSync(root);
    realAbs = fs.realpathSync(abs);
  } catch {
    throw new Error("file not found");
  }
  if (realAbs === realRoot || !realAbs.startsWith(realRoot + path.sep)) throw new Error(`outside ${what}`);
  // Defence in depth: even a symlink whose target stays inside is refused.
  try { if (fs.lstatSync(abs).isSymbolicLink()) throw new Error(`outside ${what}`); } catch (e) {
    if (/outside/.test(String(e.message))) throw e;
    throw new Error("file not found");
  }
  let st;
  try { st = fs.statSync(realAbs); } catch { throw new Error("file not found"); }
  if (!st.isFile()) throw new Error("file not found");
  return realAbs;
}

function botNameOf(botsById, id) {
  return botsById.get(id)?.name || "Unknown bot";
}

function isoOrNull(v) { return v || null; }

export function buildNeeds({
  dataDir = DATA,
  bots = store.listBots(),
  deliveryStore,
  approvals = [],
  routines = [],
  queues = {},
  groups = [],
  messagesForBot,
  statuses = {},
  now = new Date(),
} = {}) {
  const botsById = new Map(bots.map((b) => [b.id, b]));
  const botName = (id) => botNameOf(botsById, id);

  // ── blocked: failed deliveries, failed routines, pending approvals ──
  const failedDeliveries = (() => {
    try {
      return (deliveryStore?.list({ status: "failed" }) || []).filter((d) => !d.dismissed && d.state === "failed");
    } catch { return []; }
  })();
  const blocked = [];
  for (const d of failedDeliveries) {
    blocked.push({
      kind: "delivery-failed",
      id: d.id,
      botId: d.botId,
      conversationId: d.conversationId || null,
      botName: botName(d.botId),
      text: scrub(String(d.text || "")).slice(0, 280),
      error: botsById.has(d.botId) ? scrub(String(d.error || "send failed")).slice(0, 280) : "The bot for this message no longer exists",
      at: d.failedAt || d.updatedAt || d.createdAt,
      actions: ["retry", "dismiss"],
      _sort: d.failedAt || d.updatedAt || d.createdAt || "",
    });
  }
  for (const r of routines || []) {
    if (r.enabled === false) continue;
    if (r.lastStatus !== "error" && r.lastStatus !== "timeout") continue;
    blocked.push({
      kind: "routine-failed",
      id: r.id,
      routineId: r.id,
      botId: r.botId,
      botName: botName(r.botId),
      name: r.name || "Routine",
      summary: scrub(String(r.lastResult || (r.lastStatus === "timeout" ? "timed out" : "routine failed"))).slice(0, 280),
      at: r.lastRunAt || r.updatedAt || r.createdAt,
      _sort: r.lastRunAt || r.updatedAt || r.createdAt || "",
    });
  }
  for (const a of approvals || []) {
    blocked.push({
      kind: "approval",
      id: a.id,
      botId: a.botId,
      botName: botName(a.botId),
      title: scrub(String(a.title || "Approval needed")).slice(0, 200),
      tool: a.tool || "",
      detail: scrub(String(a.detail || "")).slice(0, 800),
      at: a.createdAt,
      expiresAt: a.expiresAt || null,
      _sort: a.createdAt || "",
    });
  }
  blocked.sort((a, b) => String(b._sort).localeCompare(String(a._sort)) || String(a.kind + a.id).localeCompare(String(b.kind + b.id)));

  // ── working: busy bots from queue + active driver status ──
  const working = [];
  const seenWorking = new Set();
  for (const [botId, q] of Object.entries(queues || {})) {
    if (!botsById.has(botId)) continue;
    const running = q?.running || null;
    const waiting = q?.items || [];
    if (!running && !waiting.length) continue;
    const item = running || waiting[0];
    const extra = running ? waiting.length : Math.max(0, waiting.length - 1);
    const activityText = scrub(String(item?.text || "working")).slice(0, 240);
    working.push({
      kind: "working",
      botId,
      botName: botName(botId),
      activity: extra ? `${activityText} (+${extra} queued)` : activityText,
      queueItemId: item?.id || null,
      deliveryId: item?.deliveryId || null,
      startedAt: item?.at || null,
      _sort: item?.at || "",
    });
    seenWorking.add(botId);
  }
  for (const [botId, status] of Object.entries(statuses || {})) {
    if (seenWorking.has(botId) || !botsById.has(botId)) continue;
    if (!status || status === "idle" || status === "ready") continue;
    working.push({
      kind: "working",
      botId,
      botName: botName(botId),
      activity: scrub(String(status)).slice(0, 120),
      queueItemId: null,
      deliveryId: null,
      startedAt: null,
      _sort: "",
    });
  }
  working.sort((a, b) => String(b._sort || "").localeCompare(String(a._sort || "")) || a.botId.localeCompare(b.botId));

  // ── unread assistant replies ──
  const needsState = loadNeedsState(dataDir);
  const unread = [];
  for (const bot of bots) {
    let msgs = [];
    if (typeof messagesForBot === "function") {
      try { msgs = messagesForBot(bot.id) || []; } catch { msgs = []; }
    }
    if (!msgs.length) msgs = conversationMessages(bot.id, null);
    const byConv = new Map();
    for (const m of msgs) {
      const conv = m.conversationId || "default";
      if (!byConv.has(conv)) byConv.set(conv, []);
      byConv.get(conv).push(m);
    }
    for (const [conv, arr] of byConv) {
      if (conv.startsWith("routine_")) continue; // routine output stays in its chat; failures surface as blocked
      arr.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
      const marker = needsState.read[readMarkerKey(bot.id, conv)];
      const markAt = marker?.at || null;
      const markId = marker?.messageId || null;
      for (const m of arr) {
        if (m.role !== "assistant") continue;
        const text = String(m.text || "").trim();
        if (!text) continue;
        if (markId && String(m.id || "") === String(markId)) continue;
        if (markAt && (markId ? String(m.at || "") < String(markAt) : String(m.at || "") <= String(markAt))) continue;
        const mid = m.id || `${m.at || "0"}`;
        unread.push({
          kind: "unread",
          id: `${bot.id}:${conv}:${mid}`,
          botId: bot.id,
          botName: bot.name,
          conversationId: conv,
          messageId: mid,
          text: scrub(text).slice(0, 280),
          at: m.at || null,
          _sort: m.at || "",
        });
      }
    }
  }
  unread.sort((a, b) => String(b._sort || "").localeCompare(String(a._sort || "")) || a.id.localeCompare(b.id));
  if (unread.length > MAX_UNREAD) unread.length = MAX_UNREAD;

  // ── rooms ──
  const rooms = (groups || []).map((g) => {
    const logs = (() => { try { return g.messages || []; } catch { return []; } })();
    const tasks = (g.bots || []).map((bid) => {
      const last = [...logs].reverse().find((e) => (e.kind === "bot" || e.role === "assistant") && e.bot === bid);
      const busy = Boolean(queues?.[bid]?.running || queues?.[bid]?.items?.length);
      return {
        botId: bid,
        botName: botName(bid),
        status: busy ? "working" : last ? "done" : "idle",
        lastReply: last ? scrub(String(last.text || "")).slice(0, 180) : "",
        at: last?.at || null,
      };
    });
    return { id: g.id, name: g.name || "Group chat", goal: scrub(String(g.goal || "")).slice(0, 240), tasks };
  });

  // ── artifacts ──
  const artifacts = listArtifacts({ dataDir, bots }).artifacts;

  const cleanBlocked = blocked.map(({ _sort, ...rest }) => rest);
  const cleanWorking = working.map(({ _sort, ...rest }) => rest);
  const cleanUnread = unread.map(({ _sort, ...rest }) => rest);
  const count = cleanBlocked.length + cleanWorking.length + cleanUnread.length;
  return {
    count,
    badge: count,
    generatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    blocked: cleanBlocked,
    working: cleanWorking,
    unread: cleanUnread,
    rooms,
    artifacts,
  };
}

export function workspaceOverview({ dataDir = DATA, bots = store.listBots() } = {}) {
  const { artifacts, total } = listArtifacts({ dataDir, bots, max: 500 });
  const roots = bots.map((b) => ({
    botId: b.id,
    botName: b.name,
    path: path.join("data", "bots", b.id, "workspace"),
    files: artifacts.filter((a) => a.botId === b.id).length,
  }));
  return {
    roots,
    totalFiles: total,
    totalBytes: artifacts.reduce((n, a) => n + (a.size || 0), 0),
    artifacts,
    generatedAt: new Date().toISOString(),
  };
}
