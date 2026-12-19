// Idempotent outbound deliveries. Every user->bot turn carries a stable id and
// its state machine record, persisted per bot under data/deliveries/<botId>.json.
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure, id as newId, readJson, scrub } from "./util.mjs";

export const STATES = ["pending", "sending", "accepted", "replied", "failed"];
export const ALLOWED = {
  pending: ["sending", "failed"],
  sending: ["accepted", "failed", "pending"],
  accepted: ["replied", "failed"],
  failed: ["pending"],
  replied: [],
};
const TERMINAL = new Set(["replied"]);
const FIELDS = [
  "id", "botId", "conversationId", "groupId", "text", "source", "state", "attempts",
  "error", "queueItemId", "replyMessageId", "dismissed", "createdAt", "updatedAt",
  "acceptedAt", "repliedAt", "failedAt",
];

function isoOf(now, arg) {
  const v = typeof now === "function" ? now() : Date.now();
  const d = v instanceof Date ? v : new Date(v);
  return d.toISOString();
}

function cleanRecord(r) {
  const out = {};
  for (const k of FIELDS) out[k] = r[k] === undefined ? null : r[k];
  out.dismissed = !!r.dismissed;
  out.attempts = Number(r.attempts) || 0;
  out.text = scrub(String(r.text ?? ""));
  out.error = r.error == null ? null : scrub(String(r.error));
  return out;
}

export function createId(prefix = "dlv") {
  return newId(prefix);
}

export function deliveryIdFor(routineId, slot) {
  const safe = String(slot).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
  return `rt_${String(routineId).replace(/[^A-Za-z0-9_-]/g, "")}_${safe}`;
}

export function reconcileRecord(record, hasUserMessage) {
  if (!record || record.state !== "sending") return { record, redispatch: false };
  if (hasUserMessage) {
    return {
      record: { ...record, state: "accepted", acceptedAt: record.acceptedAt || new Date().toISOString() },
      redispatch: false,
    };
  }
  return { record: { ...record, state: "pending" }, redispatch: true };
}

export function createDeliveryStore({ dir, notify, now } = {}) {
  const baseDir = dir || path.join(DATA, "deliveries");
  const records = new Map(); // id -> record
  const byBot = new Map(); // botId -> Map(id -> record)
  let loaded = false;
  let notifier = typeof notify === "function" ? notify : null;

  function fileFor(botId) {
    return path.join(baseDir, `${String(botId).replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
  }

  function emit(record, event) {
    if (typeof notifier !== "function") return;
    try {
      notifier(cleanRecord(record), event);
    } catch {}
  }
  function setNotifier(fn) { notifier = typeof fn === "function" ? fn : null; }

  function ensureBot(botId) {
    if (!byBot.has(botId)) byBot.set(botId, new Map());
    return byBot.get(botId);
  }

  function persistBot(botId) {
    ensure(baseDir);
    try { fs.chmodSync(baseDir, 0o700); } catch {}
    const m = byBot.get(botId) || new Map();
    const arr = [...m.values()].map(cleanRecord);
    const p = fileFor(botId);
    const tmp = `${p}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ botId, deliveries: arr }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, p);
    try { fs.chmodSync(p, 0o600); } catch {}
  }

  function load() {
    if (loaded) return;
    loaded = true;
    records.clear();
    byBot.clear();
    let files = [];
    try {
      files = fs.readdirSync(baseDir).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }
    for (const f of files) {
      const data = readJson(path.join(baseDir, f), null);
      const list = Array.isArray(data) ? data : Array.isArray(data?.deliveries) ? data.deliveries : [];
      for (const raw of list) {
        if (!raw || !raw.id || !raw.botId) continue;
        const rec = cleanRecord(raw);
        rec.state = STATES.includes(raw.state) ? raw.state : "pending";
        records.set(rec.id, rec);
        ensureBot(rec.botId).set(rec.id, rec);
      }
    }
  }

  function flush() {
    load();
    for (const botId of byBot.keys()) persistBot(botId);
  }

  function find(id, botId) {
    load();
    if (botId) return byBot.get(botId)?.get(id) || null;
    return records.get(id) || null;
  }

  function get(id, botId) {
    const r = find(id, botId);
    return r ? cleanRecord(r) : null;
  }

  function save(rec, event) {
    records.set(rec.id, rec);
    ensureBot(rec.botId).set(rec.id, rec);
    persistBot(rec.botId);
    emit(rec, event || "update");
    return rec;
  }

  function create(input = {}) {
    load();
    const rid = input.id || createId();
    const existing = records.get(rid);
    if (existing) return { record: cleanRecord(existing), duplicate: true };
    if (!input.botId) throw new Error("botId required");
    const ts = isoOf(now);
    const rec = cleanRecord({
      id: rid,
      botId: String(input.botId),
      conversationId: input.conversationId || null,
      groupId: input.groupId || null,
      text: input.text ?? "",
      source: input.source || "chat",
      state: "pending",
      attempts: 0,
      error: null,
      queueItemId: input.queueItemId || null,
      replyMessageId: null,
      dismissed: false,
      createdAt: ts,
      updatedAt: ts,
      acceptedAt: null,
      repliedAt: null,
      failedAt: null,
    });
    save(rec, "create");
    return { record: cleanRecord(rec), duplicate: false };
  }

  function transition(id, next, patch = {}, botId) {
    load();
    const rec = find(id, botId);
    if (!rec) throw new Error(`delivery not found: ${id}`);
    if (!STATES.includes(next)) throw new Error(`bad delivery state: ${next}`);
    if (!(ALLOWED[rec.state] || []).includes(next)) {
      throw new Error(`illegal delivery transition ${rec.state} -> ${next}`);
    }
    const ts = isoOf(now);
    const updated = cleanRecord({ ...rec, ...patch, state: next, updatedAt: ts });
    if (next === "sending") updated.attempts = (Number(rec.attempts) || 0) + 1;
    if (next === "accepted" && !updated.acceptedAt) updated.acceptedAt = ts;
    if (next === "replied") updated.repliedAt = ts;
    if (next === "failed") updated.failedAt = ts;
    if (next === "pending") {
      updated.error = null;
      updated.failedAt = null;
      updated.dismissed = false;
      if (rec.state === "failed") updated.attempts = 0;
    }
    save(updated, next);
    return cleanRecord(updated);
  }

  function update(id, patch = {}, botId) {
    load();
    const rec = find(id, botId);
    if (!rec) throw new Error(`delivery not found: ${id}`);
    const updated = cleanRecord({ ...rec, ...patch, id: rec.id, botId: rec.botId, updatedAt: isoOf(now) });
    save(updated, "update");
    return cleanRecord(updated);
  }

  const markSending = (id, patch, botId) => transition(id, "sending", patch, botId);
  const markAccepted = (id, patch = {}, botId) => transition(id, "accepted", patch, botId);
  const markReplied = (id, patch = {}, botId) => transition(id, "replied", patch, botId);
  const markFailed = (id, error, botId) => transition(id, "failed", { error: error ? scrub(String(error)) : "failed" }, botId);

  function retry(id, botId) {
    load();
    const rec = find(id, botId);
    if (!rec) throw new Error(`delivery not found: ${id}`);
    if (rec.state !== "failed") {
      const e = new Error("only failed deliveries can be retried");
      e.code = "NOT_FAILED";
      throw e;
    }
    return transition(id, "pending", { dismissed: false, error: null }, botId);
  }

  function dismiss(id, botId) {
    load();
    const rec = find(id, botId);
    if (!rec) throw new Error(`delivery not found: ${id}`);
    if (rec.state !== "failed" && !TERMINAL.has(rec.state)) {
      const e = new Error("only failed or finished deliveries can be dismissed");
      e.code = "NOT_DISMISSABLE";
      throw e;
    }
    return update(id, { dismissed: true }, botId);
  }

  function list({ status, botId } = {}) {
    load();
    let arr;
    if (botId) arr = [...(byBot.get(botId)?.values() || [])];
    else arr = [...records.values()];
    if (status) arr = arr.filter((r) => r.state === status);
    arr.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return arr.map(cleanRecord);
  }

  function reconcile(id, botId) {
    const rec = find(id, botId);
    if (!rec) return null;
    const has = Boolean(rec.state === "sending" && (rec._hasUserMessage || false));
    const out = reconcileRecord(rec, has);
    if (out.record.state !== rec.state) {
      return transition(id, out.record.state, { acceptedAt: out.record.acceptedAt || null }, botId);
    }
    return cleanRecord(rec);
  }

  return {
    dir: baseDir,
    create, get, find, list, transition, update,
    markSending, markAccepted, markReplied, markFailed,
    retry, dismiss, load, flush, reconcile,
    setNotifier, fileFor,
  };
}

let singleton = null;
export function getStore() {
  if (!singleton) singleton = createDeliveryStore({});
  return singleton;
}
const s = () => getStore();
export const createDelivery = (input) => s().create(input);
export const getDelivery = (id, botId) => s().get(id, botId);
export const findDelivery = (id, botId) => s().find(id, botId);
export const listDeliveries = (opts) => s().list(opts);
export const transitionDelivery = (id, next, patch, botId) => s().transition(id, next, patch, botId);
export const updateDelivery = (id, patch, botId) => s().update(id, patch, botId);
export const markDeliverySending = (id, patch, botId) => s().markSending(id, patch, botId);
export const markDeliveryAccepted = (id, patch, botId) => s().markAccepted(id, patch, botId);
export const markDeliveryReplied = (id, patch, botId) => s().markReplied(id, patch, botId);
export const markDeliveryFailed = (id, error, botId) => s().markFailed(id, error, botId);
export const retryDelivery = (id, botId) => s().retry(id, botId);
export const dismissDelivery = (id, botId) => s().dismiss(id, botId);
export const loadDeliveries = () => s().load();
export const flushDeliveries = () => s().flush();
export const deliveries = { getStore, createDelivery, getDelivery, findDelivery, listDeliveries, transitionDelivery, updateDelivery, markDeliverySending, markDeliveryAccepted, markDeliveryReplied, markDeliveryFailed, retryDelivery, dismissDelivery, loadDeliveries, flushDeliveries };
