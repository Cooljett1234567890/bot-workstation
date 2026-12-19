// Approval queue: bots ask before bash/write/edit and network tools. The request
// waits for Jett (Needs-you canvas / mobile), allowing it or denying by default
// when the timeout expires. Nothing here stores file contents or secrets.
import { id, scrub, log } from "./util.mjs";

const TIMEOUT_DEFAULT = 120000;
const pending = new Map();
let notify = () => {};
let notifyResolved = () => {};

function timeoutMs(value) {
  const env = Number(process.env.BOTWS_APPROVAL_TIMEOUT_MS);
  if (Number.isFinite(env) && env > 0) return env;
  if (Number.isFinite(value) && value > 0) return value;
  return TIMEOUT_DEFAULT;
}

export function setApprovalNotifier(onPending, onResolved) {
  if (typeof onPending === "function") notify = onPending;
  if (typeof onResolved === "function") notifyResolved = onResolved;
}

function publicRecord(r) {
  return {
    id: r.id,
    botId: r.botId,
    kind: r.kind || "tool",
    tool: r.tool || "",
    title: r.title || "Approval needed",
    detail: r.detail || "",
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
  };
}

export function listApprovals() {
  return [...pending.values()].map(publicRecord);
}

export function getApproval(approvalId) {
  const r = pending.get(approvalId);
  return r ? publicRecord(r) : null;
}

export function requestApproval({ botId, kind, tool, title, detail, timeoutMs: ttl } = {}) {
  if (!botId) return Promise.resolve("deny");
  const now = Date.now();
  const ms = timeoutMs(ttl);
  const approvalId = id("apr");
  const rec = {
    id: approvalId,
    botId: String(botId),
    kind: kind || "tool",
    tool: tool || "",
    title: scrub(String(title || "Approval needed")).slice(0, 200),
    detail: scrub(String(detail || "")).slice(0, 1200),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ms).toISOString(),
  };
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      finish(approvalId, "deny", "timeout");
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
    pending.set(approvalId, { ...rec, timer, resolve, done: false });
    try {
      notify(publicRecord(rec));
    } catch {}
    log(`approval requested: ${rec.kind} ${rec.tool || rec.title} for ${rec.botId}`);
  });
}

function finish(approvalId, decision, reason) {
  const rec = pending.get(approvalId);
  if (!rec || rec.done) return false;
  rec.done = true;
  clearTimeout(rec.timer);
  pending.delete(approvalId);
  try {
    notifyResolved({ id: approvalId, botId: rec.botId, decision, reason });
  } catch {}
  try {
    rec.resolve(decision === "allow" ? "allow" : "deny");
  } catch {}
  return true;
}

export function decideApproval(approvalId, decision) {
  const d = decision === "allow" || decision === "approve" || decision === "yes" ? "allow" : "deny";
  const ok = finish(approvalId, d, "user");
  return { ok, id: approvalId, decision: d };
}

export function clearApprovals() {
  for (const approvalId of [...pending.keys()]) finish(approvalId, "deny", "cancelled");
}
