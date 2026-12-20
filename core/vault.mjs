// Encrypted secrets vault. Every entry is individually AES-256-GCM encrypted
// at rest in data/vault/vault.json (0600); plaintext is a `.env` line NAME=VALUE
// that only exists in memory. Bots never receive raw values: spawn-time env
// injection and the vault_use broker keep values server-side and scrub outputs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { execFileSync, spawn } from "node:child_process";
import { DATA, ensure, scrub, addSecretScrubber, log } from "./util.mjs";

const NAME_RE = /^[A-Z][A-Z0-9_]*$/;
function botIdToken(id) { return String(id || "").replace(/[^A-Za-z0-9]+/g, "_").toUpperCase() || "BOT"; }
export function botSecretScope(id) { return `BOT_${botIdToken(id)}`.slice(0, 48); }
export function botScopedSecretName(id, name) { return `${botSecretScope(id)}_${name}`; }
const SECRET_KEY_RE = /api[_-]?key|token|secret|password|passwd|credential/i;
const MAX_BODY = 64 * 1024;
const MAX_AUDIT = 2000;

let registeredScrubbers = new Set();

function jsonWrite(p, obj) {
  ensure(path.dirname(p));
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, p);
  try { fs.chmodSync(p, 0o600); } catch {}
}

function parseEnv(text) {
  const out = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!NAME_RE.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function envNameFor(key) {
  if (key === "groqApiKey") return "GROQ_API_KEY";
  const snake = String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  if (NAME_RE.test(snake)) return snake;
  return `SECRET_${snake || "VALUE"}`;
}

function collectSecretFields(obj, hits, parent = null, key = null, base = "") {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) collectSecretFields(obj[i], hits, obj, i, base);
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && SECRET_KEY_RE.test(k) && v.trim()) {
      hits.push({ parent: obj, key: k, envName: envNameFor(k, base), value: v.trim() });
    } else if (v && typeof v === "object") {
      collectSecretFields(v, hits, obj, k, base);
    }
  }
}

function uniqueDir(base) {
  ensure(base);
  try { fs.chmodSync(base, 0o700); } catch {}
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let p = path.join(base, stamp);
  let i = 1;
  while (fs.existsSync(p)) p = path.join(base, `${stamp}-${i++}`);
  fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  return p;
}

function normalizeHost(h) {
  return String(h || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
}

function isLoopbackHost(host) {
  const h = normalizeHost(host);
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  return /^127\.\d+\.\d+\.\d+$/.test(h);
}

function isPrivateHost(host) {
  const h = normalizeHost(host);
  if (isLoopbackHost(h)) return true;
  if (h === "0.0.0.0" || h === "::" || h === "::ffff:0.0.0.0") return true;
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (/^192\.168\.\d+\.\d+$/.test(h)) return true;
  if (/^169\.254\.\d+\.\d+$/.test(h)) return true;
  const m = h.match(/^172\.(\d+)\.\d+\.\d+$/);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  // IPv6 unique-local (fc00::/7), link-local (fe80::/10), and IPv4-mapped forms.
  const v6 = h.replace(/^\[|\]$/g, "");
  if (/^f[cd][0-9a-f]{0,2}:/.test(v6)) return true;
  if (/^fe[89ab][0-9a-f]?:/.test(v6)) return true;
  const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateHost(mapped[1]);
  const mappedHex = v6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
    return isPrivateHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return false;
}

export function createVault({ dataDir, homeDir, disableSecretTool, now, httpAllowHosts, execTemplates, registerScrubber } = {}) {
  const root = path.resolve(dataDir || DATA);
  const home = homeDir || os.homedir();
  const envHosts = String(process.env.BOTWS_VAULT_HTTP_ALLOW_HOSTS || "").split(",").map(normalizeHost).filter(Boolean);
  const allowedHttpHosts = new Set([...(Array.isArray(httpAllowHosts) ? httpAllowHosts : []), ...envHosts].map(normalizeHost).filter(Boolean));
  const vaultDir = path.join(root, "vault");
  const vaultFile = path.join(vaultDir, "vault.json");
  const keyFile = path.join(vaultDir, "key");
  const auditFile = path.join(vaultDir, "audit.jsonl");
  const backupsRoot = path.join(vaultDir, "backups");
  const nowFn = typeof now === "function" ? now : () => Date.now();
  const noSecretTool = disableSecretTool === true || process.env.BOTWS_VAULT_DISABLE_SECRET_TOOL === "1";
  let keyInfo = null;
  let cache = null;
  let envelope = null;

  function nowIso() {
    const v = nowFn();
    return (v instanceof Date ? v : new Date(v)).toISOString();
  }

  function resolveKey() {
    if (keyInfo) return keyInfo;
    ensure(vaultDir);
    try { fs.chmodSync(vaultDir, 0o700); } catch {}
    if (!noSecretTool) {
      try {
        const out = execFileSync("secret-tool", ["lookup", "service", "bot-workstation", "vault", "master"], {
          timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
        }).toString("utf8").trim();
        if (out) {
          keyInfo = { key: crypto.createHash("sha256").update(out).digest(), source: "libsecret", warning: null };
          return keyInfo;
        }
      } catch {}
    }
    let raw = null;
    try { raw = fs.readFileSync(keyFile); } catch {}
    if (!raw || raw.length === 0) {
      raw = crypto.randomBytes(32);
      const tmp = `${keyFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, raw, { mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch {}
      fs.renameSync(tmp, keyFile);
      try { fs.chmodSync(keyFile, 0o600); } catch {}
    }
    const key = raw.length === 32 ? raw : crypto.createHash("sha256").update(raw).digest();
    keyInfo = {
      key,
      source: "file",
      warning: "Using the local vault key file (libsecret/secret-tool is unavailable or has no master secret). Keep data/vault/key private (mode 0600), or install libsecret / age for OS-backed protection.",
    };
    return keyInfo;
  }

  function encryptRaw(plaintext) {
    const { key } = resolveKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    const ct = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);
    const tag = cipher.getAuthTag();
    return { v: 1, alg: "aes-256-gcm", iv: iv.toString("base64"), tag: tag.toString("base64"), ct: ct.toString("base64") };
  }

  function decryptRaw(entry) {
    const { key } = resolveKey();
    if (!entry || entry.alg !== "aes-256-gcm") throw new Error("unsupported vault entry");
    const iv = Buffer.from(entry.iv, "base64");
    const tag = Buffer.from(entry.tag, "base64");
    const ct = Buffer.from(entry.ct, "base64");
    if (iv.length !== 12 || tag.length !== 16) throw new Error("corrupt vault entry");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  }

  function load() {
    if (envelope) return envelope;
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(vaultFile, "utf8")); } catch {}
    if (!raw || typeof raw !== "object" || !raw.entries) raw = { version: 1, entries: {} };
    if (Number(raw.version) !== 1) raw = { version: 1, entries: raw.entries || {} };
    envelope = raw;
    return envelope;
  }

  function persist() {
    ensure(vaultDir);
    try { fs.chmodSync(vaultDir, 0o700); } catch {}
    jsonWrite(vaultFile, envelope);
  }

  function invalidate() {
    cache = null;
  }

  function decryptName(name) {
    const entry = load().entries[name];
    if (!entry) return null;
    const plain = decryptRaw(entry);
    const eq = plain.indexOf("=");
    if (plain.slice(0, eq) !== name) throw new Error("vault entry name mismatch");
    return plain.slice(eq + 1);
  }

  function valueMap() {
    if (cache) return cache;
    const map = {};
    for (const name of Object.keys(load().entries)) {
      try { map[name] = decryptName(name); } catch {}
    }
    cache = map;
    return map;
  }

  function list() {
    return Object.entries(load().entries)
      .map(([name, e]) => ({ name, updatedAt: e.updatedAt || null, lastUsedAt: e.lastUsedAt || null }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function names() {
    return Object.keys(load().entries).sort();
  }

  function has(name) {
    return Boolean(load().entries[name]);
  }

  function set(name, value) {
    if (!NAME_RE.test(String(name || ""))) throw new Error("secret name must match ^[A-Z][A-Z0-9_]*$");
    const val = String(value ?? "");
    if (!val) throw new Error("secret value required");
    if (/[\r\n]/.test(val)) throw new Error("secret value must be a single line");
    ensure(vaultDir);
    try { fs.chmodSync(vaultDir, 0o700); } catch {}
    const prev = load().entries[name];
    const enc = encryptRaw(`${name}=${val}`);
    const ts = nowIso();
    load().entries[name] = {
      ...enc,
      updatedAt: ts,
      lastUsedAt: prev?.lastUsedAt || null,
    };
    persist();
    invalidate();
    return { name, updatedAt: ts };
  }

  function remove(name) {
    const env = load();
    if (!env.entries[name]) return { ok: false };
    delete env.entries[name];
    persist();
    invalidate();
    return { ok: true };
  }

  function get(name) {
    if (!load().entries[name]) return null;
    return decryptName(name);
  }

  function brokerToken(botId) {
    const { key } = resolveKey();
    return crypto.createHmac("sha256", key).update(`bot-broker:${String(botId || "")}`).digest("base64url");
  }

  function envText(onlyNames) {
    const map = valueMap();
    const keys = onlyNames ? onlyNames.filter((n) => n in map) : Object.keys(map).sort();
    return keys.map((n) => `${n}=${map[n]}`).join("\n") + (keys.length ? "\n" : "");
  }

  function markUsed(name) {
    const env = load();
    if (!env.entries[name]) return;
    env.entries[name].lastUsedAt = nowIso();
    persist();
  }

  function allowlistFor(bot) {
    if (!bot) return [];
    const raw = Array.isArray(bot.vault) ? bot.vault : Array.isArray(bot.secrets) ? bot.secrets : [];
    const listed = raw.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim());
    if (listed.includes("*")) return names();
    return [...new Set(listed)];
  }

  function allValues() {
    return Object.values(valueMap()).filter((v) => typeof v === "string" && v.length > 0);
  }

  function scrubText(text) {
    let out = typeof text === "string" ? text : String(text ?? "");
    const vals = allValues();
    const forms = new Set();
    for (const v of vals) {
      if (!v) continue;
      forms.add(v);
      if (v.length >= 3) {
        const buf = Buffer.from(v, "utf8");
        for (const enc of [buf.toString("base64"), buf.toString("base64url"), buf.toString("hex"), encodeURIComponent(v)]) {
          if (!enc) continue;
          forms.add(enc);
          const noPad = enc.replace(/=+$/, "");
          if (noPad) forms.add(noPad);
        }
      }
    }
    const sorted = [...forms].sort((a, b) => b.length - a.length);
    for (const form of sorted) {
      if (out.includes(form)) out = out.split(form).join("[REDACTED]");
    }
    return out;
  }

  function auditEntries() {
    let raw = "";
    try { raw = fs.readFileSync(auditFile, "utf8"); } catch { return []; }
    const out = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        out.push({
          at: e.at, botId: e.botId, name: e.name, why: e.why, target: e.target, ok: e.ok, error: e.error,
        });
      } catch {}
    }
    return out.map((e) => ({
      ...e,
      why: e.why == null ? null : scrubText(scrub(String(e.why))),
      target: e.target == null ? null : scrubText(scrub(String(e.target))),
      error: e.error == null ? null : scrubText(scrub(String(e.error))),
    }));
  }

  function appendAudit(entry) {
    const clean = {
      at: entry.at || nowIso(),
      botId: entry.botId || null,
      name: entry.name || null,
      why: entry.why == null ? null : scrubText(scrub(String(entry.why))).slice(0, 300),
      target: entry.target == null ? null : scrubText(scrub(String(entry.target))).slice(0, 400),
      ok: !!entry.ok,
      ...(entry.error ? { error: scrubText(scrub(String(entry.error))).slice(0, 300) } : {}),
    };
    ensure(vaultDir);
    fs.appendFileSync(auditFile, JSON.stringify(clean) + "\n", { mode: 0o600 });
    try { fs.chmodSync(auditFile, 0o600); } catch {}
    try {
      const raw = fs.readFileSync(auditFile, "utf8").split("\n").filter(Boolean);
      if (raw.length > MAX_AUDIT) fs.writeFileSync(auditFile, raw.slice(-MAX_AUDIT).join("\n") + "\n", { mode: 0o600 });
    } catch {}
    return clean;
  }

  function audit() {
    return auditEntries();
  }

  // ── broker: vault_use ───────────────────────────────────────────────
  async function useSecret({ botId, bot, name, action, why } = {}) {
    const act = action && typeof action === "object" ? action : {};
    const type = String(act.type || "").toLowerCase();
    const allowed = allowlistFor(bot);
    const baseTarget = type === "http" ? safeUrlTarget(act.url) : type === "exec" ? `exec:${String(act.template || "")}`.slice(0, 200) : "unsupported";
    if (!name || !NAME_RE.test(String(name))) {
      appendAudit({ botId, name: name || null, why, target: baseTarget, ok: false, error: "invalid secret name" });
      return { ok: false, error: "invalid secret name" };
    }
    if (!allowed.includes(name)) {
      appendAudit({ botId, name, why, target: baseTarget, ok: false, error: "not in allowlist" });
      return { ok: false, error: `secret ${name} is not in this bot's allowlist` };
    }
    if (!has(name)) {
      appendAudit({ botId, name, why, target: baseTarget, ok: false, error: "secret not found" });
      return { ok: false, error: `secret ${name} is not in the vault` };
    }
    if (type !== "http" && type !== "exec") {
      appendAudit({ botId, name, why, target: baseTarget, ok: false, error: "unsupported action; vault_use never returns secret values" });
      return { ok: false, error: "unsupported action; vault_use never returns secret values" };
    }
    const secret = get(name);
    markUsed(name);
    let result;
    try {
      if (type === "http") result = await brokerHttp(secret, name, act);
      else result = await brokerExec(secret, name, act, botId);
    } catch (err) {
      result = { ok: false, error: scrubText(String(err?.message || err)) };
    }
    const sanitized = scrubDeepStrings(result, (s) => scrubText(scrub(s)));
    appendAudit({
      botId, name, why, target: baseTarget,
      ok: sanitized.ok !== false,
      error: sanitized.ok === false ? sanitized.error || "failed" : null,
    });
    return sanitized;
  }

  function safeUrlTarget(raw) {
    try {
      const u = new URL(String(raw));
      return `${u.protocol}//${u.host}${u.pathname}`;
    } catch {
      return String(raw || "").slice(0, 120);
    }
  }

  async function brokerHttp(secret, name, act) {
    let url;
    try { url = new URL(String(act.url || "")); } catch { return { ok: false, error: "bad url" }; }
    if (!/^https?:$/.test(url.protocol)) return { ok: false, error: "only http/https allowed" };
    const host = normalizeHost(url.hostname);
    const hostAllowed = allowedHttpHosts.has(host);
    const local = isLoopbackHost(host);
    if (!hostAllowed && isPrivateHost(host)) {
      return { ok: false, error: "destination blocked: loopback/private/link-local addresses are not allowed" };
    }
    if (!local && url.protocol !== "https:") {
      return { ok: false, error: "https is required for non-local destinations" };
    }
    // Resolve once up front and pin the validated IP into the socket lookup so a
    // second DNS answer cannot rebind the request onto an internal address.
    let pinned = null;
    if (!net.isIP(host)) {
      let addrs = [];
      try { addrs = await dns.promises.lookup(host, { all: true }); } catch { addrs = []; }
      if (!addrs.length) return { ok: false, error: "destination could not be resolved" };
      if (!hostAllowed && addrs.some((a) => isPrivateHost(a.address))) {
        return { ok: false, error: "destination blocked: host resolves to a loopback/private/link-local address" };
      }
      pinned = addrs.find((a) => a.family === 4) || addrs[0];
    }
    const inject = act.inject && typeof act.inject === "object" ? act.inject : { in: "header", name: "Authorization", prefix: "Bearer " };
    const mode = inject.in === "query" ? "query" : "header";
    const headers = {};
    for (const [k, v] of Object.entries(act.headers || {})) headers[k] = String(v);
    let body = act.body;
    if (mode === "query") {
      url.searchParams.set(inject.name || name, secret);
    } else {
      const targetHeader = inject.name || "Authorization";
      const prefix = inject.prefix !== undefined ? String(inject.prefix) : "Bearer ";
      for (const k of Object.keys(headers)) if (k.toLowerCase() === targetHeader.toLowerCase()) delete headers[k];
      headers[targetHeader] = prefix + secret;
    }
    if (body !== undefined && body !== null && typeof body === "object" && !(body instanceof Uint8Array)) {
      body = JSON.stringify(body);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) headers["content-type"] = "application/json";
    }
    const method = String(act.method || (body !== undefined ? "POST" : "GET")).toUpperCase();
    const ctl = new AbortController();
    const timeoutMs = Math.min(30000, Math.max(500, Number(act.timeoutMs) || 20000));
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await pinnedHttpRequest(url, { method, headers, body, signal: ctl.signal, pinned });
      const outHeaders = {};
      for (const [k, v] of Object.entries(res.headers || {})) {
        if (v !== undefined) outHeaders[k] = scrubText(scrub(Array.isArray(v) ? v.join(", ") : String(v)));
      }
      const text = new TextDecoder("utf-8", { fatal: false }).decode(res.body);
      return {
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        headers: outHeaders,
        body: scrubText(scrub(text)),
      };
    } catch (err) {
      return { ok: false, error: scrubText(String(err?.message || err || "request failed")) };
    } finally {
      clearTimeout(timer);
    }
  }

  function pinnedHttpRequest(url, { method, headers, body, signal, pinned }) {
    return new Promise((resolve, reject) => {
      const mod = url.protocol === "https:" ? https : http;
      const opts = { method, headers, signal };
      if (pinned) {
        opts.lookup = (_hostname, lookupOpts, cb) => {
          if (lookupOpts && lookupOpts.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
          else cb(null, pinned.address, pinned.family);
        };
      }
      if (url.protocol === "https:") opts.servername = normalizeHost(url.hostname);
      let settled = false;
      const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
      const req = mod.request(url, opts, (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          if (total >= MAX_BODY) return;
          const take = chunk.length > MAX_BODY - total ? chunk.subarray(0, MAX_BODY - total) : chunk;
          chunks.push(take);
          total += take.length;
        });
        res.on("end", () => finish(resolve, {
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }));
        res.on("error", (err) => finish(reject, err));
      });
      req.on("error", (err) => finish(reject, err));
      if (signal) {
        if (signal.aborted) { try { req.destroy(new Error("request aborted")); } catch {} }
        else signal.addEventListener("abort", () => { try { req.destroy(new Error("request aborted")); } catch {} }, { once: true });
      }
      if (body !== undefined && body !== null) req.write(body);
      req.end();
    });
  }

  function normalizeTemplates(raw) {
    if (Array.isArray(raw)) {
      const out = {};
      for (const tpl of raw) {
        if (tpl && typeof tpl === "object" && typeof tpl.name === "string" && tpl.name) out[tpl.name] = tpl;
      }
      return out;
    }
    if (raw && typeof raw === "object") {
      if (Array.isArray(raw.templates)) return normalizeTemplates(raw.templates);
      if (raw.templates && typeof raw.templates === "object") return raw.templates;
      return raw;
    }
    return {};
  }

  function execTemplatesConfig() {
    if (execTemplates && typeof execTemplates === "object") return normalizeTemplates(execTemplates);
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(vaultDir, "exec.json"), "utf8"));
      return normalizeTemplates(raw);
    } catch {
      return {};
    }
  }

  function brokerExec(secret, name, act, botId) {
    const tname = String(act.template || "");
    if (!tname) {
      return Promise.resolve({ ok: false, error: "exec requires an operator-declared template (data/vault/exec.json); arbitrary commands are not allowed" });
    }
    const templates = execTemplatesConfig();
    const tpl = Object.prototype.hasOwnProperty.call(templates, tname) ? templates[tname] : null;
    if (!tpl || typeof tpl !== "object") {
      return Promise.resolve({ ok: false, error: `exec template not found: ${tname}` });
    }
    const command = String(tpl.command || "");
    if (!command || !path.isAbsolute(command)) {
      return Promise.resolve({ ok: false, error: "exec template command must be an absolute path" });
    }
    const args = Array.isArray(tpl.args) ? tpl.args.map((a) => String(a)) : [];
    const bot = String(botId || "").replace(/[^A-Za-z0-9_.-]/g, "_");
    const botRoot = path.resolve(root, "bots", bot, "workspace");
    ensure(botRoot);
    const cwd = botRoot;
    const joined = [command, ...args].join(" ");
    const otherBot = joined.match(/data[\\/]bots[\\/]([A-Za-z0-9_-]+)/);
    if (otherBot && otherBot[1] !== bot) {
      return Promise.resolve({ ok: false, error: "isolation guard: cannot reference another bot's directory" });
    }
    const envName = String(tpl.envName || name || "");
    if (!NAME_RE.test(envName)) {
      return Promise.resolve({ ok: false, error: "invalid exec template envName" });
    }
    const timeoutMs = Math.min(60000, Math.max(100, Number(tpl.timeoutMs) || 20000));
    return new Promise((resolve) => {
      const env = {};
      for (const k of ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"]) {
        if (process.env[k] !== undefined) env[k] = process.env[k];
      }
      env.BOTWS_BOT_ID = bot;
      env[envName] = secret;
      let stdout = "";
      let stderr = "";
      let done = false;
      let child;
      try {
        child = spawn(command, args, { cwd, env, shell: false, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        resolve({ ok: false, code: -1, stdout: "", stderr: scrubText(String(err?.message || err)) });
        return;
      }
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        finish({ ok: false, code: -1, stdout: scrubText(stdout), stderr: scrubText(stderr + "\ntimed out") });
      }, timeoutMs);
      child.stdout.on("data", (d) => { if (stdout.length < MAX_BODY) stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { if (stderr.length < MAX_BODY) stderr += d.toString("utf8"); });
      child.on("error", (err) => finish({ ok: false, code: -1, stdout: "", stderr: scrubText(String(err?.message || err)) }));
      child.on("close", (code) => {
        finish({ ok: code === 0, code: code ?? -1, stdout: scrubText(stdout.slice(0, MAX_BODY)), stderr: scrubText(stderr.slice(0, MAX_BODY)) });
      });
    });
  }

  // ── encrypted backups ───────────────────────────────────────────────
  function backupFile(backupDir, label, content) {
    if (!backupDir) return;
    ensure(backupDir);
    try { fs.chmodSync(backupDir, 0o700); } catch {}
    const enc = encryptRaw(JSON.stringify({ label, content }));
    const safe = label.replace(/[^A-Za-z0-9_.-]/g, "_");
    jsonWrite(path.join(backupDir, `${safe}.enc.json`), { version: 1, label, createdAt: nowIso(), ...enc });
  }

  function parseExternal() {
    const files = [path.join(home, ".config/opencode/env"), path.join(home, ".hermes/.env")];
    const results = [];
    for (const p of files) {
      let text = null;
      try { text = fs.readFileSync(p, "utf8"); } catch {}
      if (text == null) continue;
      results.push({ path: p, env: parseEnv(text) });
    }
    return results;
  }

  function syncExternal() {
    const imported = [];
    for (const { env } of parseExternal()) {
      for (const [name, value] of Object.entries(env)) {
        if (!value) continue;
        const existing = has(name) ? get(name) : null;
        if (existing !== value) {
          try { set(name, value); imported.push(name); } catch {}
        }
      }
    }
    return imported;
  }

  function migrate() {
    ensure(vaultDir);
    const changes = []; // {label, abs, kind:"delete"|"write", content}
    const imported = [];
    const removed = [];
    const externalNames = [];
    const conflicts = [];

    const importValue = (name, value, source = "import") => {
      if (!NAME_RE.test(name)) return "invalid";
      if (typeof value !== "string" || !value.trim()) return "invalid";
      const val = value.trim();
      if (has(name)) {
        if (get(name) === val) return "same";
        conflicts.push({ name, source, kept: "vault" });
        return "conflict";
      }
      try { set(name, val); imported.push(name); return "imported"; } catch { return "invalid"; }
    };

    // 1. per-bot lane.env
    let botDirs = [];
    try {
      botDirs = fs.readdirSync(path.join(root, "bots"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => path.join(root, "bots", d.name));
    } catch {}
    const botLaneAdds = new Map();
    for (const dir of botDirs) {
      const p = path.join(dir, "lane.env");
      let text = null;
      try { text = fs.readFileSync(p, "utf8"); } catch {}
      if (text == null) continue;
      const env = parseEnv(text);
      const keys = Object.keys(env);
      if (!keys.length) continue;
      // lane.env is per-bot, so scope its names to the bot. Two bots can hold
      // different values for e.g. API_KEY without ever sharing or clobbering.
      // Never delete a source file whose secret conflicted with an existing
      // vault entry: the pre-existing vault value would otherwise silently
      // replace this bot's working credential after migration.
      const botId = path.basename(dir);
      const scoped = [];
      let allSafe = true;
      for (const k of keys) {
        const scopedName = botScopedSecretName(botId, k);
        const st = importValue(scopedName, env[k], path.relative(root, p));
        if (st === "conflict" || st === "invalid") allSafe = false;
        else scoped.push(scopedName);
      }
      if (scoped.length) botLaneAdds.set(botId, scoped);
      if (allSafe) changes.push({ label: path.relative(root, p), abs: p, kind: "delete" });
    }

    // 2. per-bot bot.json
    for (const dir of botDirs) {
      const p = path.join(dir, "bot.json");
      let obj = null;
      try { obj = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
      if (!obj) continue;
      const hits = [];
      collectSecretFields(obj, hits);
      const botId = path.basename(dir);
      const laneAdds = botLaneAdds.get(botId) || [];
      if (!hits.length && !laneAdds.length) continue;
      let changed = false;
      for (const h of hits) {
        h.envName = botScopedSecretName(botId, h.envName);
        const st = importValue(h.envName, h.value, path.relative(root, p));
        if (st === "conflict" || st === "invalid") continue; // keep the source field intact
        if (h.parent && typeof h.parent === "object") { delete h.parent[h.key]; changed = true; }
        if (!Array.isArray(obj.vault)) obj.vault = [];
        if (!obj.vault.includes(h.envName)) { obj.vault.push(h.envName); changed = true; }
      }
      for (const name of laneAdds) {
        if (!Array.isArray(obj.vault)) obj.vault = [];
        if (!obj.vault.includes(name)) { obj.vault.push(name); changed = true; }
      }
      if (changed) changes.push({ label: path.relative(root, p), abs: p, kind: "write", content: JSON.stringify(obj, null, 2) });
    }

    // 3. data/*.json (top level only, skip vault itself and app-managed mobile
    // session state whose token hashes are already one-way hashes, not secrets)
    let top = [];
    try {
      top = fs.readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.endsWith(".json") && d.name !== "mobile.json")
        .map((d) => path.join(root, d.name));
    } catch {}
    for (const p of top) {
      let obj = null;
      try { obj = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
      if (!obj || typeof obj !== "object") continue;
      const hits = [];
      collectSecretFields(obj, hits);
      if (!hits.length) continue;
      const isMcps = path.basename(p) === "mcps.json";
      let changed = false;
      for (const h of hits) {
        // Already a vault reference (e.g. "$API_TOKEN"): leave it alone so re-running
        // migrate is a no-op.
        if (isMcps && typeof h.value === "string" && /^\$[A-Z][A-Z0-9_]*$/.test(h.value)) continue;
        const st = importValue(h.envName, h.value, path.relative(root, p));
        if (st === "conflict" || st === "invalid") continue; // keep the source value intact
        if (isMcps) {
          // Keep the env name as a reference the MCP wiring resolves from the vault.
          if (h.parent && typeof h.parent === "object") { h.parent[h.key] = `$${h.envName}`; changed = true; }
        } else if (h.parent && typeof h.parent === "object") {
          delete h.parent[h.key];
          changed = true;
        }
      }
      if (!changed) continue;
      changes.push({ label: path.relative(root, p), abs: p, kind: "write", content: JSON.stringify(obj, null, 2) });
    }

    // 4. external env files: import but never touch/delete
    for (const { path: srcPath, env } of parseExternal()) {
      for (const [name, value] of Object.entries(env)) {
        if (!value) continue;
        if (importValue(name, value, srcPath) === "imported") externalNames.push(name);
      }
    }

    let backupDir = null;
    if (changes.length) {
      backupDir = uniqueDir(backupsRoot);
      for (const ch of changes) {
        let original = null;
        try { original = fs.readFileSync(ch.abs, "utf8"); } catch {}
        backupFile(backupDir, ch.label, original ?? "");
      }
      for (const ch of changes) {
        try {
          if (ch.kind === "delete") {
            fs.unlinkSync(ch.abs);
            removed.push(ch.label);
          } else {
            const tmp = `${ch.abs}.tmp-${process.pid}`;
            fs.writeFileSync(tmp, ch.content, { mode: 0o600 });
            try { fs.chmodSync(tmp, 0o600); } catch {}
            fs.renameSync(tmp, ch.abs);
            removed.push(ch.label);
          }
        } catch {}
      }
    }
    return {
      imported: [...new Set(imported)],
      removed,
      backupDir,
      external: [...new Set(externalNames)],
      conflicts,
    };
  }

  function laneEnv() {
    syncExternal();
    return { ...valueMap() };
  }

  function status() {
    const info = resolveKey();
    return {
      ok: true,
      keySource: info.source,
      warning: info.warning,
      path: vaultFile,
      count: Object.keys(load().entries).length,
    };
  }

  const unregister = registerScrubber === false ? null : addSecretScrubber((s) => scrubText(s));
  if (unregister) registeredScrubbers.add(unregister);

  return {
    dir: vaultDir,
    file: vaultFile,
    status, list, names, has, set, remove, get, envText, markUsed,
    allowlistFor, allValues, scrubText, audit, useSecret,
    migrate, laneEnv, valueMap, brokerToken,
    _unregister: () => { if (!unregister) return; try { unregister(); } catch {} registeredScrubbers.delete(unregister); },
  };
}

function scrubDeepStrings(value, fn) {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((v) => scrubDeepStrings(v, fn));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubDeepStrings(v, fn);
    return out;
  }
  return value;
}

let singleton = null;
export function vault() {
  if (!singleton) {
    singleton = createVault({});
    try { singleton.migrate(); } catch (e) { log("vault migrate skipped:", e?.message || e); }
  }
  return singleton;
}
export const vaultStatus = () => vault().status();
export const listSecrets = () => vault().list();
export const secretNames = () => vault().names();
export const hasSecret = (name) => vault().has(name);
export const setSecret = (name, value) => vault().set(name, value);
export const removeSecret = (name) => vault().remove(name);
export const getSecret = (name) => vault().get(name);
export const vaultEnvText = (names) => vault().envText(names);
export const markSecretUsed = (name) => vault().markUsed(name);
export const vaultAllowlistFor = (bot) => vault().allowlistFor(bot);
export const vaultUseSecret = (opts) => vault().useSecret(opts);
export const vaultAudit = () => vault().audit();
export const migrateVault = () => vault().migrate();
export const vaultLaneEnv = () => vault().laneEnv();
export const vaultScrubText = (s) => vault().scrubText(s);
const brokerTokens = new Map();
export function vaultBrokerToken(botId) {
  // The MCP child must derive the same token without running a migration.
  // Never register a scrubber (or decrypt/cache the whole vault) per call.
  const key = `${DATA}\0${botId}`;
  if (brokerTokens.has(key)) return brokerTokens.get(key);
  const inst = createVault({ dataDir: DATA, registerScrubber: false });
  const tok = inst.brokerToken(botId);
  brokerTokens.set(key, tok);
  return tok;
}
