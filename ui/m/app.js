// Bot Workstation mobile PWA (no build step, no external assets).
const TOKEN_KEY = "bw_mobile_token";
const EXP_KEY = "bw_mobile_expires";
const PENDING_KEY = "bw_mobile_pending";
const SERVER_KEY = "bw_mobile_server";

// Same asset paths whether the shell is served from the desktop core (/m/) or
// bundled inside the Android/iOS app (root). A frozen updatable app shell would
// otherwise pin stale /m/ asset paths after the server moves them.
const ASSET_BASE = location.pathname.startsWith("/m/") ? "/m/" : "/";

// Bundled native shells (Android APK / iOS IPA) and standalone browsers load the
// UI from file:// or http://localhost, where the core is NOT on the same origin.
// Those need an explicit server address; the served PWA at /m/ must not: it is
// same-origin and the pair link already points at the tailnet host.
function needsServerAddress() {
  const h = location.hostname;
  if (location.protocol === "file:") return true;
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") {
    return !location.pathname.startsWith("/m/");
  }
  return false;
}

function normalizeServer(raw) {
  let v = String(raw || "").trim();
  if (!v) return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = `http://${v}`;
  let u;
  try { u = new URL(v); } catch { return ""; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  if (!u.port && !u.pathname.replace(/\/+$/, "")) u.port = "7787";
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

function loadServer() {
  try { return normalizeServer(localStorage.getItem(SERVER_KEY) || ""); } catch { return ""; }
}

function saveServer(origin) {
  try {
    if (origin) localStorage.setItem(SERVER_KEY, origin);
    else localStorage.removeItem(SERVER_KEY);
  } catch {}
}

const root = document.getElementById("root");
const toastEl = document.getElementById("toast");
const modalRoot = document.getElementById("modal-root");

const state = {
  token: localStorage.getItem(TOKEN_KEY) || "",
  expiresAt: localStorage.getItem(EXP_KEY) || "",
  tab: "needs",
  needs: { blocked: [], working: [], unread: [], rooms: [], artifacts: [], badge: 0, count: 0 },
  needsLoaded: false,
  needsLoading: false,
  bots: [],
  botsLoaded: false,
  botsLoading: false,
  botStatus: {},
  chat: { botId: null, conversationId: null, messageId: null, messages: [], loadedKey: null, loading: false, error: null, seq: 0, targetMsg: null },
  pending: loadPending(),
  syncIds: [],
  routines: [],
  server: loadServer(),
  ws: null,
  wsStatus: "offline",
  reconnectAttempt: 0,
  reconnectTimer: null,
  needsTimer: null,
  chatRefreshTimer: null,
  modalUrl: null,
  expiryTimer: null,
  pairing: false,
  artifactLoading: false,
  modalSeq: 0,
};

function $(sel, el = document) { return el.querySelector(sel); }
function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function randomHex(bytes = 8) {
  try {
    const a = new Uint8Array(bytes);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return Array.from({ length: bytes }, () => Math.floor(Math.random() * 256).toString(16).padStart(2, "0")).join("");
  }
}

function loadPending() {
  try {
    const raw = JSON.parse(localStorage.getItem(PENDING_KEY) || "[]");
    const m = new Map();
    if (Array.isArray(raw)) for (const p of raw) if (p && p.id) m.set(p.id, p);
    return m;
  } catch { return new Map(); }
}
function savePending() {
  try {
    const arr = Array.from(state.pending.values()).slice(-100);
    localStorage.setItem(PENDING_KEY, JSON.stringify(arr));
  } catch {}
}

function toast(msg, isErr = false) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.className = isErr ? "err" : "";
  toastEl.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { toastEl.hidden = true; }, isErr ? 4200 : 2400);
}

async function parseJson(res) {
  const text = await res.text().catch(() => "");
  if (!text) return null;
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

// Relative paths stay relative (served PWA, same origin). Bundled shells set
// state.server, and every absolute /api/… path is then rewritten onto it.
function withServer(path) {
  const p = String(path || "");
  if (!state.server || !p.startsWith("/")) return p;
  return state.server + p;
}

async function api(path, { method = "GET", body, auth = true } = {}) {
  const headers = {};
  if (auth && state.token) headers.Authorization = `Bearer ${state.token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(withServer(path), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    const err = new Error("Network error");
    err.network = true;
    throw err;
  }
  const data = await parseJson(res);
  if (auth && res.status === 401) {
    logout("Session expired. Pair again.");
    const err = new Error("Unauthorized");
    err.status = 401;
    throw err;
  }
  if (!res.ok) {
    const err = new Error(data?.error || data?.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.code;
    throw err;
  }
  return data;
}

async function mobilePost(primary, fallback, body) {
  try {
    return await api(primary, { method: "POST", body });
  } catch (err) {
    if (err.status === 404 || err.status === 405 || err.status === 501) {
      return api(fallback, { method: "POST", body });
    }
    throw err;
  }
}

function assetUrl(rel) {
  return ASSET_BASE + String(rel || "").replace(/^\/+/, "");
}

function saveToken(token, expiresAt) {
  state.token = token || "";
  state.expiresAt = expiresAt || "";
  try {
    if (state.token) localStorage.setItem(TOKEN_KEY, state.token); else localStorage.removeItem(TOKEN_KEY);
    if (state.expiresAt) localStorage.setItem(EXP_KEY, state.expiresAt); else localStorage.removeItem(EXP_KEY);
  } catch {}
}

function logout(message) {
  if (state.ws) {
    const ws = state.ws;
    state.ws = null;
    try { ws.onclose = null; ws.onmessage = null; ws.close(); } catch {}
  }
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  clearTimeout(state.expiryTimer);
  state.expiryTimer = null;
  state.reconnectAttempt = 0;
  saveToken("", "");
  state.wsStatus = "offline";
  state.chat = { botId: null, conversationId: null, messageId: null, messages: [], loadedKey: null, loading: false, error: null, seq: 0, targetMsg: null };
  showPairing({ error: message || "" });
}

function scheduleExpiryTimer() {
  clearTimeout(state.expiryTimer);
  state.expiryTimer = null;
  if (!state.token || !state.expiresAt) return;
  const exp = Date.parse(state.expiresAt);
  if (!Number.isFinite(exp)) return;
  const ms = exp - Date.now();
  if (ms <= 0) {
    logout("Session expired. Pair again.");
    return;
  }
  if (ms > 2_000_000_000) return;
  state.expiryTimer = setTimeout(() => {
    if (state.token) logout("Session expired. Pair again.");
  }, ms + 50);
}

function registerSW() {
  // Only the served PWA may use a service worker. A bundled shell that never
  // updates would otherwise freeze the phone on the first installed app.js.
  if (!("serviceWorker" in navigator)) return;
  if (location.protocol === "file:") return;
  if (state.server && state.server !== location.origin) return;
  const run = () => navigator.serviceWorker.register("/sw.js").catch(() => {});
  if (document.readyState === "complete") run();
  else window.addEventListener("load", run, { once: true });
}

// ── pairing ─────────────────────────────────────────────────
function readPairCode() {
  let code = "";
  try {
    const h = new URLSearchParams(location.hash.replace(/^#/, ""));
    code = h.get("pair") || h.get("code") || "";
  } catch {}
  if (!code) {
    try {
      const q = new URLSearchParams(location.search);
      code = q.get("pair") || q.get("code") || "";
    } catch {}
  }
  if (code) {
    try {
      const u = new URL(location.href);
      u.hash = "";
      u.searchParams.delete("pair");
      u.searchParams.delete("code");
      history.replaceState(null, "", u.pathname + u.search + u.hash);
    } catch {
      try { history.replaceState(null, "", location.pathname); } catch {}
    }
  }
  return code.trim();
}

function showPairing({ code = "", error = "", busy = false } = {}) {
  const status = busy ? "Pairing…" : error || "Enter the one-time code shown on your desktop.";
  const needServer = needsServerAddress();
  root.innerHTML = `<div class="pair-screen">
    <div class="pair-card">
      <img class="pair-logo" src="${assetUrl("icon.svg")}" alt="">
      <h1 class="pair-title">Bot Workstation</h1>
      <p class="pair-sub">Pair this device to see needs-you items, approvals, and chats.</p>
      <form id="pair-form" class="pair-form" autocomplete="off">
        ${needServer ? `<label class="field-label" for="pair-server">Desktop address</label>
        <input id="pair-server" class="code-input" name="server" type="url" inputmode="url"
          autocomplete="url" autocapitalize="none" spellcheck="false" placeholder="100.72.155.65:7787"
          aria-label="Desktop address (Tailscale IP or hostname)" value="${esc(state.server || "")}" ${busy ? "disabled" : ""}>` : ""}
        <label class="field-label" for="pair-code">Pairing code</label>
        <input id="pair-code" class="code-input" name="code" type="text" inputmode="text"
          autocomplete="one-time-code" autocapitalize="characters" spellcheck="false"
          aria-label="Pairing code" placeholder="ABCD2345" value="${esc(code)}" ${busy ? "disabled" : ""}>
        <button type="submit" class="btn btn-primary btn-wide" id="pair-submit" aria-label="Pair device" ${busy ? "disabled" : ""}>
          ${busy ? '<span class="dot-spin"></span> Pairing…' : "Pair device"}
        </button>
        <div id="pair-status" class="pair-status ${error ? "err" : ""}" role="status" aria-live="polite">${esc(status)}</div>
      </form>
      <p class="pair-hint">Open Settings → Mobile access on the desktop app to enable mobile access and generate a code or QR link.${needServer ? " The desktop address is the Tailscale IP shown in that same panel (port 7787 by default)." : ""}</p>
    </div>
  </div>`;
  if (!busy) {
    const input = $("#pair-code");
    if (input && !code) setTimeout(() => input.focus(), 30);
  }
}

async function attemptPair(code, serverInput) {
  const cleaned = String(code || "").trim();
  if (!cleaned || state.pairing) return;
  state.pairing = true;
  const current = $("#pair-code")?.value || cleaned;
  if (needsServerAddress()) {
    const raw = serverInput !== undefined ? serverInput : ($("#pair-server")?.value || "");
    const origin = normalizeServer(raw);
    if (!origin) {
      state.pairing = false;
      showPairing({ code: current, error: "Enter the desktop address from Settings → Mobile access, e.g. 100.72.155.65:7787" });
      return;
    }
    state.server = origin;
    saveServer(origin);
  } else {
    state.server = "";
    saveServer("");
  }
  showPairing({ code: current, busy: true });
  try {
    const res = await fetch(withServer("/api/m/exchange"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: cleaned.toUpperCase().replace(/[\s-]+/g, "") }),
    });
    const data = await parseJson(res);
    if (!res.ok) {
      const err = new Error(data?.error || data?.message || (res.status === 429 ? "Too many attempts. Wait a minute and try again." : `Pairing failed (${res.status})`));
      err.status = res.status;
      throw err;
    }
    const token = data?.sessionToken || data?.token;
    if (!token) throw new Error("Server did not return a session token");
    saveToken(token, data?.expiresAt || "");
    state.pairing = false;
    showApp();
    scheduleExpiryTimer();
    await Promise.all([loadBots(), loadNeeds()]);
    connectWs();
  } catch (err) {
    state.pairing = false;
    const msg = err.status === 429 ? "Too many attempts. Wait a minute and try again." : (err.message || "Pairing failed");
    showPairing({ code: cleaned, error: msg });
  }
}

// ── app shell ───────────────────────────────────────────────
const ICONS = {
  needs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 3 7.5v5c0 5 3.8 8 9 9.5 5.2-1.5 9-4.5 9-9.5v-5L12 3Z"/><path d="M12 8v5"/><circle cx="12" cy="16.5" r=".6" fill="currentColor"/></svg>',
  bots: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="7" width="16" height="12" rx="4"/><path d="M12 3v4M9 12.5h.01M15 12.5h.01M9.5 16h5"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5.5h16v11H9l-5 4v-15Z"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12 20 4l-4 16-4-7-8-1Z"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>',
};

function showApp() {
  root.innerHTML = `<div class="app">
    <header class="topbar">
      <div class="topbar-brand">
        <img class="topbar-logo" src="${assetUrl("icon.svg")}" alt="">
        <span class="topbar-title">Bot Workstation</span>
      </div>
      <span id="conn-pill" class="conn offline" role="status" aria-live="polite"><span class="conn-dot"></span><span id="conn-text">Offline</span></span>
      <button class="icon-btn" data-action="refresh" aria-label="Refresh" title="Refresh">${ICONS.refresh}</button>
    </header>
    <main id="view" class="view" tabindex="-1"></main>
    <nav class="tabbar" aria-label="Primary">
      <button type="button" class="tab-btn" role="tab" data-tab="needs" aria-selected="false" aria-label="Needs you">${ICONS.needs}<span>Needs</span><span class="tab-badge zero" id="needs-badge">0</span></button>
      <button type="button" class="tab-btn" role="tab" data-tab="bots" aria-selected="false" aria-label="Bots">${ICONS.bots}<span>Bots</span></button>
      <button type="button" class="tab-btn" role="tab" data-tab="chat" aria-selected="false" aria-label="Chat">${ICONS.chat}<span>Chat</span></button>
    </nav>
  </div>`;
  setConn(state.wsStatus);
  updateTabbar();
  renderCurrentTab();
}

function setConn(status) {
  state.wsStatus = status;
  const pill = $("#conn-pill");
  const text = $("#conn-text");
  if (!pill || !text) return;
  const label = status === "live" ? "Live" : status === "connecting" ? "Connecting…" : status === "reconnecting" ? "Reconnecting…" : "Offline";
  pill.className = `conn ${status === "live" ? "live" : status === "offline" ? "offline" : "reconnecting"}`;
  text.textContent = label;
}

function updateTabbar() {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    const active = btn.dataset.tab === state.tab;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  updateBadge();
}

function needsCounts() {
  const n = state.needs || {};
  const blocked = Array.isArray(n.blocked) ? n.blocked.length : 0;
  const working = Array.isArray(n.working) ? n.working.length : 0;
  const unread = Array.isArray(n.unread) ? n.unread.length : 0;
  const computed = blocked + working + unread;
  const badge = Number.isFinite(Number(n.badge)) ? Number(n.badge) : Number.isFinite(Number(n.count)) ? Number(n.count) : computed;
  return { blocked, working, unread, badge: Math.max(0, badge), total: computed };
}

function updateBadge() {
  const el = $("#needs-badge");
  if (!el) return;
  const { badge } = needsCounts();
  el.textContent = badge > 99 ? "99+" : String(badge);
  el.classList.toggle("zero", badge === 0);
  el.setAttribute("aria-label", badge === 0 ? "No items need attention" : `${badge} items need attention`);
}

function switchTab(tab) {
  state.tab = tab;
  updateTabbar();
  renderCurrentTab();
}

function renderCurrentTab() {
  if (!state.token) return;
  if (state.tab === "needs") {
    renderNeeds();
    if (!state.needsLoaded && !state.needsLoading) loadNeeds();
  } else if (state.tab === "bots") {
    renderBots();
    if (!state.botsLoaded && !state.botsLoading) loadBots();
  } else if (state.tab === "chat") {
    if (!state.chat.botId) {
      renderChatPicker();
      if (!state.botsLoaded && !state.botsLoading) loadBots();
    } else {
      renderChatView();
      const key = `${state.chat.botId}|${state.chat.conversationId || ""}`;
      if (state.chat.loadedKey !== key && !state.chat.loading) loadMessages(state.chat.botId, state.chat.conversationId);
    }
  }
}

function normalizeNeeds(raw) {
  const n = raw && typeof raw === "object" ? (raw.needs || raw) : {};
  const arr = (v) => (Array.isArray(v) ? v : []);
  const out = {
    blocked: arr(n.blocked), working: arr(n.working), unread: arr(n.unread),
    rooms: arr(n.rooms), artifacts: arr(n.artifacts),
    badge: Number.isFinite(Number(n.badge)) ? Number(n.badge) : undefined,
    count: Number.isFinite(Number(n.count)) ? Number(n.count) : undefined,
  };
  if (out.badge === undefined) out.badge = out.blocked.length + out.working.length + out.unread.length;
  if (out.count === undefined) out.count = out.badge;
  return out;
}

// ── formatting helpers ─────────────────────────────────────
function fmtRel(v) {
  if (!v) return "";
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return String(v).slice(0, 16);
  const diff = Date.now() - t;
  if (diff < 45000) return "now";
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h`;
  if (diff < 7 * 86400000) return `${Math.floor(diff / 86400000)}d`;
  return new Date(t).toLocaleDateString([], { month: "short", day: "numeric" });
}
function fmtTime(v) {
  if (!v) return "";
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
}
function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return "";
  if (v < 1024) return `${v} B`;
  if (v < 1048576) return `${(v / 1024).toFixed(v < 10240 ? 1 : 0)} KB`;
  return `${(v / 1048576).toFixed(1)} MB`;
}
function botById(id) { return state.bots.find((b) => String(b.id) === String(id)) || null; }
function botName(botId, fallback = "Bot") {
  const b = botById(botId);
  return b?.name || b?.title || fallback || String(botId || "Bot");
}
function botConv(bot) {
  return bot?.conversationId || bot?.conversation || bot?.currentConversation || null;
}
function todayConv() {
  return `c_${new Date().toISOString().slice(0, 10)}`;
}
function statusClass(status) {
  const s = String(status || "idle").toLowerCase();
  if (s.includes("error") || s.includes("fail")) return "err";
  if (s === "idle" || s === "ready" || s === "ok") return "ok";
  return "busy";
}

// ── Needs tab ───────────────────────────────────────────────
function renderNeeds() {
  const view = $("#view");
  if (!view) return;
  view.className = "view";
  if (!state.needsLoaded) {
    view.innerHTML = `<div class="empty"><span class="dot-spin"></span><strong>Loading needs…</strong></div>`;
    return;
  }
  const n = normalizeNeeds(state.needs);
  state.needs = n;
  const sections = [];

  if (n.blocked.length) {
    sections.push(`<section class="section" aria-label="Blocked">
      <div class="section-head"><h2 class="section-title">Blocked <span class="section-count danger">${n.blocked.length}</span></h2></div>
      <div class="card-list">${n.blocked.map(renderBlockedCard).join("")}</div>
    </section>`);
  }
  if (n.working.length) {
    sections.push(`<section class="section" aria-label="Working now">
      <div class="section-head"><h2 class="section-title">Working now <span class="section-count">${n.working.length}</span></h2></div>
      <div class="card-list">${n.working.map(renderWorkingCard).join("")}</div>
    </section>`);
  }
  if (n.unread.length) {
    sections.push(`<section class="section" aria-label="Unread replies">
      <div class="section-head"><h2 class="section-title">Unread <span class="section-count accent">${n.unread.length}</span></h2></div>
      <div class="card-list">${n.unread.map(renderUnreadCard).join("")}</div>
    </section>`);
  }
  if (!n.blocked.length && !n.working.length && !n.unread.length) {
    sections.push(`<div class="empty">
      <span class="empty-icon" aria-hidden="true">✓</span>
      <strong>You're all caught up</strong>
      <span>Nothing needs your attention right now. Pull refresh to check again.</span>
    </div>`);
  }
  if (n.rooms.length) {
    sections.push(`<section class="section" aria-label="Rooms and goals">
      <div class="section-head"><h2 class="section-title">Rooms &amp; goals <span class="section-count">${n.rooms.length}</span></h2></div>
      <div class="room-strip">${n.rooms.map(renderRoomCard).join("")}</div>
    </section>`);
  }
  if (n.artifacts.length) {
    sections.push(`<section class="section" aria-label="Artifacts">
      <div class="section-head"><h2 class="section-title">Artifacts <span class="section-count">${n.artifacts.length}</span></h2></div>
      <div class="card-list artifact-list">${n.artifacts.map(renderArtifactCard).join("")}</div>
    </section>`);
  }

  view.innerHTML = `<div class="view-head"><h1>Needs you</h1><span>Live across all bots</span></div>` + sections.join("");
}

function renderBlockedCard(b) {
  const kind = b.kind || "blocked";
  const id = esc(b.id || "");
  const name = esc(b.botName || botName(b.botId, b.botId || "Bot"));
  const at = esc(fmtRel(b.at || b.createdAt || b.failedAt));
  if (kind === "approval") {
    const title = esc(b.title || "Approval requested");
    const detail = b.detail ? `<div class="card-body clamp">${esc(b.detail)}</div>` : "";
    const exp = b.expiresAt ? `<div class="card-sub">expires ${esc(fmtRel(b.expiresAt))}</div>` : "";
    return `<div class="card approval" data-approval-id="${id}">
      <div class="card-top"><span class="card-title"><span class="name-text">${title}</span><span class="kind-tag warn">Approval</span></span><span class="card-meta">${at}</span></div>
      <div class="card-sub">${name}</div>${detail}${exp}
      <div class="card-actions">
        <button type="button" class="btn btn-primary btn-sm" data-action="decide-approval" data-id="${id}" data-decision="allow" aria-label="Allow ${title}">Allow</button>
        <button type="button" class="btn btn-danger btn-sm" data-action="decide-approval" data-id="${id}" data-decision="deny" aria-label="Deny ${title}">Deny</button>
      </div>
    </div>`;
  }
  if (kind === "routine-failed") {
    const rname = esc(b.name || "Routine");
    const summary = b.summary ? `<div class="card-body clamp">${esc(b.summary)}</div>` : "";
    return `<div class="card blocked">
      <div class="card-top"><span class="card-title"><span class="name-text">${rname}</span><span class="kind-tag danger">Routine failed</span></span><span class="card-meta">${at}</span></div>
      <div class="card-sub">${name}</div>${summary}
      ${b.botId ? `<div class="card-actions"><button type="button" class="btn btn-ghost btn-sm" data-action="open-chat" data-bot-id="${esc(b.botId)}">Open chat</button></div>` : ""}
    </div>`;
  }
  const text = esc(b.text || "");
  const stopped = b.error === "stopped";
  const error = stopped ? "Stopped before a reply was sent" : esc(b.error || "Delivery failed");
  return `<div class="card blocked">
    <div class="card-top"><span class="card-title"><span class="name-text">${name}</span><span class="kind-tag ${stopped ? "warn" : "danger"}">${stopped ? "Stopped" : "Failed"}</span></span><span class="card-meta">${at}</span></div>
    ${text ? `<div class="card-quote">${text}</div>` : ""}
    <div class="card-error${stopped ? " warn" : ""}">${error}</div>
    <div class="card-actions">
      <button type="button" class="btn btn-primary btn-sm" data-action="retry-delivery" data-id="${id}" data-bot-id="${esc(b.botId || "")}" data-conversation-id="${esc(b.conversationId || "")}" aria-label="Retry delivery">Retry</button>
      <button type="button" class="btn btn-ghost btn-sm" data-action="dismiss-delivery" data-id="${id}" data-bot-id="${esc(b.botId || "")}" aria-label="Dismiss failed delivery">Dismiss</button>
    </div>
  </div>`;
}

function renderWorkingCard(w) {
  const botId = esc(w.botId || "");
  const name = esc(w.botName || botName(w.botId, w.botId || "Bot"));
  const activity = esc(w.activity || "Working…");
  const started = esc(fmtRel(w.startedAt || w.at));
  return `<div class="card working">
    <div class="card-top"><span class="card-title"><span class="name-text">${name}</span><span class="kind-tag accent">Working</span></span><span class="card-meta">${started}</span></div>
    <div class="card-body">${activity}</div>
    <div class="card-actions">
      <button type="button" class="btn btn-danger btn-sm" data-action="stop-bot" data-bot-id="${botId}" aria-label="Stop ${name}">Stop</button>
    </div>
  </div>`;
}

function renderUnreadCard(u) {
  const name = esc(u.botName || botName(u.botId, u.botId || "Bot"));
  const text = esc(u.text || "");
  const at = esc(fmtRel(u.at || u.createdAt));
  return `<button type="button" class="card clickable unread" data-action="open-unread" data-bot-id="${esc(u.botId || "")}" data-conversation-id="${esc(u.conversationId || "")}" data-message-id="${esc(u.messageId || u.id || "")}" aria-label="Open unread reply from ${name}">
    <span class="card-top"><span class="card-title"><span class="name-text">${name}</span><span class="kind-tag accent">Unread</span></span><span class="card-meta">${at}</span></span>
    <span class="card-body clamp">${text || "New reply"}</span>
  </button>`;
}

function renderRoomCard(r) {
  const tasks = Array.isArray(r.tasks) ? r.tasks : [];
  return `<div class="room-card">
    <div class="room-name">${esc(r.name || "Room")}</div>
    ${r.goal ? `<div class="room-goal">${esc(r.goal)}</div>` : ""}
    <div class="room-tasks">${tasks.map((t) => {
      const status = t.status || "idle";
      return `<button type="button" class="room-task" data-action="open-chat" data-bot-id="${esc(t.botId || "")}" data-conversation-id="${esc(t.conversationId || "")}" aria-label="Open chat with ${esc(t.botName || botName(t.botId))}">
        <span class="task-name">${esc(t.botName || botName(t.botId, t.botId || "Bot"))}</span>
        <span class="task-status"><span class="status-dot ${statusClass(status)}"></span>${esc(status)}</span>
      </button>`;
    }).join("")}</div>
  </div>`;
}

function artifactGlyph(a) {
  const raw = String(a?.name || a?.relPath || "").toLowerCase();
  const ext = raw.includes(".") ? raw.split(".").pop() : "";
  return ext ? ext.slice(0, 4).toUpperCase() : "FILE";
}

function renderArtifactCard(a) {
  const name = esc(a.name || a.relPath || "Artifact");
  const bot = esc(a.botName || botName(a.botId, a.botId || "Bot"));
  const size = fmtBytes(a.size);
  const kind = a.kind === "attachment" ? "attachment" : "workspace";
  return `<button type="button" class="card clickable artifact-card" data-action="open-artifact" data-bot-id="${esc(a.botId || "")}" data-rel-path="${esc(a.relPath || a.path || "")}" data-name="${name}" data-url="${esc(a.url || "")}" aria-label="Open artifact ${name}">
    <span class="artifact-icon" aria-hidden="true">${esc(artifactGlyph(a))}</span>
    <span class="artifact-meta"><span class="artifact-name">${name}</span><span class="artifact-sub">${bot}${size ? ` · ${esc(size)}` : ""}</span></span>
    <span class="chev" aria-hidden="true">›</span>
  </button>`;
}

// ── Bots tab ────────────────────────────────────────────────
function renderBots() {
  const view = $("#view");
  if (!view) return;
  view.className = "view";
  const bots = Array.isArray(state.bots) ? state.bots : [];
  const toolbar = `<div class="bots-toolbar"><button type="button" class="btn btn-ghost btn-sm" data-action="refresh-bots" aria-label="Refresh bots">Refresh</button></div>`;
  if (!state.botsLoaded) {
    view.innerHTML = toolbar + `<div class="empty"><span class="dot-spin"></span><strong>Loading bots…</strong></div>`;
    return;
  }
  if (!bots.length) {
    view.innerHTML = toolbar + `<div class="empty"><span class="empty-icon" aria-hidden="true">◇</span><strong>No bots yet</strong><span>Add a bot on the desktop app to see it here.</span></div>`;
    return;
  }
  view.innerHTML = toolbar + `<div class="card-list">${bots.map((b) => {
    const id = esc(b.id || "");
    const name = esc(b.name || b.title || b.id || "Bot");
    const initial = esc((b.name || b.title || b.id || "?").trim().slice(0, 1).toUpperCase() || "?");
    const status = state.botStatus[b.id] || b.status || "idle";
    const preview = esc(b.lastMessage || b.lastReply || b.lastMessageText || "No messages yet");
    const at = b.lastMessageAt || b.updatedAt ? `<span class="card-meta">${esc(fmtRel(b.lastMessageAt || b.updatedAt))}</span>` : "";
    return `<button type="button" class="card clickable bot-card" data-action="open-chat" data-bot-id="${id}" aria-label="Chat with ${name}">
      <span class="bot-avatar" aria-hidden="true">${initial}</span>
      <span class="bot-info">
        <span class="bot-name-row"><span class="bot-name">${name}</span><span class="bot-status ${status === "idle" ? "" : "busy"}">${esc(status)}</span>${at}</span>
        <span class="bot-preview">${preview}</span>
      </span>
      <span class="bot-chev" aria-hidden="true">›</span>
    </button>`;
  }).join("")}</div>`;
}

// ── Chat tab ────────────────────────────────────────────────
function msgText(m) {
  const v = m.text ?? m.content ?? m.message ?? m.body;
  if (v == null) return "";
  if (typeof v === "string") return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}
function msgRole(m) { return String(m.role ?? m.author ?? m.from ?? m.sender ?? "").toLowerCase(); }
function isUserMsg(m) {
  const r = msgRole(m);
  return r === "user" || r === "me" || r === "you" || m.mine === true || m.direction === "out" || m.outgoing === true;
}
function msgAt(m) { return m.at || m.createdAt || m.ts || m.time || m.timestamp || null; }
function msgId(m) {
  return String(m.id ?? m.messageId ?? `${msgRole(m)}|${msgAt(m) || ""}|${msgText(m).slice(0, 32)}`);
}
function normalizeMessages(data) {
  let arr = [];
  if (Array.isArray(data)) arr = data;
  else if (data && typeof data === "object") {
    for (const k of ["messages", "items"]) {
      if (Array.isArray(data[k])) { arr = data[k]; break; }
    }
  }
  const out = [];
  const seen = new Set();
  for (const m of arr) {
    if (!m || typeof m !== "object") continue;
    const id = msgId(m);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(m);
  }
  return out;
}

function renderChatPicker() {
  const view = $("#view");
  if (!view) return;
  view.className = "view";
  const bots = Array.isArray(state.bots) ? state.bots : [];
  if (!state.botsLoaded) {
    view.innerHTML = `<div class="empty"><span class="dot-spin"></span><strong>Loading bots…</strong></div>`;
    return;
  }
  if (!bots.length) {
    view.innerHTML = `<div class="empty"><span class="empty-icon" aria-hidden="true">◇</span><strong>No bots to chat with</strong><span>Add a bot on the desktop app first.</span></div>`;
    return;
  }
  view.innerHTML = `<div class="section-head"><h2 class="section-title">Choose a bot</h2></div>
    <div class="card-list">${bots.map((b) => {
      const id = esc(b.id || "");
      const name = esc(b.name || b.title || b.id || "Bot");
      const initial = esc((b.name || b.title || b.id || "?").trim().slice(0, 1).toUpperCase() || "?");
      const status = state.botStatus[b.id] || b.status || "idle";
      const preview = esc(b.lastMessage || b.lastReply || "Tap to open chat");
      return `<button type="button" class="card clickable bot-card" data-action="open-chat" data-bot-id="${id}" aria-label="Chat with ${name}">
        <span class="bot-avatar" aria-hidden="true">${initial}</span>
        <span class="bot-info"><span class="bot-name-row"><span class="bot-name">${name}</span><span class="bot-status ${status === "idle" ? "" : "busy"}">${esc(status)}</span></span><span class="bot-preview">${preview}</span></span>
        <span class="bot-chev" aria-hidden="true">›</span>
      </button>`;
    }).join("")}</div>`;
}

function renderChatView() {
  const view = $("#view");
  if (!view) return;
  view.className = "view chat-view";
  const botId = state.chat.botId;
  if (!botId) { renderChatPicker(); return; }
  const bot = botById(botId);
  const name = esc(bot?.name || bot?.title || botId);
  const status = state.botStatus[botId] || bot?.status || "idle";
  view.innerHTML = `<div class="chat-head">
      <button type="button" class="icon-btn" data-action="chat-back" aria-label="Back to bots" title="Back">${ICONS.back}</button>
      <div class="chat-head-info">
        <div class="chat-head-name">${name}</div>
        <div class="chat-head-sub" id="chat-bot-status"><span class="status-dot ${statusClass(status)}"></span><span>${esc(status)}</span></div>
      </div>
      <button type="button" class="icon-btn" data-action="stop-bot" data-bot-id="${esc(botId)}" aria-label="Stop bot" title="Stop bot">${ICONS.stop}</button>
    </div>
    <div id="chat-messages" class="chat-messages" aria-live="polite" aria-label="Conversation with ${name}"></div>
    <form id="chat-form" class="composer" autocomplete="off">
      <textarea id="chat-input" rows="1" placeholder="Message ${name}…" aria-label="Message ${name}">${esc(state.chat.draft || "")}</textarea>
      <button type="submit" class="btn btn-primary send-btn" aria-label="Send message" title="Send">${ICONS.send}</button>
    </form>`;
  const input = $("#chat-input");
  if (input && input.value) autoGrow(input);
  renderMessages();
}

function updateChatHeaderStatus() {
  const el = $("#chat-bot-status");
  if (!el || !state.chat.botId) return;
  const bot = botById(state.chat.botId);
  const status = state.botStatus[state.chat.botId] || bot?.status || "idle";
  el.innerHTML = `<span class="status-dot ${statusClass(status)}"></span><span>${esc(status)}</span>`;
}

function renderBubble(m) {
  const id = msgId(m);
  const me = isUserMsg(m);
  const text = esc(msgText(m));
  const time = fmtTime(msgAt(m));
  const target = state.chat.targetMsg && String(state.chat.targetMsg) === id;
  return `<div class="msg-row ${me ? "me" : "bot"}" data-msg-id="${esc(id)}">
    <div class="bubble${target ? " target" : ""}">${text}${time ? `<div class="bubble-meta">${esc(time)}</div>` : ""}</div>
  </div>`;
}

function renderPendingBubble(p) {
  const failed = p.state === "failed";
  const pendingState = p.state === "pending" || p.state === "sending" || !p.state;
  const meta = failed
    ? `Not delivered${p.error ? ` · ${esc(p.error)}` : ""}`
    : pendingState ? `<span class="dot-spin" aria-hidden="true"></span> Sending…` : "Sent";
  return `<div class="msg-row me" data-delivery-id="${esc(p.id)}">
    <div class="bubble ${failed ? "failed" : pendingState ? "pending" : ""}">${esc(p.text)}<div class="bubble-meta">${meta}</div>
      ${failed ? `<div class="chat-retry-row"><button type="button" class="btn btn-ghost btn-sm" data-action="retry-delivery" data-id="${esc(p.id)}" data-bot-id="${esc(p.botId)}" data-conversation-id="${esc(p.conversationId || "")}">Retry</button><button type="button" class="btn btn-ghost btn-sm" data-action="dismiss-delivery" data-id="${esc(p.id)}" data-bot-id="${esc(p.botId)}">Dismiss</button></div>` : ""}
    </div>
  </div>`;
}

function renderMessages() {
  const box = $("#chat-messages");
  if (!box) return;
  const botId = state.chat.botId;
  const msgs = Array.isArray(state.chat.messages) ? state.chat.messages : [];
  const seenDeliveries = new Set(msgs.map((m) => m.deliveryId).filter(Boolean));
  const seenIds = new Set(msgs.map((m) => msgId(m)));
  const pending = Array.from(state.pending.values())
    .filter((p) => String(p.botId) === String(botId)
      && !seenDeliveries.has(p.id) && !seenIds.has(String(p.id))
      && (!state.chat.conversationId || !p.conversationId || String(p.conversationId) === String(state.chat.conversationId)))
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  if (state.chat.loading && !msgs.length && !pending.length) {
    box.innerHTML = `<div class="chat-empty"><span class="dot-spin"></span> Loading conversation…</div>`;
    return;
  }
  if (!msgs.length && !pending.length) {
    const name = esc(botById(botId)?.name || botId || "the bot");
    box.innerHTML = state.chat.error
      ? `<div class="chat-empty">${esc(state.chat.error)}</div>`
      : `<div class="chat-empty">No messages yet. Say hi to ${name}.</div>`;
    return;
  }
  box.innerHTML = msgs.map(renderBubble).join("") + pending.map(renderPendingBubble).join("");
  if (state.chat.targetMsg) {
    const target = Array.from(box.querySelectorAll(".msg-row")).find((el) => el.dataset.msgId === String(state.chat.targetMsg));
    if (target) { target.scrollIntoView({ block: "center" }); state.chat.targetMsg = null; return; }
    state.chat.targetMsg = null;
  }
  box.scrollTop = box.scrollHeight;
}

function autoGrow(el) {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(132, Math.max(44, el.scrollHeight))}px`;
}

function openChat(botId, conversationId = null) {
  if (!botId) return;
  const conv = conversationId || null;
  state.chat = {
    botId, conversationId: conv, messageId: null, messages: [], loadedKey: null,
    loading: true, error: null, seq: state.chat.seq, targetMsg: null, draft: "",
  };
  state.tab = "chat";
  updateTabbar();
  renderChatView();
  loadMessages(botId, conv);
}

async function loadMessages(botId = state.chat.botId, conv = state.chat.conversationId) {
  if (!botId) return;
  const seq = ++state.chat.seq;
  const reqConv = conv || null;
  if (String(state.chat.botId) !== String(botId)) {
    state.chat.botId = botId;
    state.chat.conversationId = reqConv;
    state.chat.messages = [];
    state.chat.loadedKey = null;
  }
  state.chat.loading = true;
  state.chat.error = null;
  renderMessages();
  try {
    const q = reqConv ? `?conversation=${encodeURIComponent(reqConv)}` : "";
    const data = await api(`/api/m/bots/${encodeURIComponent(botId)}/messages${q}`);
    if (seq !== state.chat.seq) return;
    const msgs = normalizeMessages(data);
    const last = msgs[msgs.length - 1];
    const derived = data?.conversationId || data?.conversation || data?.currentConversation
      || last?.conversationId || reqConv || botConv(botById(botId)) || todayConv();
    state.chat.messages = msgs;
    state.chat.conversationId = derived;
    state.chat.loadedKey = `${botId}|${derived}`;
    state.chat.loading = false;
    renderMessages();
  } catch (err) {
    if (seq !== state.chat.seq) return;
    state.chat.loading = false;
    if (err.status === 401) return;
    state.chat.error = err.message || "Could not load messages";
    renderMessages();
    toast(state.chat.error, true);
  }
}

function handleChatSubmit(e) {
  e.preventDefault();
  const input = $("#chat-input");
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  const botId = state.chat.botId;
  if (!botId) return;
  const conversationId = state.chat.conversationId || botConv(botById(botId)) || todayConv();
  state.chat.conversationId = conversationId;
  state.chat.draft = "";
  const id = `dlv_${randomHex(12)}`;
  const p = { id, botId, conversationId, text, createdAt: new Date().toISOString(), state: "pending", error: null };
  state.pending.set(id, p);
  savePending();
  input.value = "";
  autoGrow(input);
  renderMessages();
  sendPending(p);
}

async function sendPending(p) {
  const existing = state.pending.get(p.id) || p;
  existing.state = existing.state === "failed" ? "pending" : existing.state || "pending";
  existing.error = null;
  state.pending.set(p.id, existing);
  savePending();
  if (String(state.chat.botId) === String(p.botId)) renderMessages();
  try {
    const res = await mobilePost("/api/m/send", "/api/send", { id: existing.id, botId: existing.botId, text: existing.text, conversationId: existing.conversationId });
    const d = res?.delivery || res?.record || (res?.id ? res : null);
    if (d) applyDelivery(d);
  } catch (err) {
    if (err.status === 401) return;
    const cur = state.pending.get(p.id);
    if (!cur) return;
    if (err.status && err.status >= 400 && err.status < 500) {
      cur.state = "failed";
      cur.error = err.message; savePending();
      if (String(state.chat.botId) === String(p.botId)) renderMessages();
    } else {
      cur.error = err.message;
      savePending();
      if (String(state.chat.botId) === String(p.botId)) renderMessages();
    }
    toast(err.message || "Send failed", true);
    if (String(state.chat.botId) === String(p.botId)) scheduleNeedsRefresh(600);
  }
}

function scheduleChatRefresh() {
  clearTimeout(state.chatRefreshTimer);
  state.chatRefreshTimer = setTimeout(() => {
    if (state.token && state.tab === "chat" && state.chat.botId && !state.chat.loading) {
      loadMessages(state.chat.botId, state.chat.conversationId);
    }
  }, 550);
}

// ── data loaders ────────────────────────────────────────────
async function loadNeeds() {
  if (state.needsLoading || !state.token) return;
  state.needsLoading = true;
  try {
    const data = await api("/api/m/needs");
    state.needs = normalizeNeeds(data);
    state.needsLoaded = true;
    updateBadge();
    if (state.tab === "needs") renderNeeds();
  } catch (err) {
    if (err.status === 401) return;
    if (state.needsLoaded) { if (state.tab === "needs") renderNeeds(); }
    else if (state.tab === "needs") {
      const view = $("#view");
      if (view) view.innerHTML = `<div class="empty"><strong>Could not load needs</strong><span>${esc(err.message || "Try again")}</span><button type="button" class="btn btn-ghost btn-sm" data-action="refresh-bots">Retry</button></div>`;
    }
    if (!err.network) toast(err.message || "Could not load needs", true);
  } finally {
    state.needsLoading = false;
  }
}

function scheduleNeedsRefresh(delay = 500) {
  clearTimeout(state.needsTimer);
  state.needsTimer = setTimeout(() => { state.needsTimer = null; if (state.token) loadNeeds(); }, delay);
}

async function loadBots() {
  if (state.botsLoading || !state.token) return;
  state.botsLoading = true;
  try {
    const data = await api("/api/m/bots");
    state.bots = Array.isArray(data) ? data : (Array.isArray(data?.bots) ? data.bots : Array.isArray(data?.items) ? data.items : []);
    state.botsLoaded = true;
    if (state.tab === "bots") renderBots();
    else if (state.tab === "chat" && !state.chat.botId) renderChatPicker();
    else if (state.tab === "chat" && state.chat.botId) {
      const nameEl = $(".chat-head-name");
      const bot = botById(state.chat.botId);
      if (nameEl && bot) nameEl.textContent = bot.name || bot.title || bot.id || "Bot";
      updateChatHeaderStatus();
    }
  } catch (err) {
    if (err.status === 401) return;
    if (state.tab === "bots") {
      const view = $("#view");
      if (view && !state.botsLoaded) view.innerHTML = `<div class="empty"><strong>Could not load bots</strong><span>${esc(err.message || "Try again")}</span><button type="button" class="btn btn-ghost btn-sm" data-action="refresh-bots">Retry</button></div>`;
    }
    if (!err.network) toast(err.message || "Could not load bots", true);
  } finally {
    state.botsLoading = false;
  }
}

async function refreshAll() {
  if (!state.token) return;
  const jobs = [loadBots(), loadNeeds()];
  if (state.tab === "chat" && state.chat.botId) jobs.push(loadMessages(state.chat.botId, state.chat.conversationId));
  await Promise.all(jobs);
  toast("Refreshed");
}

// ── deliveries / WebSocket ──────────────────────────────────
function resendPending(p) {
  if (!p || !state.pending.has(p.id)) return;
  p.state = "pending";
  p.error = null;
  savePending();
  if (String(state.chat.botId) === String(p.botId)) renderMessages();
  const payload = { id: p.id, botId: p.botId, text: p.text, conversationId: p.conversationId };
  if (wsSend({ kind: "send", ...payload })) return;
  mobilePost("/api/m/send", "/api/send", payload)
    .then((res) => {
      const d = res?.delivery || res?.record || (res?.id ? res : null);
      if (d) applyDelivery(d);
    })
    .catch((err) => {
      if (err.status === 401) return;
      const cur = state.pending.get(p.id);
      if (cur && err.status >= 400 && err.status < 500) { cur.state = "failed"; cur.error = err.message; savePending(); }
      if (String(state.chat.botId) === String(p.botId)) renderMessages();
      scheduleNeedsRefresh(400);
    });
}

function applyDelivery(d) {
  if (!d || !d.id) return;
  const id = String(d.id);
  const existing = state.pending.get(id);
  if (!existing) {
    if (d.state === "failed") scheduleNeedsRefresh(300);
    return;
  }
  if (d.state) existing.state = d.state;
  existing.error = d.error || null;
  if (d.botId && !existing.botId) existing.botId = d.botId;
  if (d.conversationId && !existing.conversationId) existing.conversationId = d.conversationId;
  if (d.state === "replied" || d.state === "dismissed") {
    state.pending.delete(id);
    savePending();
    if (String(state.chat.botId) === String(existing.botId)) { renderMessages(); if (d.state === "replied") scheduleChatRefresh(); }
    scheduleNeedsRefresh(300);
    return;
  }
  if (d.state === "failed") {
    savePending();
    if (String(state.chat.botId) === String(existing.botId)) renderMessages();
    scheduleNeedsRefresh(300);
    return;
  }
  savePending();
  if (String(state.chat.botId) === String(existing.botId)) renderMessages();
}

function handleDeliveryEvent(ev) {
  const d = ev.delivery || ev.record || ev;
  if (!d || !d.id) return;
  // A delivery record for a user message may carry the bot's reply text in some flows.
  const p = state.pending.get(String(d.id));
  if (p) applyDelivery(d);
  else if (d.state === "failed") scheduleNeedsRefresh(250);
  else if (d.state === "replied") {
    scheduleNeedsRefresh(250);
    if (String(state.chat.botId) === String(d.botId)) scheduleChatRefresh();
  }
}

function handleMessageEvent(ev) {
  const m = ev.message || ev.record || ev;
  if (!m || typeof m !== "object") return;
  const botId = ev.botId || m.botId;
  const conv = ev.conversationId || m.conversationId || null;
  const text = msgText(m);
  if (!text) return;
  if (m.id) {
    const p = state.pending.get(String(m.id));
    if (p) { state.pending.delete(String(m.id)); savePending(); }
  }
  if (m.deliveryId) {
    const p = state.pending.get(String(m.deliveryId));
    if (p) { state.pending.delete(String(m.deliveryId)); savePending(); }
  }
  const sameBot = String(state.chat.botId) === String(botId);
  const sameConv = !conv || !state.chat.conversationId || String(conv) === String(state.chat.conversationId);
  if (state.tab === "chat" && sameBot && sameConv) {
    if (state.chat.loading) {
      scheduleChatRefresh();
    } else {
      const id = msgId(m);
      if (!state.chat.messages.some((x) => msgId(x) === id)) {
        state.chat.messages = [...state.chat.messages, m];
      }
      renderMessages();
    }
  }
  scheduleNeedsRefresh(450);
  if (state.tab === "bots") loadBots();
}

function handleStatusEvent(ev) {
  const botId = ev.botId || ev.id;
  if (!botId) return;
  const status = ev.status || ev.state || "idle";
  state.botStatus[botId] = status;
  const b = botById(botId);
  if (b) b.status = status;
  if (state.tab === "bots") renderBots();
  if (state.tab === "chat" && String(state.chat.botId) === String(botId)) updateChatHeaderStatus();
  scheduleNeedsRefresh(500);
}

function applyApprovalEvent(ap) {
  if (!ap || !ap.id) return;
  const n = normalizeNeeds(state.needs);
  const blocked = n.blocked.filter((b) => !(b.kind === "approval" && String(b.id) === String(ap.id)));
  if (ap.state !== "resolved" && ap.state !== "allowed" && ap.state !== "denied" && ap.decision == null) {
    blocked.unshift({
      kind: "approval", id: ap.id, botId: ap.botId, botName: ap.botName || botName(ap.botId, ap.botId || "Bot"),
      title: ap.title || "Approval requested", detail: ap.detail || "", at: ap.at || ap.createdAt || new Date().toISOString(),
      expiresAt: ap.expiresAt || null,
    });
  }
  n.blocked = blocked;
  n.badge = blocked.length + n.working.length + n.unread.length;
  n.count = n.badge;
  state.needs = n;
  state.needsLoaded = true;
  updateBadge();
  if (state.tab === "needs") renderNeeds();
  scheduleNeedsRefresh(700);
}

function resolveApprovalEvent(ev) {
  const id = ev.id || ev.approvalId;
  if (!id) return;
  const n = normalizeNeeds(state.needs);
  n.blocked = n.blocked.filter((b) => !(b.kind === "approval" && String(b.id) === String(id)));
  n.badge = n.blocked.length + n.working.length + n.unread.length;
  n.count = n.badge;
  state.needs = n;
  updateBadge();
  if (state.tab === "needs") renderNeeds();
  scheduleNeedsRefresh(350);
}

function handleWsMessage(ev) {
  const kind = ev.kind || ev.type;
  switch (kind) {
    case "hello":
      if (Array.isArray(ev.bots)) {
        state.bots = ev.bots;
        state.botsLoaded = true;
        if (state.tab === "bots") renderBots();
        else if (state.tab === "chat" && !state.chat.botId) renderChatPicker();
        else if (state.tab === "chat") updateChatHeaderStatus();
      }
      break;
    case "delivery":
      handleDeliveryEvent(ev);
      break;
    case "delivery-state": {
      const states = Array.isArray(ev.states) ? ev.states : [];
      const ids = state.syncIds || [];
      const seen = new Set();
      states.forEach((rec, i) => {
        const id = rec && rec.id != null ? String(rec.id) : (ids[i] != null ? String(ids[i]) : null);
        if (!id) return;
        seen.add(id);
        const p = state.pending.get(id);
        if (!p) return;
        if (!rec) { resendPending(p); return; }
        if (rec.state === "pending") { resendPending(p); return; }
        if (rec.state === "sending" || rec.state === "accepted") {
          p.state = rec.state; savePending();
          if (String(state.chat.botId) === String(p.botId)) renderMessages();
          return;
        }
        applyDelivery({ ...rec, id });
      });
      state.syncIds = [];
      break;
    }
    case "message":
      handleMessageEvent(ev);
      break;
    case "queue":
      scheduleNeedsRefresh(400);
      break;
    case "status":
      handleStatusEvent(ev);
      break;
    case "approval":
      applyApprovalEvent(ev.approval || ev);
      break;
    case "approval-resolved":
      resolveApprovalEvent(ev);
      break;
    case "needs":
      if (ev.needs) {
        state.needs = normalizeNeeds(ev.needs);
        state.needsLoaded = true;
        updateBadge();
        if (state.tab === "needs") renderNeeds();
      } else scheduleNeedsRefresh(150);
      break;
    case "routines":
      state.routines = Array.isArray(ev.routines) ? ev.routines : [];
      scheduleNeedsRefresh(500);
      break;
    default:
      break;
  }
}

function wsSend(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    try { state.ws.send(JSON.stringify(obj)); return true; } catch {}
  }
  return false;
}

function scheduleReconnect() {
  if (state.reconnectTimer || !state.token) return;
  const delay = Math.min(15000, 1000 * Math.pow(2, Math.min(state.reconnectAttempt, 4)));
  state.reconnectAttempt++;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (state.token) connectWs();
  }, delay + Math.floor(Math.random() * 300));
}

function connectWs() {
  if (!state.token) return;
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  setConn(state.reconnectAttempt > 0 ? "reconnecting" : "connecting");
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const host = state.server ? state.server.replace(/^https?:\/\//, "").replace(/\/.*$/, "") : location.host;
  const url = `${proto}//${host}/ws?token=${encodeURIComponent(state.token)}`;
  let ws;
  try { ws = new WebSocket(url); } catch { scheduleReconnect(); return; }
  state.ws = ws;
  ws.onopen = () => {
    if (state.ws !== ws) return;
    state.reconnectAttempt = 0;
    setConn("live");
    const ids = Array.from(state.pending.keys());
    if (ids.length) {
      state.syncIds = ids;
      wsSend({ kind: "delivery-sync", ids });
    }
    loadNeeds();
    if (!state.botsLoaded) loadBots();
    if (state.tab === "chat" && state.chat.botId) loadMessages(state.chat.botId, state.chat.conversationId);
  };
  ws.onmessage = (e) => {
    if (state.ws !== ws) return;
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg && typeof msg === "object") handleWsMessage(msg);
  };
  ws.onclose = (e) => {
    if (state.ws !== ws) return;
    state.ws = null;
    if (e.code === 1008 || e.code === 4001 || e.code === 4401 || e.code === 4003 || e.code === 4403) {
      logout("Session expired. Pair again.");
      return;
    }
    if (!state.token) return;
    setConn(state.reconnectAttempt > 0 ? "reconnecting" : "offline");
    scheduleReconnect();
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}

// ── modals / artifacts ──────────────────────────────────────
function openModal(title, bodyHtml) {
  modalRoot.innerHTML = `<div class="modal-backdrop">
    <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head"><div class="modal-title">${esc(title)}</div>
        <button type="button" class="icon-btn" data-action="close-modal" aria-label="Close">${ICONS.close}</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
    </div>
  </div>`;
}

function closeModal() {
  state.modalSeq++;
  if (state.modalUrl) {
    try { URL.revokeObjectURL(state.modalUrl); } catch {}
    state.modalUrl = null;
  }
  if (modalRoot) modalRoot.innerHTML = "";
}

async function openArtifact(btn) {
  const botId = btn.dataset.botId || "";
  const relPath = btn.dataset.relPath || "";
  const name = btn.dataset.name || relPath || "Artifact";
  const url = btn.dataset.url || "";
  const candidates = [];
  if (url) {
    candidates.push(url);
    try {
      const u = new URL(url, state.server || location.origin);
      if (u.search) candidates.push(`/api/m/artifacts/open${u.search}`);
    } catch {}
  }
  if (botId && relPath) {
    const q = `?botId=${encodeURIComponent(botId)}&relPath=${encodeURIComponent(relPath)}`;
    candidates.push(`/api/m/artifacts/open${q}`, `/api/artifacts/open${q}`);
  }
  const paths = Array.from(new Set(candidates));
  const seq = ++state.modalSeq;
  openModal(name, `<div class="empty"><span class="dot-spin"></span><strong>Opening…</strong></div>`);
  if (!paths.length) {
    openModal(name, `<div class="inline-empty">No downloadable artifact path was provided.</div>`);
    return;
  }
  try {
    let res = null;
    let lastErr = null;
    for (const path of paths) {
      const r = await fetch(withServer(path), { headers: { Authorization: `Bearer ${state.token}` } });
      if (r.status === 401) { closeModal(); logout("Session expired. Pair again."); return; }
      if (r.ok) { res = r; break; }
      const data = await parseJson(r);
      lastErr = new Error(data?.error || `Could not open artifact (${r.status})`);
    }
    if (seq !== state.modalSeq) return;
    if (!res) throw lastErr || new Error("Could not open artifact");
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    const blob = await res.blob();
    if (seq !== state.modalSeq) return;
    if (state.modalUrl) { try { URL.revokeObjectURL(state.modalUrl); } catch {} }
    const objUrl = URL.createObjectURL(blob);
    state.modalUrl = objUrl;
    let body;
    if (ct.startsWith("image/")) {
      body = `<img src="${objUrl}" alt="${esc(name)}">`;
    } else if (ct === "application/pdf") {
      body = `<iframe src="${objUrl}" title="${esc(name)}"></iframe>`;
    } else if (ct.startsWith("text/") || ct.includes("json") || ct.includes("xml") || ct.includes("javascript")) {
      const txt = await blob.text();
      if (seq !== state.modalSeq) return;
      body = `<pre>${esc(txt.slice(0, 200000))}</pre>`;
    } else {
      body = `<div class="inline-empty">Binary file (${esc(ct || "unknown type")}${blob.size ? `, ${esc(fmtBytes(blob.size))}` : ""}).</div>`;
    }
    body += `<div class="card-actions"><a class="btn btn-ghost btn-sm" href="${objUrl}" download="${esc(name)}" aria-label="Download ${esc(name)}">Download / Open</a></div>`;
    openModal(name, body);
  } catch (err) {
    if (seq !== state.modalSeq) return;
    openModal(name, `<div class="inline-empty">${esc(err.message || "Could not open artifact")}</div>`);
  }
}

// ── actions ─────────────────────────────────────────────────
async function decideApproval(id, decision) {
  if (!id || !decision) return;
  const verb = decision === "allow" ? "Allow" : "Deny";
  if (!confirm(`${verb} this request?`)) return;
  try {
    await mobilePost(`/api/m/approvals/${encodeURIComponent(id)}`, `/api/approvals/${encodeURIComponent(id)}`, { decision });
    resolveApprovalEvent({ id, decision });
    toast(decision === "allow" ? "Allowed" : "Denied");
    scheduleNeedsRefresh(400);
  } catch (err) {
    if (err.status !== 401) toast(err.message || `${verb} failed`, true);
  }
}

async function retryDelivery(id, botId, conversationId = null) {
  if (!id) return;
  const p = state.pending.get(id);
  try {
    const res = await mobilePost(`/api/m/deliveries/${encodeURIComponent(id)}/retry`, `/api/deliveries/${encodeURIComponent(id)}/retry`, { botId: botId || p?.botId || undefined });
    const d = res?.delivery || res?.record || (res?.id ? res : null);
    if (p) {
      p.state = "pending"; p.error = null; savePending();
      if (String(state.chat.botId) === String(p.botId)) renderMessages();
    }
    if (d) applyDelivery(d);
    toast("Retrying…");
    const conv = d?.conversationId || p?.conversationId || conversationId || null;
    const sameChat = state.tab === "chat" && String(state.chat.botId) === String(botId)
      && (!conv || !state.chat.conversationId || String(state.chat.conversationId) === String(conv));
    if (botId && !sameChat) openChat(botId, conv);
    scheduleNeedsRefresh(350);
  } catch (err) {
    if (err.status === 404 || err.status === 405) {
      if (p) { resendPending(p); return; }
      if (wsSend({ kind: "delivery-retry", id, botId })) {
        toast("Retrying…"); scheduleNeedsRefresh(400); return;
      }
    }
    if (err.status !== 401) toast(err.message || "Retry failed", true);
  }
}

async function dismissDelivery(id, botId) {
  if (!id) return;
  if (!confirm("Dismiss this failed delivery? It stays in history but will no longer need attention.")) return;
  try {
    await mobilePost(`/api/m/deliveries/${encodeURIComponent(id)}/dismiss`, `/api/deliveries/${encodeURIComponent(id)}/dismiss`, { botId: botId || undefined });
    state.pending.delete(id); savePending();
    if (state.tab === "chat") renderMessages();
    toast("Dismissed");
    scheduleNeedsRefresh(250);
  } catch (err) {
    if ((err.status === 404 || err.status === 405) && wsSend({ kind: "delivery-dismiss", id })) {
      state.pending.delete(id); savePending();
      toast("Dismissed"); scheduleNeedsRefresh(400); return;
    }
    if (err.status !== 401) toast(err.message || "Dismiss failed", true);
  }
}

async function stopBot(botId) {
  if (!botId) return;
  const name = botName(botId, botId);
  if (!confirm(`Stop ${name}? This cancels the current run.`)) return;
  try {
    await mobilePost("/api/m/stop", "/api/stop", { botId });
    toast(`Stopped ${name}`);
    scheduleNeedsRefresh(300);
  } catch (err) {
    if (err.status !== 401) toast(err.message || "Stop failed", true);
  }
}

function openUnread(btn) {
  const botId = btn.dataset.botId;
  const conversationId = btn.dataset.conversationId || null;
  const upTo = btn.dataset.messageId || null;
  if (!botId) return;
  openChat(botId, conversationId);
  state.chat.targetMsg = upTo;
  state.chat.messageId = upTo;
  api("/api/m/needs/read", { method: "POST", body: { botId, conversationId, upTo } }).catch(() => {});
  const n = normalizeNeeds(state.needs);
  n.unread = n.unread.filter((u) => !(String(u.botId) === String(botId)
    && String(u.conversationId || "") === String(conversationId || "")
    && (!upTo || String(u.messageId || u.id || "") === String(upTo))));
  n.badge = n.blocked.length + n.working.length + n.unread.length;
  n.count = n.badge;
  state.needs = n;
  updateBadge();
  scheduleNeedsRefresh(500);
}

function onDocumentClick(e) {
  if (!e.target || !e.target.closest) return;
  if (e.target.classList && e.target.classList.contains("modal-backdrop")) { closeModal(); return; }
  const tabBtn = e.target.closest("[data-tab]");
  if (tabBtn) { switchTab(tabBtn.dataset.tab); return; }
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const action = el.dataset.action;
  switch (action) {
    case "refresh": refreshAll(); break;
    case "refresh-bots": refreshAll(); break;
    case "close-modal": closeModal(); break;
    case "chat-back":
      state.chat.botId = null; state.chat.conversationId = null; state.chat.messages = [];
      state.chat.loadedKey = null; state.chat.loading = false; state.chat.error = null;
      state.chat.targetMsg = null; state.chat.draft = "";
      renderChatPicker();
      break;
    case "open-chat": openChat(el.dataset.botId, el.dataset.conversationId || null); break;
    case "open-unread": openUnread(el); break;
    case "stop-bot": stopBot(el.dataset.botId); break;
    case "decide-approval": decideApproval(el.dataset.id, el.dataset.decision); break;
    case "retry-delivery": retryDelivery(el.dataset.id || el.dataset.deliveryId, el.dataset.botId, el.dataset.conversationId || null); break;
    case "dismiss-delivery": dismissDelivery(el.dataset.id || el.dataset.deliveryId, el.dataset.botId); break;
    case "open-artifact": openArtifact(el); break;
    default: break;
  }
}

function onDocumentSubmit(e) {
  if (e.target?.id === "pair-form") {
    e.preventDefault();
    const input = $("#pair-code");
    const code = input?.value || "";
    if (!code.trim()) {
      const s = $("#pair-status");
      if (s) { s.textContent = "Enter the pairing code from your desktop."; s.className = "pair-status err"; }
      input?.focus();
      return;
    }
    if (needsServerAddress() && !normalizeServer($("#pair-server")?.value || "")) {
      const s = $("#pair-status");
      if (s) { s.textContent = "Enter the desktop address, e.g. 100.72.155.65:7787"; s.className = "pair-status err"; }
      $("#pair-server")?.focus();
      return;
    }
    attemptPair(code);
  } else if (e.target?.id === "chat-form") {
    handleChatSubmit(e);
  }
}

function onDocumentInput(e) {
  if (e.target?.id === "chat-input") {
    state.chat.draft = e.target.value;
    autoGrow(e.target);
  }
}

function onDocumentKeydown(e) {
  if (e.key === "Escape") {
    if (modalRoot && modalRoot.innerHTML) closeModal();
    return;
  }
  if (e.target?.id === "chat-input" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    const form = $("#chat-form");
    if (form) form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  }
}

// ── boot ────────────────────────────────────────────────────
async function init() {
  registerSW();
  document.addEventListener("click", onDocumentClick);
  document.addEventListener("submit", onDocumentSubmit);
  document.addEventListener("input", onDocumentInput);
  document.addEventListener("keydown", onDocumentKeydown);
  const code = readPairCode();
  // A server-scoped session is only valid against that server; dropping the
  // address (e.g. a reinstalled app) must not strand a stale token.
  if (!needsServerAddress()) {
    state.server = "";
    saveServer("");
  } else if (!state.server) {
    saveToken("", "");
  }
  if (!state.token) {
    if (code) attemptPair(code);
    else showPairing();
    return;
  }
  if (state.expiresAt) {
    const exp = Date.parse(state.expiresAt);
    if (Number.isFinite(exp) && exp <= Date.now()) {
      logout("Session expired. Pair again.");
      return;
    }
  }
  showApp();
  scheduleExpiryTimer();
  await Promise.all([loadBots(), loadNeeds()]);
  connectWs();
}

init();
