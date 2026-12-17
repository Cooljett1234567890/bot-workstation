// Composio: native support, one entity per bot so connected accounts are isolated.
// The API key is read from env or from the existing 600-permission config, never
// inlined, never logged. Lazy: a bot carries only the toolkits Jett enabled for it.
import fs from "node:fs";
import path from "node:path";
import { readJson, writeJson, ensure, DATA } from "./util.mjs";

const CFG = path.join(process.env.HOME || "/home/jett", ".config", "council", "email_council.json");
const MCP_URL_DEFAULT = "https://connect.composio.dev/mcp";

export function composioKey() {
  if (process.env.COMPOSIO_API_KEY) return process.env.COMPOSIO_API_KEY;
  const cfg = readJson(CFG, {}) || {};
  return cfg.composio_api_key || null;
}

export function composioMcpUrl() {
  const cfg = readJson(CFG, {}) || {};
  return cfg.composio_mcp_url || MCP_URL_DEFAULT;
}

function entityFor(botId) {
  return `botws-${botId}`;
}

export async function composioStatus() {
  const key = composioKey();
  const bots = readJson(path.join(DATA, "composio.json"), {}) || {};
  const status = { hasKey: !!key, mcpUrl: composioMcpUrl(), connected: null, error: null, bots: {} };
  for (const [botId, rec] of Object.entries(bots)) {
    status.bots[botId] = { entityId: rec.entityId, toolkits: rec.toolkits || [], accounts: Object.keys(rec.accounts || {}) };
  }
  if (!key) {
    status.error = "no Composio API key found (set COMPOSIO_API_KEY or keep it in the existing config file)";
    return status;
  }
  // Ask Composio which toolkits/accounts exist. Failure is reported, not hidden.
  try {
    const res = await fetch("https://backend.composio.dev/api/v1/connectedAccounts", {
      headers: { "x-api-key": key },
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) {
      const j = await res.json();
      status.connected = (j.items || []).map((a) => ({
        id: a.id,
        toolkit: a.toolkit?.slug || a.appName,
        status: a.status,
        entity: a.userId || a.entityId,
      }));
    } else {
      status.error = `composio responded ${res.status}`;
    }
  } catch (e) {
    status.error = String(e?.message || e);
  }
  return status;
}

export function ensureBotEntity(botId) {
  const p = path.join(DATA, "composio.json");
  const all = readJson(p, {}) || {};
  if (!all[botId]) {
    all[botId] = { entityId: entityFor(botId), toolkits: [], accounts: {} };
    ensure(DATA);
    writeJson(p, all);
  }
  return all[botId];
}

export function connectToolkit({ botId, toolkit, enabled = true }) {
  const p = path.join(DATA, "composio.json");
  const all = readJson(p, {}) || {};
  const rec = all[botId] || ensureBotEntity(botId);
  const set = new Set(rec.toolkits || []);
  if (enabled) set.add(toolkit);
  else set.delete(toolkit);
  rec.toolkits = [...set];
  all[botId] = rec;
  writeJson(p, all);
  return { ok: true, botId, entityId: rec.entityId, toolkits: rec.toolkits };
}

// Begins Composio's own auth flow for one toolkit scoped to this bot's entity.
export async function startConnectFlow({ botId, toolkit }) {
  const key = composioKey();
  if (!key) return { ok: false, error: "no Composio API key" };
  const rec = ensureBotEntity(botId);
  try {
    const res = await fetch("https://backend.composio.dev/api/v1/connectedAccounts/link", {
      method: "POST",
      headers: { "x-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ toolkit, userId: rec.entityId, entityId: rec.entityId }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: j.message || `composio ${res.status}`, raw: j };
    // Record the redirect the user must visit, then re-check status after.
    const p = path.join(DATA, "composio.json");
    const all = readJson(p, {}) || {};
    all[botId] = all[botId] || rec;
    all[botId].pending = { toolkit, at: Date.now(), redirect: j.redirectUrl || j.redirect_url || null };
    writeJson(p, all);
    return { ok: true, entityId: rec.entityId, redirectUrl: j.redirectUrl || j.redirect_url || null, raw: j };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}
