// Item E — Mobile PWA core: pairing codes, hashed session tokens, pure-JS QR.
// Node builtins only. No plaintext session tokens are ever written to disk.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// ── Pure-JS QR encoder (byte mode, ECC level L, versions 1–10) ──────────────
const QR_DATA_CW = [0, 19, 34, 55, 80, 108, 136, 156, 194, 232, 274];
const QR_BLOCKS = {
  1: [[1, 19]], 2: [[1, 34]], 3: [[1, 55]], 4: [[1, 80]], 5: [[1, 108]],
  6: [[2, 68]], 7: [[2, 78]], 8: [[2, 97]], 9: [[2, 116]], 10: [[2, 68], [2, 69]],
};
const QR_ECC = { 1: 7, 2: 10, 3: 15, 4: 20, 5: 26, 6: 18, 7: 20, 8: 24, 9: 30, 10: 18 };
const QR_ALIGN = {
  1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
  6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
};

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (!a || !b) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree) {
  let gen = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], GF_EXP[i]);
    }
    gen = next;
  }
  return gen;
}

function rsEncode(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const res = new Array(ecLen).fill(0);
  for (const b of data) {
    const factor = b ^ res[0];
    res.shift();
    res.push(0);
    for (let j = 0; j < ecLen; j++) res[j] ^= gfMul(gen[j + 1], factor);
  }
  return res;
}

function qrCapacity(v) {
  return Math.floor((QR_DATA_CW[v] * 8 - (4 + (v < 10 ? 8 : 16))) / 8);
}

function qrPickVersion(byteLen) {
  for (let v = 1; v <= 10; v++) if (byteLen <= qrCapacity(v)) return v;
  throw new RangeError(`qrSvg: text too long (${byteLen} bytes, max ${qrCapacity(10)})`);
}

function qrCodewords(bytes) {
  const version = qrPickVersion(bytes.length);
  const totalData = QR_DATA_CW[version];
  const bits = [];
  const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, version < 10 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const capacityBits = totalData * 8;
  for (let i = 0; i < Math.min(4, capacityBits - bits.length); i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }
  const pads = [0xec, 0x11];
  for (let i = 0; data.length < totalData; i++) data.push(pads[i & 1]);

  const blocks = [];
  let off = 0;
  for (const [count, len] of QR_BLOCKS[version]) {
    for (let i = 0; i < count; i++) {
      blocks.push(data.slice(off, off + len));
      off += len;
    }
  }
  const eccLen = QR_ECC[version];
  const eccs = blocks.map((b) => rsEncode(b, eccLen));
  const out = [];
  const maxData = Math.max(...blocks.map((b) => b.length));
  for (let i = 0; i < maxData; i++) {
    for (const b of blocks) if (i < b.length) out.push(b[i]);
  }
  for (let i = 0; i < eccLen; i++) {
    for (const e of eccs) out.push(e[i]);
  }
  return { version, codewords: out };
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function qrMatrix(bytes) {
  const { version, codewords } = qrCodewords(bytes);
  const size = 17 + 4 * version;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFn = Array.from({ length: size }, () => new Array(size).fill(false));
  const setFn = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = !!dark;
    isFn[r][c] = true;
  };

  // Timing patterns first; alignment/finder patterns overwrite where needed.
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }
  const drawFinder = (cr, cc) => {
    for (let dr = -4; dr <= 4; dr++) for (let dc = -4; dc <= 4; dc++) {
      const r = cr + dr, c = cc + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const d = Math.max(Math.abs(dr), Math.abs(dc));
      setFn(r, c, d !== 2 && d !== 4);
    }
  };
  drawFinder(3, 3);
  drawFinder(3, size - 4);
  drawFinder(size - 4, 3);
  const apos = QR_ALIGN[version];
  for (let i = 0; i < apos.length; i++) for (let j = 0; j < apos.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === apos.length - 1) || (i === apos.length - 1 && j === 0)) continue;
    const cr = apos[i], cc = apos[j];
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
      setFn(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  }

  const drawFormat = (mask) => {
    const data = (0b01 << 3) | mask; // ECC level L = 01
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) setFn(i, 8, (bits >>> i) & 1);
    setFn(7, 8, (bits >>> 6) & 1);
    setFn(8, 8, (bits >>> 7) & 1);
    setFn(8, 7, (bits >>> 8) & 1);
    for (let i = 9; i < 15; i++) setFn(8, 14 - i, (bits >>> i) & 1);
    for (let i = 0; i < 8; i++) setFn(8, size - 1 - i, (bits >>> i) & 1);
    for (let i = 8; i < 15; i++) setFn(size - 15 + i, 8, (bits >>> i) & 1);
    setFn(size - 8, 8, true); // dark module
  };
  drawFormat(0);

  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = (bits >>> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(b, a, bit);
      setFn(a, b, bit);
    }
  }

  // Place data bits in zigzag columns, MSB-first.
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFn[r][c]) continue;
        if (bitIdx < codewords.length * 8) {
          modules[r][c] = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx++;
        } else {
          modules[r][c] = false;
        }
      }
    }
  }

  const score = (m) => {
    let p = 0;
    // Rule 1: runs of 5+
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c <= size; c++) {
        if (c < size && m[r][c] === m[r][c - 1]) run++;
        else { if (run >= 5) p += 3 + (run - 5); run = 1; }
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r <= size; r++) {
        if (r < size && m[r][c] === m[r - 1][c]) run++;
        else { if (run >= 5) p += 3 + (run - 5); run = 1; }
      }
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) for (let c = 0; c < size - 1; c++) {
      const v = m[r][c];
      if (m[r][c + 1] === v && m[r + 1][c] === v && m[r + 1][c + 1] === v) p += 3;
    }
    // Rule 3: finder-like patterns
    const pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    const hasPat = (arr, start) => {
      let a = true, b = true;
      for (let k = 0; k < 11; k++) {
        const v = arr[start + k] ? 1 : 0;
        if (v !== pat1[k]) a = false;
        if (v !== pat2[k]) b = false;
      }
      return a || b;
    };
    for (let r = 0; r < size; r++) {
      const row = m[r];
      for (let c = 0; c <= size - 11; c++) if (hasPat(row, c)) p += 40;
    }
    for (let c = 0; c < size; c++) {
      const col = new Array(size);
      for (let r = 0; r < size; r++) col[r] = m[r][c];
      for (let r = 0; r <= size - 11; r++) if (hasPat(col, r)) p += 40;
    }
    // Rule 4: dark ratio
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (m[r][c]) dark++;
    const pct = (dark * 100) / (size * size);
    p += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return p;
  };

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;
  for (let mask = 0; mask < 8; mask++) {
    const cand = modules.map((row, r) => row.map((v, c) => (isFn[r][c] ? v : v !== maskBit(mask, r, c))));
    // format bits affect score minimally; draw placeholder mask format on candidate copy
    const saved = modules.map((row) => row.slice());
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) modules[r][c] = cand[r][c];
    drawFormat(mask);
    const s = score(modules);
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) modules[r][c] = saved[r][c];
    if (s < bestScore) { bestScore = s; bestMask = mask; bestModules = cand; }
  }
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) modules[r][c] = bestModules[r][c];
  drawFormat(bestMask);
  return { size, modules };
}

export function qrSvg(text) {
  const bytes = Buffer.from(String(text ?? ""), "utf8");
  const { size, modules } = qrMatrix(bytes);
  const border = 4;
  const dim = size + border * 2;
  let d = "";
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
    if (modules[r][c]) d += `M${c + border} ${r + border}h1v1h-1z`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${dim}" height="${dim}" fill="#fff"/><path fill="#000" d="${d}"/></svg>`;
}

// ── Rate limiter ────────────────────────────────────────────────────────────
export function createRateLimiter({ now = Date.now, maxFailures = 5, windowMs = 60000 } = {}) {
  const failures = new Map();
  const ts = () => {
    const v = now();
    return typeof v === "number" ? v : new Date(v).getTime();
  };
  function rateLimit(key, ok) {
    const k = String(key ?? "global");
    const t = ts();
    let hits = failures.get(k) || [];
    hits = hits.filter((x) => t - x < windowMs);
    if (ok === false) hits.push(t);
    else if (ok === true) hits = [];
    if (hits.length) failures.set(k, hits);
    else failures.delete(k);
    return hits.length < maxFailures;
  }
  rateLimit.reset = () => failures.clear();
  return rateLimit;
}

// Standalone helper (real clock) kept for callers/tests that want it directly.
export const rateLimit = createRateLimiter();

// ── Mobile state store ──────────────────────────────────────────────────────
const DEFAULT_TTL_MS = 300000;
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
export const DATA = process.env.BOTWS_DATA
  ? path.resolve(process.env.BOTWS_DATA)
  : path.join(ROOT, "data");

function sha256(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function mobileError(message, code, status) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function normalizeCode(code) {
  return String(code ?? "").trim().toUpperCase().replace(/[\s-]+/g, "");
}

function randomCode(len = 8) {
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += PAIR_ALPHABET[bytes[i] % PAIR_ALPHABET.length];
  return out;
}

function defaultState() {
  return { enabled: false, tokens: [], codes: [] };
}

function publicSession(t) {
  return {
    id: t.id,
    label: t.label,
    createdAt: t.createdAt,
    lastUsedAt: t.lastUsedAt,
    expiresAt: t.expiresAt,
  };
}

export function createMobile({ dataDir, now = Date.now, sessionTtlMs = DEFAULT_SESSION_TTL_MS, fetchHandler, noPersistOnCreate = false } = {}) {
  const dir = dataDir || DATA;
  const file = path.join(dir, "mobile.json");
  const limiter = createRateLimiter({ now });
  let state = defaultState();
  let lastTouchPersisted = 0;

  const nowMs = () => {
    const v = now();
    return typeof v === "number" ? v : new Date(v).getTime();
  };

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      state = {
        enabled: !!raw.enabled,
        tokens: Array.isArray(raw.tokens) ? raw.tokens : [],
        codes: Array.isArray(raw.codes) ? raw.codes : [],
      };
    } catch {
      state = defaultState();
    }
    return state;
  }

  function persist() {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort for pre-existing dirs */ }
    const body = JSON.stringify({ enabled: state.enabled, tokens: state.tokens, codes: state.codes }, null, 2) + "\n";
    const tmp = path.join(dir, `.mobile.json.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
  }

  function prune(t = nowMs()) {
    const beforeCodes = state.codes.length;
    const beforeTokens = state.tokens.length;
    state.codes = state.codes.filter((c) => Date.parse(c.expiresAt) > t);
    state.tokens = state.tokens.filter((s) => Date.parse(s.expiresAt) > t);
    return beforeCodes !== state.codes.length || beforeTokens !== state.tokens.length;
  }

  load();
  if (!noPersistOnCreate && !fs.existsSync(file)) {
    try { persist(); } catch { /* directory may not be writable yet; first mutation persists */ }
  }

  const api = {
    get file() { return file; },
    get dataDir() { return dir; },
    qrSvg,
    fetchHandler: fetchHandler || null,

    enabled() {
      return !!state.enabled;
    },

    setEnabled(value) {
      state.enabled = !!value;
      if (!state.enabled) state.codes = [];
      prune();
      persist();
      return state.enabled;
    },

    pair({ label = "Mobile device", ttlMs = DEFAULT_TTL_MS, baseUrl = "" } = {}) {
      if (!state.enabled) throw mobileError("Mobile access is disabled", "DISABLED", 403);
      const t = nowMs();
      prune(t);
      const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : DEFAULT_TTL_MS;
      let code = randomCode(8);
      for (let i = 0; i < 10 && state.codes.some((c) => c.codeHash === sha256(code)); i++) code = randomCode(8);
      const expiresAt = iso(t + ttl);
      const rec = { codeHash: sha256(code), label: String(label || "Mobile device"), createdAt: iso(t), expiresAt };
      state.codes.push(rec);
      if (state.codes.length > 32) state.codes = state.codes.slice(-32);
      const base = String(baseUrl || "").replace(/\/+$/, "");
      const url = `${base}/m/#pair=${encodeURIComponent(code)}`;
      persist();
      return { code, token: code, url, expiresAt, qrSvg: qrSvg(url) };
    },

    exchange(code, key = "global") {
      if (!state.enabled) throw mobileError("Mobile access is disabled", "DISABLED", 403);
      if (!limiter(key)) throw mobileError("Too many attempts; try again later", "RATE_LIMITED", 429);
      const t = nowMs();
      const norm = normalizeCode(code);
      const hash = sha256(norm);
      const idx = norm ? state.codes.findIndex((c) => c.codeHash === hash) : -1;
      if (idx === -1) {
        limiter(key, false);
        if (prune(t)) persist();
        throw mobileError("Invalid or expired pairing code", "INVALID_CODE", 400);
      }
      const [rec] = state.codes.splice(idx, 1);
      if (Date.parse(rec.expiresAt) <= t) {
        limiter(key, false);
        prune(t);
        persist();
        throw mobileError("Pairing code expired", "EXPIRED", 400);
      }
      prune(t);
      const sessionToken = `mob_${crypto.randomBytes(24).toString("base64url")}`;
      const tokenId = `tok_${crypto.randomBytes(8).toString("hex")}`;
      const session = {
        id: tokenId,
        label: rec.label || "Mobile device",
        tokenHash: sha256(sessionToken),
        createdAt: iso(t),
        lastUsedAt: iso(t),
        expiresAt: iso(t + sessionTtlMs),
      };
      state.tokens.push(session);
      limiter(key, true);
      persist();
      return { sessionToken, expiresAt: session.expiresAt, tokenId };
    },

    verify(sessionToken) {
      if (!state.enabled) return null;
      if (!sessionToken || typeof sessionToken !== "string") return null;
      const t = nowMs();
      const hash = sha256(sessionToken);
      const idx = state.tokens.findIndex((s) => s.tokenHash === hash);
      if (idx === -1) return null;
      const rec = state.tokens[idx];
      if (Date.parse(rec.expiresAt) <= t) {
        state.tokens.splice(idx, 1);
        persist();
        return null;
      }
      rec.lastUsedAt = iso(t);
      // Keep lastUsedAt fresh in memory, but do not rewrite mobile.json on
      // every authenticated request; flush at most once per minute (any other
      // mutation persists the latest value immediately).
      if (!lastTouchPersisted || t - lastTouchPersisted >= 60000) {
        lastTouchPersisted = t;
        persist();
      }
      return publicSession(rec);
    },

    revoke(id) {
      const idx = state.tokens.findIndex((s) => s.id === id);
      if (idx === -1) return false;
      state.tokens.splice(idx, 1);
      persist();
      return true;
    },

    revokeAll() {
      const n = state.tokens.length;
      state.tokens = [];
      persist();
      return n;
    },

    sessions() {
      const changed = prune();
      if (changed) persist();
      return state.tokens.map(publicSession);
    },

    activePairing() {
      const changed = prune();
      if (changed) persist();
      return state.codes.map((c) => ({ label: c.label, createdAt: c.createdAt, expiresAt: c.expiresAt }));
    },

    rateLimit(key, ok) {
      return limiter(key, ok);
    },

    reset() {
      state = defaultState();
      limiter.reset();
      persist();
      return api;
    },
  };
  return api;
}

const singleton = createMobile({ dataDir: DATA, noPersistOnCreate: true });
export const mobile = singleton;
export const enabled = () => singleton.enabled();
export const setEnabled = (v) => singleton.setEnabled(v);
export const pair = (opts) => singleton.pair(opts);
export const exchange = (code, key) => singleton.exchange(code, key);
export const verify = (token) => singleton.verify(token);
export const revoke = (id) => singleton.revoke(id);
export const revokeAll = () => singleton.revokeAll();
export const sessions = () => singleton.sessions();
export const activePairing = () => singleton.activePairing();
export const reset = () => singleton.reset();
export default singleton;
