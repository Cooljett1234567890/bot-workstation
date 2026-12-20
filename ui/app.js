// UI controller. Plain ES module, no framework — the shell stays light on 8 GB.
// Everything here is presentation; all bot truth lives in the core over HTTP/WS.

import { avatarSvg, avatarDataUri, avatarIdentity } from "/avatar.js";
import { SHAPE_PATHS, SHAPE_EYES, SHAPE_VIEWBOX, SHAPE_NAMES } from "/avatar-shapes.js";

if (typeof window !== "undefined" && !window.__TAURI__) document.body.classList.add("browser-chrome");

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

// ── state ─────────────────────────────────────────────────────────────
const S = {
  bots: [],
  drivers: [],
  lanes: [],
  active: null, // bot id
  conversation: null,
  messages: [],
  socket: null,
  panels: { open: true, tab: "computer" },
  routines: [],
  web: null,
  browserView: null,
  settings: JSON.parse(localStorage.getItem("botws.settings") || "{}"),
  groups: [],
  activeGroup: null,
  queues: {},
  notifications: [],
  notifOpen: false,
  needs: null,
  needsOpen: false,
  cronRoutines: [],
  pendingDeliveries: JSON.parse(localStorage.getItem("botws.pendingDeliveries") || "{}"),
  voice: { hasGroqKey: false, keySource: null, sttModel: "whisper-large-v3-turbo", ttsProvider: "edge-tts", voice: "", rate: "+0%", autoSpeak: false, autoSend: false, voices: [], rates: ["-15%", "-10%", "-5%", "+0%", "+5%", "+10%", "+15%"] },
};
let recorder = null, recordingStarted = 0, recordingChunks = [], cancelRecording = false;
let activeSpeech = null;
const messageSpeechKeys = new WeakMap();
let nextSpeechKey = 0;

// Distinct avatar per bot: a deterministic colour + glyph pair derived from the bot
// id, so no two bots look alike and nothing is a letter placeholder. Bots can still
// override with a real image via `avatar`.
// Avatars come from ui/avatar.js (rakazo's logo-avatar system).
function avatarFor(bot) {
  return avatarDataUri(bot || { id: "bot" }, 30);
}

// ── api ───────────────────────────────────────────────────────────────
async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? "POST" : "GET"),
    headers: { "content-type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || `${res.status}`);
  return j;
}

function savePendingDeliveries() {
  try { localStorage.setItem("botws.pendingDeliveries", JSON.stringify(S.pendingDeliveries)); } catch {}
}
function removePendingDelivery(id) {
  if (!id) return;
  if (S.pendingDeliveries[id]) { delete S.pendingDeliveries[id]; savePendingDeliveries(); }
}
function resendPendingDelivery(p) {
  if (!p || !p.id || !p.botId || !p.text) return;
  if (S.socket?.readyState !== 1) return;
  S.socket.send(JSON.stringify({ kind: "send", id: p.id, botId: p.botId, text: p.text, conversationId: p.conversationId }));
}
function newDeliveryId() {
  return `dl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  S.socket = ws;
  ws.onmessage = (e) => onEvent(JSON.parse(e.data));
  ws.onclose = () => setTimeout(connect, 1200);
  ws.onopen = () => {
    ws.send(JSON.stringify({ kind: "ping" }));
    const pending = Object.values(S.pendingDeliveries);
    if (pending.length) ws.send(JSON.stringify({ kind: "delivery-sync", ids: pending.map((x) => x.id) }));
  };
}

function send(obj) {
  if (S.socket?.readyState === 1) S.socket.send(JSON.stringify(obj));
}

// ── events from the core ──────────────────────────────────────────────
function onEvent(ev) {
  switch (ev.kind) {
    case "hello":
      S.drivers = ev.drivers;
      S.bots = ev.bots;
      S.queues = ev.queues || {};
      if (ev.needs) S.needs = ev.needs;
      renderBots();
      renderQueue();
      renderNeedsBadge();
      loadNeeds();
      loadCronRoutines();
      break;
    case "sent":
      if (ev.deliveryId || ev.id) removePendingDelivery(ev.deliveryId || ev.id);
      break;
    case "delivery":
      handleDeliveryEvent(ev);
      break;
    case "delivery-state": {
      const ids = Array.isArray(ev.ids) ? ev.ids : [];
      const states = Array.isArray(ev.states) ? ev.states : [];
      for (let i = 0; i < states.length; i++) {
        const rec = states[i];
        const id = rec?.id || ids[i];
        const pending = S.pendingDeliveries[id];
        if (!rec) {
          // Server has never seen this id: safe to (re)send it with the SAME id.
          if (pending) resendPendingDelivery(pending);
          continue;
        }
        if (["accepted", "replied", "failed"].includes(rec.state)) {
          removePendingDelivery(id);
        } else if (rec.state === "pending" && pending) {
          resendPendingDelivery(pending);
        }
        // "sending": an in-flight server attempt owns this id; wait for terminal state.
      }
      loadNeeds();
      break;
    }
    case "approval":
      if (ev.approval) {
        notify({ title: "Approval needed", text: `${ev.approval.title || ev.approval.tool || "A bot is asking"}`, botId: ev.approval.botId, level: "info" });
      }
      loadNeeds();
      break;
    case "approval-resolved":
      if (S.needs?.blocked) S.needs.blocked = S.needs.blocked.filter((x) => !(x.kind === "approval" && x.id === ev.id));
      renderNeedsBadge();
      if (S.needsOpen) renderNeeds();
      loadNeeds();
      break;
    case "needs":
      if (ev.needs) { S.needs = ev.needs; renderNeedsBadge(); if (S.needsOpen) renderNeeds(); }
      break;
    case "routines":
      S.cronRoutines = ev.routines || [];
      renderRoutines();
      break;
    case "routine-run":
      loadNeeds();
      loadCronRoutines();
      if (ev.status === "error" || ev.ok === false) {
        notify({ title: "Routine failed", text: ev.summary || ev.routine?.name || "Routine failed", botId: ev.botId || ev.routine?.botId, level: "error" });
      }
      break;
    case "message":
      break;
    case "bots-changed":
      reloadBots();
      break;
    case "bot-event":
      onBotEvent(ev);
      break;
    case "bot-dm":
      pushDm(ev);
      break;
    case "group-system":
      pushGroupSystem(ev);
      break;
    case "council":
      pushCouncil(ev);
      break;
    case "error":
      if (ev.error !== "cancelled") notify({ title: "Send failed", text: ev.error || "error", botId: ev.botId, level: "error" });
      break;
    case "queue":
      S.queues[ev.botId] = { items: ev.items || [], running: ev.running || null, max: ev.max };
      if (ev.botId === S.active) renderQueue();
      break;
    case "terminal-data":
      termWrite(ev.data);
      break;
    case "terminal-open":
      termReady(ev);
      break;
    case "computer-lock":
      updateLockUi(ev.lock);
      break;
    case "pong":
      break;
  }
}

function updateLockUi(lock) {
  const box = document.getElementById("cu-lock");
  if (!box) return;
  const holder = lock?.botId ? S.bots.find((b) => b.id === lock.botId)?.name || lock.botId : null;
  const queue = (lock?.queue || []).filter((q) => q?.botId && q.botId !== lock?.botId);
  if (!holder && !queue.length) {
    box.hidden = true;
    box.textContent = "";
    return;
  }
  const parts = [];
  if (holder) parts.push(`Desktop lock: ${holder}${lock.reason ? ` — ${lock.reason}` : ""}`);
  if (queue.length) parts.push(`Waiting: ${queue.map((q) => S.bots.find((b) => b.id === q.botId)?.name || q.botId).join(", ")}`);
  box.textContent = parts.join(" · ");
  box.hidden = false;
}

function onBotEvent(ev) {
  // Always reflect status in the sidebar, even for background bots.
  const bot = S.bots.find((b) => b.id === ev.botId);
  if (bot && ev.type === "status") {
    bot.status = ev.status;
    renderBots();
    if (ev.botId === S.active) renderHead();
  }
  if (ev.type === "notice") {
    if (ev.botId === S.active) {
      pushNotice(ev.text, ev.level);
      if (ev.level === "error" || ev.level === "warn") notify({ title: bot?.name || "Bot", text: ev.text, botId: ev.botId, level: ev.level, quietToast: true });
    } else if (ev.level === "error" || ev.level === "warn") {
      notify({ title: bot?.name || "Bot", text: ev.text, botId: ev.botId, level: ev.level });
    }
    return;
  }
  if (ev.type === "tool") {
    if (ev.botId === S.active) addToolCard(ev);
    return;
  }
  if (ev.type === "computer") {
    if (ev.botId === S.active) setLanePreview(ev);
    return;
  }
  // Only the active bot's live stream goes into the open thread.
  if (ev.botId !== S.active) {
    if (bot && ev.type === "message") {
      bot.lastMessage = ev.message?.text?.slice(0, 90) || bot.lastMessage;
      renderBots();
      if (ev.message?.role === "assistant" && String(ev.message.text || "").trim()) {
        notify({
          title: `${bot.name} replied`,
          text: String(ev.message.text).replace(/\s+/g, " ").slice(0, 180),
          botId: ev.botId,
          level: "info",
        });
      }
    }
    return;
  }
  if (ev.conversationId && S.conversation && ev.conversationId !== S.conversation) {
    if (ev.type === "message" && ev.message?.role === "assistant" && String(ev.message.text || "").trim()) {
      notify({
        title: `${bot?.name || "Bot"} replied in another conversation`,
        text: String(ev.message.text).replace(/\s+/g, " ").slice(0, 180),
        botId: ev.botId,
        level: "info",
      });
    }
    return;
  }

  switch (ev.type) {
    case "delta_start":
      startStream(ev.messageId);
      break;
    case "delta":
      streamDelta(ev.messageId, ev.text);
      break;
    case "assistant_done":
      finishStream(ev.messageId);
      break;
    case "message": {
      const row = addMessage(ev.message);
      if (S.voice.autoSpeak && ev.message?.role === "assistant" && String(ev.message.text || "").trim()) {
        const button = row?.querySelector(".msg-speak");
        if (button) speakMessage(ev.message, button);
      }
      if (ev.message.role === "assistant") {
        S.routines = [{ label: ev.message.text.slice(0, 46) || "reply", at: Date.now() }, ...S.routines].slice(0, 12);
        renderRoutines();
        if (String(ev.message.text || "").trim()) markActiveThreadRead(S.active, S.conversation, ev.message.id || null);
      }
      break;
    }
  }
  renderHead();
}

function botAvatar(b) {
  return b?.avatar || avatarDataUri(b || { id: "bot" }, 30);
}

let BOT_QUERY = "";
function renderSidebarTitle() {
  const box = document.getElementById("side-title");
  if (!box) return;
  const b = S.active ? currentBot() : null;
  box.innerHTML = "";
  box.classList.remove("empty");
  if (S.active) {
    const img = el("span", "side-title-av");
    img.innerHTML = avatarSvg({ ...(b || {}), avatarShape: "blob" }, { size: 70 });
    box.appendChild(img);
    box.appendChild(el("div", "side-title-name", b?.name || ""));
    return;
  }
  box.appendChild(el("div", "side-title-name", "Bots"));
  box.classList.add("empty");
}

async function reloadBots() {
  const { bots } = await api("/api/bots");
  S.bots = bots;
  renderBots();
  renderHead();
}

function renderBots() {
  renderSidebarTitle();
  const list = $("#bot-list");
  list.innerHTML = "";
  if (!S.bots.length) {
    const e = el("div", "bot-row");
    e.innerHTML = `<div class="bot-meta"><div class="bot-name muted">No bots yet</div>
      <div class="bot-last">Use + to add one</div></div>`;
    list.appendChild(e);
    return;
  }
  const shown = BOT_QUERY
    ? S.bots.filter((b) => (b.name + " " + (b.description || "") + " " + (b.lastMessage || "")).toLowerCase().includes(BOT_QUERY))
    : S.bots;
  for (const b of shown) {
    const row = el("div", "bot-row" + (b.id === S.active ? " active" : ""));
    row.dataset.bot = b.id;
    const img = el("span", "avatar");
    img.innerHTML = avatarSvg(b, { size: 34 });
    img.setAttribute("role", "img");
    img.setAttribute("aria-label", b.name);
    if (b.status && b.status !== "idle") img.classList.add("busy");
    const meta = el("div", "bot-meta");
    const nameRow = el("div", "bot-name-row");
    nameRow.appendChild(el("span", "bot-name", b.name));
    nameRow.appendChild(el("span", "bot-time", relTime(b.lastMessageAt)));
    meta.appendChild(nameRow);
    meta.appendChild(el("div", "bot-last", b.lastMessage || b.description || "No messages yet"));
    row.append(img, meta);
    row.onclick = () => selectBot(b.id);
    row.oncontextmenu = (e) => {
      e.preventDefault();
      botContextMenu(e, b);
    };
    list.appendChild(row);
  }
}

function relTime(iso) {
  if (!iso) return "";
  const t = new Date(iso);
  const now = new Date();
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(now) - startOfDay(t)) / 86400000);
  if (days <= 0) return t.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (days === 1) return "Yesterday";
  if (days < 7) return t.toLocaleDateString([], { weekday: "long" });
  return t.toLocaleDateString([], { month: "short", day: "numeric" });
}

function botContextMenu(e, b) {
  closeCtx();
  const menu = el("div", "ctx-menu");
  menu.style.left = `${Math.min(e.clientX, innerWidth - 200)}px`;
  menu.style.top = `${Math.min(e.clientY, innerHeight - 220)}px`;
  const mk = (label, fn, cls) => {
    const btn = el("button", cls, label);
    btn.onclick = () => {
      closeCtx();
      fn();
    };
    return btn;
  };
  menu.append(
    mk("Edit bot…", () => openBotEditor(b.id)),
    mk("Open chat", () => selectBot(b.id)),
    mk(b.orchestrator ? "Unset orchestrator" : "Make orchestrator", async () => {
      await api(`/api/bots/${b.id}`, { method: "PATCH", body: { orchestrator: !b.orchestrator } });
      reloadBots();
    }),
    mk("Add to group…", () => openGroups({ addBot: b.id })),
    document.createElement("hr"),
    mk("Delete bot…", () => confirmDelete(b), "danger")
  );
  document.body.appendChild(menu);
  setTimeout(() => document.addEventListener("click", closeCtx, { once: true }), 0);
}
function closeCtx() {
  $$(".ctx-menu").forEach((n) => n.remove());
}

function confirmDelete(b) {
  openModal({
    title: `Delete ${b.name}?`,
    body: (root) => {
      root.innerHTML = `<p class="muted">The tile disappears. Its soul, memory and workspace files can be kept.</p>
        <label class="field" style="flex-direction:row;align-items:center;gap:8px">
          <input type="checkbox" id="keep" checked /> <span>Keep files (move to data/deleted/)</span>
        </label>`;
    },
    actions: [
      { label: "Cancel", ghost: true },
      {
        label: "Delete",
        danger: true,
        onClick: async () => {
          const keep = $("#keep").checked;
          await api(`/api/bots/${b.id}`, { method: "DELETE", body: { keepFiles: keep } });
          if (S.active === b.id) {
            S.active = null;
            S.messages = [];
            renderThread();
            renderHead();
          }
          reloadBots();
          return true;
        },
      },
    ],
  });
}

// ── chat head ─────────────────────────────────────────────────────────
function laneName(id) {
  const l = S.lanes.find((x) => x.id === id);
  return l ? l.name : id;
}

const TYPE_LABEL = {
  "api-pi": "API lane",
  hermes: "Hermes profile",
  codex: "Codex",
  "claude-code": "Claude Code",
  "cli-acp": "CLI harness",
  deepai: "DeepAI (local RPC)",
  capy: "Capy (Particle-1 API)",
  freebuff: "Freebuff (PTY)",
  freeai: "FreeAI (disabled)",
  "t3-adapter": "Adapter app",
  web: "Web page",
};

function currentBot() {
  return S.bots.find((b) => b.id === S.active) || null;
}

function renderHead() {
  const b = currentBot();
  const img = $("#head-avatar");
  img.innerHTML = "";
  if (!b) {
    $("#head-name").textContent = "No bot";
    $("#head-sub").textContent = "";
    img.removeAttribute("src");
    $("#status-pill").textContent = "idle";
    $("#status-pill").className = "pill";
    $("#model-line").textContent = "—";
    return;
  }
  img.innerHTML = avatarSvg(b, { size: 26 });
  const hp = $("#head-pill");
  if (hp) {
    hp.innerHTML = "";
    const hav = el("span", "head-pill-av");
    hav.innerHTML = avatarSvg(b, { size: 28 });
    hp.append(hav, el("span", "head-pill-name", b.name));
  }
  $("#head-name").textContent = b.name;
  const lane = (b.model || "").split("/")[0] || "";
  $("#head-sub").textContent = [TYPE_LABEL[b.type] || b.type, lane ? laneName(lane) : ""]
    .filter(Boolean).join(" · ");
  $("#head-sub").title = b.model || "";
  const input = $("#input");
  if (input) {
    input.placeholder = b.type === "web"
      ? `Open or focus ${b.name}'s browser window…`
      : "Ask anything, delegate work, or type / for commands";
  }
  const pill = $("#status-pill");
  pill.textContent = b.status || "idle";
  pill.className = `pill ${b.status || ""}`;
  $("#model-line").textContent = b.model || "—";
  $("#conv-line").textContent = S.conversation ? S.conversation.replace(/^c_/, "") : "";
  syncCuHead();
}

function syncCuHead() {
  const b = S.active ? currentBot() : null;
  const av = document.getElementById("cu-avatar");
  if (av) av.innerHTML = b ? avatarSvg({ ...b, avatarShape: "blob" }, { size: 58 }) : "";
  const nm = document.getElementById("cu-name");
  if (nm) nm.textContent = b?.name || "";
  const cap = document.getElementById("cu-caption");
  if (cap) cap.textContent = b ? `${b.name}'s screen` : "";
}

window.__setLight = (on) => {
  document.body.classList.toggle("cu-light", !!on);
  syncCuHead();
  return true;
};

window.__demoCu = () => {
  document.body.classList.add("cu-light");
  syncCuHead();
  const now = Date.now();
  S.messages = [
    { role: "assistant", at: now - 90000, text: "Hello, I'm the test bot. Nice to meet you — how can I help you today?" },
    { role: "assistant", at: now - 60000, text: "First, tell me what kind of work you'd like me to take on. If there's anything you want to try, just send it over and I'll get started." },
  ];
  renderThread();
  switchPanel("computer");
  renderHead();
  return true;
};

window.__demoEd = () => {
  document.body.classList.add("ed-light");
  const mk = (el, id, color, shape) => { if (el) el.innerHTML = avatarSvg({ id, avatarColor: color, avatarShape: shape }, { size: 34, interactive: false }); };
  mk(document.getElementById("ed-av1"), "ed1", "#48b978", "blob");
  mk(document.getElementById("ed-av2"), "ed2", "#8f6ff0", "hex");
  mk(document.getElementById("ed-av3"), "ed3", "#8f6ff0", "hex");
  return true;
};
window.__resetEd = () => { document.body.classList.remove("ed-light"); return true; };

async function selectBot(botId, { conversationId = null, scrollMessageId = null } = {}) {
  // Guard against out-of-order responses: a slow earlier selection (e.g. the
  // boot-time default bot) must never overwrite a bot the user just clicked.
  const token = (S.selectSeq = (S.selectSeq || 0) + 1);
  S.active = botId;
  S.messages = [];
  S.routines = [];
  renderBots();
  renderHead();
  const { conversations } = await api(`/api/bots/${botId}/conversations`);
  if (token !== S.selectSeq) return;
  const chosen = conversationId && conversations.some((c) => c.id === conversationId) ? conversationId : conversations[0]?.id;
  S.conversation = chosen || `c_${new Date().toISOString().slice(0, 10)}`;
  if (chosen || conversationId) {
    try {
      const { messages } = await api(`/api/bots/${botId}/conversation/${encodeURIComponent(S.conversation)}`);
      if (token !== S.selectSeq) return;
      S.messages = messages;
    } catch {}
  }
  renderThread();
  renderQueue();
  loadFiles();
  loadWebPane();
  renderHead();
  if (scrollMessageId) {
    setTimeout(() => {
      const node = [...document.querySelectorAll(`#thread [data-mid]`)].find((n) => n.dataset.mid === String(scrollMessageId));
      if (node) {
        node.scrollIntoView({ block: "center" });
        node.classList.add("msg-flash");
        setTimeout(() => node.classList.remove("msg-flash"), 1600);
      }
    }, 60);
  }
  $("#input").focus();
}

// ── thread ────────────────────────────────────────────────────────────
function renderAskCard(m) {
  const card = el("div", "ask-card");
  const head = el("div", "ask-head");
  head.appendChild(el("div", "ask-title", m.text || "What would you like to do?"));
  const x = el("button", "ask-x", "×");
  x.title = "Dismiss";
  x.onclick = () => card.remove();
  head.appendChild(x);
  if (m.detail) head.appendChild(el("div", "ask-detail", m.detail));
  card.appendChild(head);
  const opts = el("div", "ask-opts");
  (m.options || []).forEach((o) => {
    const row = el("button", "ask-opt");
    row.type = "button";
    row.appendChild(el("span", "ask-key", o.key));
    const txt = el("span", "ask-opt-text");
    txt.appendChild(el("b", "", o.title));
    if (o.desc) txt.appendChild(el("span", "", o.desc));
    row.appendChild(txt);
    row.onclick = () => {
      const inp = $("#input");
      if (inp) { inp.value = `${o.key}. ${o.title}`; inp.dispatchEvent(new Event("input", { bubbles: true })); submit(); }
    };
    opts.appendChild(row);
  });
  card.appendChild(opts);
  const box = el("input", "ask-free");
  box.type = "text";
  box.placeholder = m.placeholder || "Type your own answer";
  box.onkeydown = (e) => {
    if (e.key === "Enter" && box.value.trim()) {
      const inp = $("#input");
      if (inp) { inp.value = box.value.trim(); inp.dispatchEvent(new Event("input", { bubbles: true })); submit(); }
    }
  };
  card.appendChild(box);
  return card;
}

window.__demoLong = (n = 64) => {
  const now = Date.now();
  S.messages = Array.from({ length: n }, (_, i) => ({
    id: `long_${i}`,
    role: i % 2 ? "assistant" : "user",
    at: now - (n - i) * 60000,
    text: i % 2
      ? `Bot reply ${i}: here is a detailed update about the task, including findings, evidence and the next step so the thread is long enough to scroll.`
      : `User message ${i}: please check this item and report back with the details.`,
  }));
  renderThread();
  return { count: n };
};

window.__demoAsk = () => {
  const now = Date.now();
  S.messages = [
    { role: "assistant", at: now - 60000, text: "Hi, I'm your new bot. Slack, Google Calendar, Notion and Linear are connected, so I can get to work right away." },
    { kind: "ask", role: "assistant", at: now, id: "ask_demo",
      text: "What should I take on first?",
      detail: "Coding and Slack catch-up go to other bots here. Anything else is fair game.",
      options: [
        { key: "A", title: "Planning & calendar", desc: "Free-time scheduling, making plans, weekly plans and routines" },
        { key: "B", title: "Notion notes & records", desc: "Meeting notes, document drafting, database updates" },
        { key: "C", title: "Everyday chores", desc: "Errands, file work, reminders and the like" },
      ],
      placeholder: "Type your own answer" },
  ];
  renderThread();
};

function markActiveThreadRead(botId = S.active, conversationId = S.conversation, upTo = null) {
  if (!botId) return;
  const conv = conversationId || "default";
  const body = { botId, conversationId: conv };
  if (upTo) body.upTo = upTo;
  api("/api/needs/read", { method: "POST", body })
    .then(() => loadNeeds())
    .catch(() => {});
}

function renderThread() {
  const t = $("#thread");
  t.innerHTML = "";
  if (!S.active) {
    t.appendChild($("#thread-empty") || el("div"));
    if (!$("#thread-empty")) t.innerHTML = emptyHtml();
    bindEmpty();
    return;
  }
  if (!S.messages.length) {
    const b = currentBot();
    const e = el("div", "empty");
    e.innerHTML = `<h1>${escapeHtml(b?.name || "Bot")}</h1>
      <p class="muted">${escapeHtml(b?.description || "Say something to start. Tools, computer use and browser activity will show up here as cards.")}</p>`;
    t.appendChild(e);
    return;
  }
  const lastMsg = S.messages[S.messages.length - 1];
  const when = lastMsg?.ts ? new Date(lastMsg.ts) : new Date();
  const hhmm = when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  t.appendChild(el("div", "thread-date", `Today ${hhmm}`));
  for (const m of S.messages) addMessage(m, false);
  // Opening a bot lands on its latest message regardless of prior scroll state.
  t.scrollTop = t.scrollHeight;
  if (S.messages.some((m) => m && m.role === "assistant" && String(m.text || "").trim())) {
    markActiveThreadRead(S.active, S.conversation);
  }
}

function emptyHtml() {
  return `<div class="empty" id="thread-empty">
    <h1>Pick a bot, or make one.</h1>
    <p class="muted">Every bot is its own folder: soul, memory, workspace, model, MCPs, sessions.
      Bots use <em>this</em> laptop, not a cloud computer.</p>
    <button class="btn primary" id="btn-first-bot">Create your first bot</button></div>`;
}
function bindEmpty() {
  const b = $("#btn-first-bot");
  if (b) b.onclick = () => openAddBot();
}

function makeMessageRow(role, meta = {}) {
  const b = currentBot();
  const wrap = el("div", "block " + (role === "user" ? "me" : "bot"));
  if (role !== "user") {
    const av = el("span", "msg-av");
    if (b) av.innerHTML = avatarSvg(b, { size: 24, interactive: false });
    av.setAttribute("aria-hidden", "true");
    wrap.appendChild(av);
  }
  const body = el("div", "msg-body");
  const sender = el("div", "msg-sender", role === "user" ? "You" : b?.name || "Bot");
  const bubble = el("div", "bubble");
  body.append(sender, bubble);
  wrap.appendChild(body);
  return { wrap, body, bubble };
}

function addMessage(m, live = true) {
  const t = $("#thread");
  const wasNear = nearBottom(t);
  // the authoritative message supersedes the streaming placeholder
  if (m.role === "assistant" && streamNode) {
    streamNode.wrap.remove();
    streamNode = null;
  }
  if (m.role === "assistant" && !String(m.text || "").trim()) return;
  const b = currentBot();
  if (m.kind === "ask" || m.ask) {
    const wrap = el("div", "block bot ask-block");
    wrap.dataset.mid = m.id || "";
    wrap.appendChild(renderAskCard(m));
    t.appendChild(wrap);
    if (live) {
      S.messages.push(m);
      if (wasNear) t.scrollTop = t.scrollHeight;
    }
    return wrap;
  }
  const role = m.role === "user" ? "user" : "bot";
  const { wrap, bubble } = makeMessageRow(role);
  if (m.from) wrap.classList.add("dm");
  bubble.innerHTML = renderMarkdown(m.text || "");
  if (m.from) {
    const note = el("div", "msg-from", `from ${escapeHtml(m.from)}`);
    bubble.prepend(note);
  }
  bubble.title = `${m.role === "user" ? "you" : b?.name || "bot"} · ${new Date(m.at || Date.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  wrap.dataset.mid = m.id || "";
  if (m.role === "assistant" && String(m.text || "").trim()) {
    const speak = el("button", "msg-speak");
    speak.type = "button";
    speak.title = "Read aloud";
    speak.setAttribute("aria-label", "Read aloud");
    speak.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6v4h2.7L8.5 13V3L5.2 6z"/><path d="M11 5.2a4 4 0 0 1 0 5.6M12.8 3.4a6.6 6.6 0 0 1 0 9.2"/></svg>';
    speak.onclick = () => speakMessage(m, speak);
    wrap.querySelector(".msg-body").appendChild(speak);
  }
  t.appendChild(wrap);
  if (live) {
    S.messages.push(m);
    if (wasNear) t.scrollTop = t.scrollHeight;
  }
  return wrap;
}

function userAvatar() {
  return avatar("#3b4261", "◐");
}

let streamNode = null;
function startStream(messageId) {
  if (streamNode) return null;
  const t = $("#thread");
  const wasNear = nearBottom(t);
  const { wrap, bubble } = makeMessageRow("bot");
  bubble.textContent = "";
  wrap.dataset.stream = messageId;
  t.appendChild(wrap);
  streamNode = { wrap, bubble, text: "", id: messageId };
  if (wasNear) t.scrollTop = t.scrollHeight;
  return streamNode;
}
function streamDelta(_id, text) {
  if (!text) return;
  if (!streamNode) startStream(_id);
  if (!streamNode) return;
  const t = $("#thread");
  const wasNear = nearBottom(t);
  streamNode.text += text;
  streamNode.bubble.innerHTML = renderMarkdown(streamNode.text);
  if (wasNear) t.scrollTop = t.scrollHeight;
}
function finishStream(id) {
  if (!streamNode) return;
  const txt = streamNode.text;
  const wrap = streamNode.wrap;
  streamNode = null;
  if (!txt) return wrap.remove();
  // The authoritative message event follows; drop the temp node to avoid a dupe.
  wrap.remove();
}

function pushNotice(text, level) {
  const t = $("#thread");
  const wasNear = nearBottom(t);
  const n = el("div", `status-line ${level === "error" ? "err" : level === "warn" ? "" : "ok"}`, text);
  n.style.margin = "0 0 12px";
  t.appendChild(n);
  if (wasNear) t.scrollTop = t.scrollHeight;
}

// ── send queue (server-side, per bot) ────────────────────────────────
function renderQueue() {
  const box = $("#queue");
  if (!box) return;
  const items = S.queues[S.active]?.items || [];
  box.innerHTML = "";
  for (const it of items) {
    const row = el("div", "queue-item");
    row.dataset.queueId = it.id;
    row.append(el("span", "queue-text", `Queued · ${it.text || ""}`));
    const x = el("button", "queue-x", "×");
    x.type = "button";
    x.title = "Cancel queued message";
    x.setAttribute("aria-label", "Cancel queued message");
    x.onclick = () => { send({ kind: "queue-cancel", botId: S.active, itemId: it.id }); };
    row.appendChild(x);
    box.appendChild(row);
  }
}

// ── in-app notifications + keyboard help ─────────────────────────────
function ensureAuxUi() {
  if (!document.getElementById("notif-panel")) {
    const panel = el("aside", "aux-panel");
    panel.id = "notif-panel";
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Notifications");
    panel.innerHTML = `<div class="aux-head"><b>Notifications</b><button type="button" class="aux-clear" id="notif-clear">Clear all</button><button type="button" class="aux-close" id="notif-close" aria-label="Close notifications">×</button></div><div class="aux-list" id="notif-list"></div>`;
    document.body.appendChild(panel);
    panel.querySelector("#notif-clear").onclick = () => { S.notifications = []; renderNotifications(); };
    panel.querySelector("#notif-close").onclick = () => closeNotifications();
  }
  if (!document.getElementById("shortcut-panel")) {
    const panel = el("aside", "aux-panel aux-help");
    panel.id = "shortcut-panel";
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Keyboard shortcuts");
    const rows = [
      ["Ctrl / ⌘ K", "Search bots"],
      ["Ctrl / ⌘ N", "New bot"],
      ["Alt ↑ / Alt ↓", "Previous / next bot"],
      ["Ctrl / ⌘ Shift M", "Focus message composer"],
      ["Ctrl / ⌘ Shift U", "Toggle notifications"],
      ["Ctrl / ⌘ Shift W", "Open Needs you"],
      ["Ctrl / ⌘ /", "Toggle this shortcut list"],
      ["Esc", "Close panels and dialogs"],
    ];
    panel.innerHTML = `<div class="aux-head"><b>Keyboard shortcuts</b><button type="button" class="aux-close" id="shortcut-close" aria-label="Close shortcuts">×</button></div><div class="aux-list">${rows.map(([k, d]) => `<div class="aux-row"><kbd>${escapeHtml(k)}</kbd><span>${escapeHtml(d)}</span></div>`).join("")}</div>`;
    document.body.appendChild(panel);
    panel.querySelector("#shortcut-close").onclick = () => closeShortcuts();
  }
}

function notify({ title, text, botId = null, level = "info", quietToast = false }) {
  ensureAuxUi();
  const n = { id: `n_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`, title, text, botId, level, at: new Date().toISOString() };
  S.notifications.unshift(n);
  S.notifications = S.notifications.slice(0, 40);
  renderNotifications();
  if (!quietToast) toast(text || title, level === "error" ? "err" : "ok");
}

function renderNotifications() {
  ensureAuxUi();
  const list = document.getElementById("notif-list");
  if (!list) return;
  list.innerHTML = "";
  if (!S.notifications.length) {
    list.appendChild(el("div", "aux-empty", "Nothing yet."));
    return;
  }
  for (const n of S.notifications) {
    const row = el("button", "notif-item " + (n.level || "info"));
    row.type = "button";
    row.dataset.notifId = n.id;
    row.append(el("b", "notif-title", n.title || "Notification"));
    row.append(el("span", "notif-text", n.text || ""));
    row.onclick = () => {
      if (n.botId) {
        const b = S.bots.find((x) => x.id === n.botId);
        if (b) { S.activeGroup = null; selectBot(n.botId); }
      }
      closeNotifications();
    };
    list.appendChild(row);
  }
}

function toggleNotifications() {
  ensureAuxUi();
  const panel = document.getElementById("notif-panel");
  if (!panel) return;
  S.notifOpen = panel.hidden;
  panel.hidden = !panel.hidden;
  if (S.notifOpen) closeShortcuts();
  renderNotifications();
}
function closeNotifications() {
  const panel = document.getElementById("notif-panel");
  if (panel) panel.hidden = true;
  S.notifOpen = false;
}
function toggleShortcuts() {
  ensureAuxUi();
  const panel = document.getElementById("shortcut-panel");
  if (!panel) return;
  panel.hidden = !panel.hidden;
  if (!panel.hidden) closeNotifications();
}
function closeShortcuts() {
  const panel = document.getElementById("shortcut-panel");
  if (panel) panel.hidden = true;
}

function isEditable(target) {
  if (!target) return false;
  return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;
}

function switchBotBy(delta) {
  if (!S.bots.length) return;
  const i = Math.max(0, S.bots.findIndex((b) => b.id === S.active));
  const next = S.bots[(i + delta + S.bots.length) % S.bots.length];
  if (!next || next.id === S.active) return;
  S.activeGroup = null;
  selectBot(next.id);
}

function addToolCard(ev) {
  const t = $("#thread");
  const wasNear = nearBottom(t);
  if (ev.state === "start") {
    const d = el("details", "tool-card");
    d.open = false;
    d.dataset.tool = ev.id || ev.name;
    d.innerHTML = `<summary><span class="cc-badge">tool</span><b>${escapeHtml(ev.name || "tool")}</b></summary>
      <div class="tool-body">${escapeHtml(pretty(ev.input))}</div>`;
    t.appendChild(d);
    if (wasNear) t.scrollTop = t.scrollHeight;
    return;
  }
  const d = t.querySelector(`details[data-tool="${CSS.escape(ev.id || ev.name)}"]`);
  if (d) {
    d.querySelector(".tool-body").textContent = `${pretty(ev.input)}\n\n── result ──\n${ev.output || ""}`;
    d.querySelector("summary b").textContent = `${ev.name} ${ev.state === "error" ? "· failed" : "· done"}`;
    if (ev.state === "error") d.querySelector(".cc-badge").style.color = "var(--err)";
  } else {
    const d2 = el("details", "tool-card");
    d2.innerHTML = `<summary><span class="cc-badge">tool</span><b>${escapeHtml(ev.name || "tool")} · done</b></summary>
      <div class="tool-body">${escapeHtml(ev.output || "")}</div>`;
    t.appendChild(d2);
    if (wasNear) t.scrollTop = t.scrollHeight;
  }
}

// A screenshot / browser frame shows up as an in-thread computer card, exactly like
// the reference images: badge + preview + Open / Take control.
function setLanePreview(ev) {
  const lane = ev.lane || "Computer";
  const badge = $("#lane-badge");
  badge.textContent = lane;
  badge.className = "lane-badge" + (lane === "Obscura" ? " browser" : lane === "Chrome" ? " chrome" : "");
  const prev = $("#screen-preview");
  if (ev.path) {
    const url = `/media/${ev.path.replace(/^.*?data\//, "")}`;
    const probe = new Image();
    probe.onload = () => {
      prev.innerHTML = "";
      const img = document.createElement("img");
      img.src = url;
      img.alt = "";
      prev.appendChild(img);
    };
    probe.onerror = () => toast("preview image missing — the lane wrote no screenshot", "err");
    probe.src = url;
    addComputerCard(ev, lane);
  }
  S.routines = [{ label: `${lane}: ${ev.action || "activity"}`, at: Date.now() }, ...S.routines].slice(0, 12);
  renderRoutines();
}

function addComputerCard(ev, lane) {
  const t = $("#thread");
  const wasNear = nearBottom(t);
  const card = el("div", "comp-card");
  const cls = lane === "Obscura" ? "browser" : lane === "Chrome" ? "chrome" : "";
  card.innerHTML = `
    <div class="cc-head"><span class="cc-badge ${cls}">${escapeHtml(lane)}</span>
      <b>${escapeHtml(ev.action || "Computer use")}</b>
      <span class="muted" style="margin-left:auto">${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span></div>
    ${ev.path ? `<img class="cc-shot" src="/media/${ev.path.replace(/^.*?data\//, "")}" alt="${escapeHtml(lane)} screenshot" />` : ""}
    <div class="cc-actions">
      ${ev.path ? `<button class="btn ghost" data-open-shot="/media/${ev.path.replace(/^.*?data\//, "")}">Open</button>` : ""}
      <button class="btn ghost" data-take-control>Take control</button>
    </div>`;
  t.appendChild(card);
  card.querySelector("[data-open-shot]")?.addEventListener("click", (e) => window.open(e.target.dataset.openShot, "_blank"));
  card.querySelector("[data-take-control]").onclick = () => takeControl(lane);
  if (wasNear) t.scrollTop = t.scrollHeight;
}

function takeControl(lane) {
  if (lane === "Computer") {
    toast("Computer use is serialized — ask the bot to pause, then drive it yourself in the Terminal tab.");
  } else {
    switchPanel("browser");
  }
}

async function loadCronRoutines() {
  try {
    const { routines } = await api("/api/routines");
    S.cronRoutines = routines || [];
    renderRoutines();
  } catch {}
}

function routineWhen(r) {
  if (!r) return "";
  if (r.nextRunAt) {
    const t = new Date(r.nextRunAt);
    return `next ${t.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`;
  }
  return r.enabled === false ? "paused" : r.schedule || "";
}

function renderRoutines() {
  const ul = $("#routine-list");
  if (!ul) return;
  ul.innerHTML = "";
  const list = S.cronRoutines || [];
  const count = $("#routine-count");
  if (count) count.textContent = String(list.length);
  for (const r of list) {
    const li = el("li", "routine-row");
    const dotClass = r.lastStatus === "error" || r.lastStatus === "failed" ? "err" : r.lastStatus === "ok" || r.lastStatus === "success" ? "ok" : "";
    const left = el("span");
    left.innerHTML = `<i class="r-dot ${dotClass}"></i>${escapeHtml(r.name || "Routine")}`;
    li.append(left);
    li.append(el("span", "muted", routineWhen(r)));
    li.title = "Edit routine";
    li.onclick = () => openRoutineDialog(r);
    ul.appendChild(li);
  }
  if (!list.length) {
    const li = el("li", "routine-add");
    const b = el("button", "btn ghost", "+ Create routine");
    b.type = "button";
    b.onclick = () => openRoutineDialog();
    li.appendChild(b);
    ul.appendChild(li);
  }
}

// True when the reader is already at (or within ~2 lines of) the bottom, captured
// BEFORE an append so streaming and live events never yank them out of history.
function nearBottom(t) {
  if (!t) return true;
  return t.scrollHeight - t.scrollTop - t.clientHeight < 56;
}
function scrollBottom(force = false) {
  const t = $("#thread");
  if (!t) return;
  if (force || nearBottom(t)) t.scrollTop = t.scrollHeight;
}

// ── composer ──────────────────────────────────────────────────────────
async function submit() {
  const ta = $("#input");
  const text = ta.value.trim();
  if (!text || !S.active) return;
  ta.value = "";
  autosize(ta);
  if (S.activeGroup) {
    await api(`/api/groups/${S.activeGroup}/send`, { body: { text } });
  } else {
    const id = newDeliveryId();
    S.pendingDeliveries[id] = { id, botId: S.active, text, conversationId: S.conversation, at: Date.now() };
    savePendingDeliveries();
    send({ kind: "send", id, botId: S.active, text, conversationId: S.conversation });
  }
}

function autosize(ta) {
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight, 180)}px`;
}

async function toggleRecording() {
  const button = $("#btn-mic");
  if (recorder?.state === "recording") { recorder.stop(); return; }
  if (!S.voice.hasGroqKey) {
    toast("Add a Groq API key in Settings → Voice to use dictation.");
    openSettings("Voice");
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) { toast("Audio recording is not supported in this browser.", "err"); return; }
  let stream = null;
  try {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (err) {
      if (err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError") throw err;
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    const preferred = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg", "audio/mp4"]
      .find((type) => { try { return MediaRecorder.isTypeSupported?.(type); } catch { return false; } });
    let rec;
    try { rec = new MediaRecorder(stream, preferred ? { mimeType: preferred } : undefined); }
    catch { rec = new MediaRecorder(stream); }
    recorder = rec; recordingStarted = Date.now(); recordingChunks = []; cancelRecording = false;
    rec.ondataavailable = (e) => { if (e.data?.size) recordingChunks.push(e.data); };
    rec.onstop = async () => {
      button.classList.remove("recording"); button.setAttribute("aria-pressed", "false"); button.title = "Voice input";
      stream.getTracks().forEach((track) => track.stop());
      if (recorder === rec) recorder = null;
      if (cancelRecording) { recordingChunks = []; return; }
      const blob = new Blob(recordingChunks, { type: rec.mimeType || recordingChunks[0]?.type || "audio/webm" }); recordingChunks = [];
      if (Date.now() - recordingStarted < 250 || !blob.size) { toast("Recording too short", "err"); return; }
      button.classList.add("transcribing"); button.disabled = true; button.title = "Transcribing…";
      try {
        const res = await fetch("/api/voice/transcribe", { method: "POST", headers: { "content-type": blob.type || "audio/webm" }, body: blob });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `${res.status}`);
        const input = $("#input"), text = String(data.text || "").trim();
        if (!text) throw new Error("No speech was recognized.");
        input.value = `${input.value.trimEnd()}${input.value.trim() ? " " : ""}${text}`; input.dispatchEvent(new Event("input", { bubbles: true })); input.focus();
        if (S.voice.autoSend) submit(); else toast("Transcribed.");
      } catch (err) { toast(`Transcription failed: ${safeVoiceError(err)}`, "err"); }
      finally { button.classList.remove("transcribing"); button.disabled = false; button.title = "Voice input"; stream.getTracks().forEach((track) => track.stop()); }
    };
    rec.start(); button.classList.add("recording"); button.setAttribute("aria-pressed", "true"); button.title = "Stop recording";
    toast("Recording… click the mic again to stop");
  } catch (err) {
    try { stream?.getTracks().forEach((track) => track.stop()); } catch {}
    const denied = err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError";
    toast(denied ? "Microphone permission was denied. Allow microphone access and try again." : `Could not start recording: ${safeVoiceError(err)}`, "err");
  }
}

function safeVoiceError(err) { return String(err?.message || "unknown error").replace(/[\r\n]/g, " ").slice(0, 180); }

function stopSpeech() {
  if (!activeSpeech) return;
  activeSpeech.audio?.pause();
  if (activeSpeech.audio) activeSpeech.audio.src = "";
  if (activeSpeech.url) URL.revokeObjectURL(activeSpeech.url);
  activeSpeech.button?.classList.remove("loading", "playing");
  activeSpeech = null;
}

async function speakMessage(m, button) {
  if (!messageSpeechKeys.has(m)) messageSpeechKeys.set(m, m.id || `message-${++nextSpeechKey}`);
  const key = messageSpeechKeys.get(m);
  if (activeSpeech?.key === key) { stopSpeech(); return; }
  stopSpeech();
  const state = { key, button, url: null, audio: null };
  activeSpeech = state; button.classList.add("loading");
  try {
    const res = await fetch("/api/voice/tts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: m.text, voice: S.voice.voice, rate: S.voice.rate }) });
    if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || `${res.status}`); }
    state.url = URL.createObjectURL(await res.blob());
    if (activeSpeech !== state) { URL.revokeObjectURL(state.url); return; }
    state.audio = new Audio(state.url);
    state.audio.onended = () => { if (activeSpeech === state) stopSpeech(); };
    state.audio.onerror = () => { if (activeSpeech === state) { stopSpeech(); toast("Could not play audio.", "err"); } };
    button.classList.remove("loading"); button.classList.add("playing");
    await state.audio.play();
  } catch (err) { if (activeSpeech === state) stopSpeech(); toast(`Voice playback failed: ${safeVoiceError(err)}`, "err"); }
}

// ── right panel ───────────────────────────────────────────────────────
function switchPanel(tab) {
  const prev = S.panels.tab;
  S.panels.tab = tab;
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
  $$(".panel-pane").forEach((p) => p.classList.toggle("active", p.id === `pane-${tab}`));
  if (prev === "browser" && tab !== "browser") closeBrowserView();
  if (tab === "terminal") ensureTerminal();
  if (tab === "browser") loadWebPane();
}

async function loadFiles(rel = ".") {
  if (!S.active) return;
  const botId = S.active;
  try {
    const q = rel && rel !== "." ? `?path=${encodeURIComponent(rel)}` : "";
    const { path: p, entries } = await api(`/api/bots/${botId}/workspace${q}`);
    if (S.active !== botId) return;
    $("#files-path").textContent = `workspace/${p === "." ? "" : p}`;
    const ul = $("#files-list");
    ul.innerHTML = "";
    for (const e of entries) {
      const li = el("li");
      li.append(el("span", "", e.dir ? `${e.name}/` : e.name));
      if (e.size != null) li.append(el("span", "sz", fmtSize(e.size)));
      ul.appendChild(li);
    }
    if (!entries.length) ul.appendChild(el("li", "muted", "(empty workspace)"));
  } catch {}
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} K`;
  return `${(n / 1024 / 1024).toFixed(1)} M`;
}

let term = null;
let termSid = null;
async function ensureTerminal() {
  if (term || !S.active) return;
  const host = $("#term");
  const Xterm = globalThis.Terminal;
  if (!Xterm) {
    host.innerHTML = `<div class="status-line">xterm failed to load (ui/vendor/xterm.js)</div>`;
    return;
  }
  term = new Xterm.Terminal({ fontSize: 12.5, fontFamily: "ui-monospace, monospace", theme: termTheme(), cursorBlink: true, convertEol: true });
  term.open(host);
  term.onData((d) => send({ kind: "terminal-input", sessionId: termSid, data: d }));
  send({ kind: "terminal-open", cwd: workspacePath(S.active), botId: S.active });
}
function termTheme() {
  const cs = getComputedStyle(document.documentElement);
  return {
    background: cs.getPropertyValue("--bg-2").trim() || "#14151a",
    foreground: cs.getPropertyValue("--fg").trim() || "#e7e8ec",
    cursor: cs.getPropertyValue("--accent").trim() || "#7aa2f7",
  };
}
function termReady(ev) {
  termSid = ev.sessionId;
  term?.writeln(`\x1b[2m${ev.shell} · ${ev.cwd} · tty=${ev.tty}\x1b[0m`);
}
function termWrite(data) {
  term?.write(data);
}
function workspacePath(botId) {
  // served for convenience only; the core clamps to the bot's own workspace
  return null;
}

function closeBrowserView() {
  const bv = S.browserView;
  if (!bv) return;
  bv.closed = true;
  clearTimeout(bv.retry);
  try { bv.ro?.disconnect(); } catch {}
  try { bv.ws?.close(); } catch {}
  S.browserView = null;
}

function browserViewSend(obj) {
  const ws = S.browserView?.ws;
  if (ws?.readyState === 1) {
    try { ws.send(JSON.stringify(obj)); return true; } catch {}
  }
  return false;
}

const CDP_VK = {
  Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46, Home: 36, End: 35,
  PageUp: 33, PageDown: 34, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40,
  " ": 32, Shift: 16, Control: 17, Alt: 18, Meta: 91, CapsLock: 20,
};
function cdpMods(e) {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}
function cdpKeyInfo(e) {
  const key = e.key || "";
  let vk = e.keyCode || CDP_VK[key] || 0;
  if (/^[a-zA-Z]$/.test(key)) vk = key.toUpperCase().charCodeAt(0);
  else if (/^[0-9]$/.test(key)) vk = key.charCodeAt(0);
  const printable = key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
  return {
    key, code: e.code || "", windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
    modifiers: cdpMods(e), printable, text: printable ? key : null,
  };
}

function bindBrowserViewInput(state, screen, img) {
  const pt = (e) => {
    const r = img.getBoundingClientRect();
    const vw = state.vw || 420, vh = state.vh || 640;
    return {
      x: Math.max(0, Math.min(vw, (e.clientX - r.left) * (vw / Math.max(1, r.width)))),
      y: Math.max(0, Math.min(vh, (e.clientY - r.top) * (vh / Math.max(1, r.height)))),
    };
  };
  const mouseButton = (b) => (b === 1 ? "middle" : b === 2 ? "right" : b === 0 ? "left" : "none");
  let lastMove = 0;
  screen.oncontextmenu = (e) => e.preventDefault();
  screen.onmousedown = (e) => {
    e.preventDefault();
    try { screen.focus({ preventScroll: true }); } catch { screen.focus(); }
    const { x, y } = pt(e);
    if (browserViewSend({ kind: "mouse", type: "mousePressed", x, y, button: mouseButton(e.button), buttons: e.buttons, clickCount: 1, modifiers: cdpMods(e) })) state.sentMouse++;
  };
  screen.onmouseup = (e) => {
    e.preventDefault();
    const { x, y } = pt(e);
    if (browserViewSend({ kind: "mouse", type: "mouseReleased", x, y, button: mouseButton(e.button), buttons: e.buttons, clickCount: 1, modifiers: cdpMods(e) })) state.sentMouse++;
  };
  screen.onmousemove = (e) => {
    const now = performance.now();
    if (now - lastMove < 16) return;
    lastMove = now;
    const { x, y } = pt(e);
    if (browserViewSend({ kind: "mouse", type: "mouseMoved", x, y, button: "none", buttons: e.buttons, modifiers: cdpMods(e) })) state.sentMouse++;
  };
  screen.onwheel = (e) => {
    e.preventDefault();
    const { x, y } = pt(e);
    if (browserViewSend({ kind: "mouse", type: "mouseWheel", x, y, button: "none", deltaX: e.deltaX, deltaY: e.deltaY, modifiers: cdpMods(e) })) state.sentMouse++;
  };
  const isPaste = (e) => (e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "v" || e.key === "V");
  screen.onkeydown = (e) => {
    // Let the browser fire paste on this focused element; onpaste sends the
    // clipboard text with Input.insertText instead of a Ctrl+V key sequence.
    if (isPaste(e)) return;
    e.preventDefault();
    const k = cdpKeyInfo(e);
    const msg = { kind: "key", type: "keyDown", key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode, nativeVirtualKeyCode: k.nativeVirtualKeyCode, modifiers: k.modifiers };
    if (k.printable) { msg.text = k.text; msg.unmodifiedText = k.text; }
    if (browserViewSend(msg)) state.sentKeys++;
  };
  screen.onkeyup = (e) => {
    if (isPaste(e)) return;
    e.preventDefault();
    const k = cdpKeyInfo(e);
    if (browserViewSend({ kind: "key", type: "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode, nativeVirtualKeyCode: k.nativeVirtualKeyCode, modifiers: k.modifiers })) state.sentKeys++;
  };
  screen.onpaste = (e) => {
    e.preventDefault();
    const text = (e.clipboardData || globalThis.clipboardData)?.getData("text") || "";
    if (text && browserViewSend({ kind: "insertText", text })) state.sentPaste++;
  };
  screen.ondragstart = (e) => e.preventDefault();
}

function connectBrowserView(b, host, btn) {
  const screen = $("#web-live-screen");
  const img = $("#web-live-img");
  const overlay = $("#web-live-overlay");
  const overlayText = $("#web-live-overlay-text");
  const liveStatus = $("#web-live-status");
  const liveDot = $("#web-live-dot");
  const cur = S.browserView;
  if (cur && cur.botId === b.id && cur.ws && (cur.ws.readyState === 0 || cur.ws.readyState === 1)) {
    cur.btn = btn;
    return;
  }
  closeBrowserView();
  const vw = Math.max(200, Math.round(screen.clientWidth || 420));
  const vh = Math.max(200, Math.round(screen.clientHeight || 640));
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/api/bots/${encodeURIComponent(b.id)}/browser/view?w=${vw}&h=${vh}`);
  const state = {
    botId: b.id, ws, vw, vh, frames: 0, sentMouse: 0, sentKeys: 0, sentPaste: 0,
    retry: null, ro: null, closed: false, fatal: false, live: false, host, btn,
  };
  S.browserView = state;
  img.removeAttribute("src");
  overlay.hidden = false;
  overlayText.textContent = `Connecting to ${b.name}…`;
  liveDot.classList.remove("on");
  liveStatus.textContent = `${b.name} · connecting`;
  window.__webViewDebug = () => {
    const s = S.browserView;
    return s ? { frames: s.frames, sentMouse: s.sentMouse, sentKeys: s.sentKeys, sentPaste: s.sentPaste, live: s.live, connected: s.ws?.readyState === 1, vw: s.vw, vh: s.vh, lastFrameAt: s.lastFrameAt, lastFrameSrcLen: s.lastFrameSrcLen, lastFrameW: s.lastFrameW, lastFrameH: s.lastFrameH } : null;
  };

  ws.onopen = () => {
    if (S.browserView !== state) return;
    // send the visible pane size after layout settles
    const w = Math.round(screen.clientWidth), h = Math.round(screen.clientHeight);
    if (w > 50 && h > 50) {
      state.vw = w; state.vh = h;
      browserViewSend({ kind: "resize", width: w, height: h });
    }
  };
  ws.onmessage = (e) => {
    if (S.browserView !== state) return;
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.kind === "browser-frame") {
      state.frames++;
      state.lastFrameAt = Date.now();
      state.lastFrameSrcLen = m.data?.length || 0;
      state.lastFrameW = m.w || 0;
      state.lastFrameH = m.h || 0;
      img.src = `data:image/jpeg;base64,${m.data}`;
      overlay.hidden = true;
      liveDot.classList.add("on");
      liveStatus.textContent = `${b.name} · live`;
      state.live = true;
    } else if (m.kind === "browser-view") {
      if (m.state === "live") {
        if (m.width) state.vw = m.width;
        if (m.height) state.vh = m.height;
        liveDot.classList.add("on");
        liveStatus.textContent = `${b.name} · live`;
      } else if (m.state === "error") {
        state.fatal = true;
        state.live = false;
        liveDot.classList.remove("on");
        liveStatus.textContent = `${b.name} · offline`;
        overlay.hidden = false;
        overlayText.textContent = m.error || `Could not start ${b.name}'s live view`;
      }
    }
  };
  ws.onclose = () => {
    if (S.browserView !== state || state.closed || state.fatal) return;
    state.live = false;
    liveDot.classList.remove("on");
    liveStatus.textContent = `${b.name} · reconnecting`;
    overlay.hidden = false;
    overlayText.textContent = `Reconnecting to ${b.name}…`;
    state.retry = setTimeout(() => {
      if (S.browserView === state && S.panels.tab === "browser" && S.active === b.id) {
        S.browserView = null;
        loadWebPane();
      }
    }, 1200);
  };
  ws.onerror = () => {};

  bindBrowserViewInput(state, screen, img);
  try {
    state.ro = new ResizeObserver(() => {
      if (S.browserView !== state) return;
      const w = Math.round(screen.clientWidth), h = Math.round(screen.clientHeight);
      if (w > 50 && h > 50 && (Math.abs(w - state.vw) > 2 || Math.abs(h - state.vh) > 2)) {
        state.vw = w; state.vh = h;
        browserViewSend({ kind: "resize", width: w, height: h });
      }
    });
    state.ro.observe(screen);
  } catch {}
}

async function loadWebPane() {
  const b = currentBot();
  const live = $("#web-live");
  const card = $("#web-card");
  const title = $("#web-title");
  const note = $("#web-note");
  const btn = $("#web-dedicated");
  if (!b?.web?.url) {
    closeBrowserView();
    live.hidden = true;
    card.hidden = false;
    title.textContent = "Browser";
    note.textContent = b
      ? `${b.name} is a ${b.type === "api-pi" ? "API" : b.type} bot — it has no dedicated browser window of its own.`
      : "Pick a web bot to open its live browser view.";
    return;
  }

  const host = (() => { try { return new URL(b.web.url).hostname.replace(/^www\./, ""); } catch { return b.web.url; } })();
  if (S.panels.tab !== "browser") {
    if (S.browserView && S.browserView.botId !== b.id) closeBrowserView();
    return;
  }
  if (S.browserView && S.browserView.botId !== b.id) closeBrowserView();
  card.hidden = true;
  live.hidden = false;
  btn.disabled = false;

  btn.onclick = async () => {
    btn.disabled = true;
    try {
      const r = await api(`/api/bots/${b.id}/browser`, { body: {} });
      if (!r.ok) {
        toast(`Could not open ${b.name}: ${r.error || "Chromium failed to start"}`, "err");
        return;
      }
      toast(r.alreadyRunning ? `Focused ${b.name}'s window` : `Opened ${b.name} in a dedicated window`);
      // If the live connection was offline, retry it after the window is up.
      if (S.active === b.id && S.panels.tab === "browser" && (!S.browserView || !S.browserView.live)) {
        closeBrowserView();
        loadWebPane();
      }
    } catch (e) {
      toast(`Could not open ${b.name}: ${e.message}`, "err");
    } finally {
      btn.disabled = false;
    }
  };
  connectBrowserView(b, host, btn);
}
// ── boot ──────────────────────────────────────────────────────────────
async function primeLanePreview() {
  // Only ever show a capture we have actually decoded — a broken <img> is worse
  // than the empty state, so we load it off-screen first and check naturalWidth.
  try {
    const comp = await api("/api/computer");
    if (!comp.preview) return;
    const url = "/media/lane-tests/obscura-test.png";
    const r = await fetch(url, { method: "HEAD" });
    if (!r.ok) return;
    const probe = new Image();
    const ok = await new Promise((res) => {
      probe.onload = () => res(probe.naturalWidth > 8 && probe.naturalHeight > 8);
      probe.onerror = () => res(false);
      probe.src = url;
    });
    if (!ok) return;
    const prev = document.getElementById("screen-preview");
    if (prev && !prev.querySelector("img")) {
      const img = document.createElement("img");
      img.src = url;
      img.alt = "";
      prev.innerHTML = "";
      prev.appendChild(img);
      const badge = document.getElementById("lane-badge");
      if (badge) { badge.textContent = "Obscura"; badge.classList.add("browser"); }
    }
  } catch {}
}

async function boot() {
  connect();
  bindChrome();
  ensureAuxUi();
  const [{ bots }, { drivers }, { lanes }, voice] = await Promise.all([
    api("/api/bots"), api("/api/drivers"), api("/api/lanes"), api("/api/voice/config").catch(() => null),
  ]);
  if (voice) S.voice = { ...S.voice, ...voice };
  S.drivers = drivers;
  S.lanes = lanes;
  S.bots = bots;
  renderBots();
  renderHead();
  renderRoutines();
  loadNeeds();
  loadCronRoutines();
  if (bots.length) await selectBot(bots[0].id);
  else { renderThread(); openOnboard(); }
  pollHealth();
  primeLanePreview();
  renderAccountRow();
  // Synchronisation hook for live verification (reload wait); harmless in normal UI.
  window.__appReady = true;
}

function renderAccountRow() {
  const row = document.getElementById("account-row");
  if (!row) return;
  const who = S.settings.account || "You";
  row.innerHTML = "";
  const av = el("span", "acct-av", who.slice(0, 1).toUpperCase());
  row.append(av, el("span", "acct-name", who));
  const an = document.getElementById("account-name");
  if (an) an.textContent = who;
}

function bindChrome() {
  $("#btn-add-bot").onclick = () => openAddBot();
  const openSearch = () => {
    document.querySelector(".side-search-wrap")?.classList.add("open");
    $("#bot-search")?.focus();
  };
  $("#btn-focus-search")?.addEventListener("click", openSearch);
  const search = $("#bot-search");
  if (search) {
    search.addEventListener("input", () => {
      BOT_QUERY = search.value.trim().toLowerCase();
      renderBots();
    });
    document.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openSearch();
      }
    });
  }
  $("#side-needs")?.addEventListener("click", toggleNeeds);
  $("#needs-close")?.addEventListener("click", closeNeeds);
  $("#needs-refresh")?.addEventListener("click", loadNeeds);
  $("#needs-scrim")?.addEventListener("click", (e) => { if (e.target.id === "needs-scrim") closeNeeds(); });
  document.querySelectorAll(".ed-routines button").forEach((b) => b.addEventListener("click", () => openRoutineDialog()));
  $("#btn-attach").onclick = () => toast("Attach: drop a file path into the message for now.");
  $("#btn-mic")?.addEventListener("click", toggleRecording);
  $("#foot-add-btn")?.addEventListener("click", () => openAddBot());
  $("#foot-label")?.addEventListener("click", () => openSettings());
  $("#foot-menu-btn")?.addEventListener("click", () => {
    const pop = $("#foot-pop");
    if (pop) pop.hidden = !pop.hidden;
  });
  $("#btn-first-bot")?.addEventListener("click", () => openAddBot());
  $("#btn-send").onclick = submit;
  $("#input").addEventListener("input", (e) => autosize(e.target));
  $("#input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  });
  $("#btn-stop").onclick = () => {
    if (S.active) send({ kind: "stop", botId: S.active });
  };
  $("#btn-edit").onclick = () => S.active && openBotEditor(S.active);
  $("#btn-panel").onclick = () => {
    document.getElementById("app").classList.toggle("panel-hidden");
  };
  $$(".tab").forEach((t) => (t.onclick = () => switchPanel(t.dataset.tab)));
  $$(".side-link").forEach((b) => {
    b.onclick = () => {
      const what = b.dataset.open;
      if (what === "settings") openSettings();
      if (what === "plugins") openPlugins();
      if (what === "groups") openGroups();
      if (what === "needs") openNeeds();
      if (what === "routines") openRoutineDialog();
    };
  });
  document.addEventListener("keydown", (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === "Escape") {
      if (recorder?.state === "recording") { cancelRecording = true; recorder.stop(); }
      closeModal();
      closeNeeds();
      window.__closePlugins?.();
      closeNotifications();
      closeShortcuts();
    }
    if (e.key === "n" && mod && !e.shiftKey) {
      e.preventDefault();
      openAddBot();
    }
    if (e.key.toLowerCase() === "u" && mod && e.shiftKey) {
      e.preventDefault();
      toggleNotifications();
    }
    if (e.key.toLowerCase() === "w" && mod && e.shiftKey) {
      e.preventDefault();
      toggleNeeds();
    }
    if (e.key === "/" && mod) {
      e.preventDefault();
      toggleShortcuts();
    }
    if (e.key === "?" && !isEditable(e.target) && !mod) {
      e.preventDefault();
      toggleShortcuts();
    }
    if (e.key.toLowerCase() === "m" && mod && e.shiftKey) {
      e.preventDefault();
      $("#input")?.focus();
    }
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      switchBotBy(e.key === "ArrowUp" ? -1 : 1);
    }
  });
}

async function pollHealth() {
  try {
    const h = await api("/api/health");
    const mb = (h.rss / 1024 / 1024).toFixed(0);
    $("#ram").textContent = `core ${mb} MB · ${h.bots} bots`;
  } catch {
    $("#ram").textContent = "core offline";
  }
  setTimeout(pollHealth, 5000);
}

// ── helpers ───────────────────────────────────────────────────────────
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function pretty(o) {
  if (o == null) return "";
  if (typeof o === "string") return o;
  return JSON.stringify(o, null, 2);
}
function renderMarkdown(t) {
  const s = escapeHtml(t);
  return s
    .replace(/```([\s\S]*?)```/g, (_, code) => `<pre>${code.trim()}</pre>`)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
    .replace(/^### (.*)$/gm, "<b>$1</b>")
    .replace(/^## (.*)$/gm, "<b>$1</b>");
}
function toast(text, kind) {
  const t = el("div", "status-line " + (kind === "err" ? "err" : "ok"), text);
  t.style.cssText = "position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:var(--bg-2);border:1px solid var(--line);padding:9px 14px;border-radius:10px;z-index:99;max-width:70vw;pointer-events:none";
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 4200);
}

function pushDm(ev) {
  if (ev.to === S.active || ev.from === S.active) {
    pushNotice(`DM ${ev.fromName} → ${ev.toName}: ${ev.text.slice(0, 160)}`, "info");
  }
}
function pushGroupSystem(ev) {
  pushNotice(ev.text, "warn");
}
function pushCouncil(ev) {
  if (ev.phase === "round") {
    const avg = ev.scores?.avg?.toFixed?.(2) ?? "—";
    pushNotice(`Council round ${ev.round}: avg ${avg}/10`, "info");
  }
  if (ev.phase === "done") pushNotice(`Council finished — ${ev.passed ? "target reached" : "stopped"}`, ev.passed ? "info" : "warn");
}


// ── Needs-you canvas (Item A) ─────────────────────────────────────────

async function loadNeeds() {
  try {
    const n = await api("/api/needs");
    if (n && typeof n === "object") {
      S.needs = n;
      renderNeedsBadge();
      if (S.needsOpen) renderNeeds();
    }
  } catch {}
}

function renderNeedsBadge() {
  const badge = $("#needs-badge");
  const n = Number(S.needs?.badge ?? S.needs?.count ?? 0) || 0;
  if (!badge) return;
  badge.hidden = n <= 0;
  badge.textContent = n > 99 ? "99+" : String(n);
  const sub = $("#needs-sub");
  if (sub) {
    const b = S.needs?.blocked?.length || 0;
    const w = S.needs?.working?.length || 0;
    const u = S.needs?.unread?.length || 0;
    sub.textContent = (b || w || u) ? "Live across all bots" : "Nothing waiting";
  }
}

function openNeeds() {
  const scrim = $("#needs-scrim");
  if (!scrim) return;
  scrim.hidden = false;
  S.needsOpen = true;
  renderNeedsBadge();
  renderNeeds();
  loadNeeds();
}
function closeNeeds() {
  const scrim = $("#needs-scrim");
  if (scrim) scrim.hidden = true;
  S.needsOpen = false;
}
function toggleNeeds() {
  if (S.needsOpen) closeNeeds(); else openNeeds();
}

function handleDeliveryEvent(ev) {
  const rec = ev?.delivery;
  if (!rec) return;
  if (["accepted", "replied", "failed"].includes(rec.state)) removePendingDelivery(rec.id);
  if (rec.state === "failed") {
    const b = S.bots.find((x) => x.id === rec.botId);
    notify({ title: "Send failed", text: `${b?.name || rec.botId}: ${rec.error || "delivery failed"}`, botId: rec.botId, level: "error" });
  }
  loadNeeds();
}

function botName(botId) {
  return S.bots.find((b) => b.id === botId)?.name || "Unknown bot";
}

function needsCardEl({ cls = "", tag = "", tagCls = "", who = "", when = "", text = "", meta = "", metaCls = "", clickable = false, onClick = null }) {
  const card = el("div", `needs-card ${cls}${clickable ? " clickable" : ""}`);
  const top = el("div", "needs-card-top");
  if (who) top.appendChild(el("span", "needs-who", who));
  if (tag) top.appendChild(el("span", `needs-tag ${tagCls}`, tag));
  if (when) top.appendChild(el("span", "needs-when", relTime(when) || when));
  card.appendChild(top);
  if (text) card.appendChild(el("div", "needs-text clamp", text));
  if (meta) card.appendChild(el("div", "needs-meta" + (metaCls ? " " + metaCls : ""), meta));
  if (clickable && onClick) card.onclick = onClick;
  return card;
}

function needsSection(body, title, items, renderer, count = items.length, tone = "") {
  if (!items.length) return;
  const sec = el("section", "needs-section");
  const head = el("div", "needs-section-title");
  head.append(el("span", "", title), el("span", "n" + (tone ? " " + tone : ""), String(count)));
  sec.appendChild(head);
  const list = el("div", "needs-list");
  for (const item of items) list.appendChild(renderer(item));
  sec.appendChild(list);
  body.appendChild(sec);
}

function renderNeeds() {
  const body = $("#needs-body");
  if (!body) return;
  renderNeedsBadge();
  body.innerHTML = "";
  const n = S.needs || { blocked: [], working: [], unread: [], rooms: [], artifacts: [] };

  // 1. Blocked / failed / waiting for approval — always first.
  const blocked = [...(n.blocked || [])].sort((a, b) => {
    const order = { approval: 0, "delivery-failed": 1, "routine-failed": 2 };
    return (order[a.kind] ?? 9) - (order[b.kind] ?? 9);
  });
  if (blocked.length) {
    const sec = el("section", "needs-section");
    const head = el("div", "needs-section-title");
    head.append(el("span", "", "Blocked"), el("span", "n danger", String(blocked.length)));
    sec.appendChild(head);
    const list = el("div", "needs-list");
    for (const item of blocked) {
      let card;
      if (item.kind === "approval") {
        card = needsCardEl({
          cls: "blocked approval", tag: "Approval", tagCls: "warn", who: botName(item.botId), when: item.at || item.createdAt,
          text: item.title || item.tool || "A bot wants permission",
          meta: [item.tool ? `tool: ${item.tool}` : "", item.detail || ""].filter(Boolean).join(" · "),
        });
        const actions = el("div", "needs-actions");
        const allow = el("button", "needs-btn primary", "Allow");
        allow.onclick = async (e) => { e.stopPropagation(); await decideApproval(item.id, "allow"); };
        const deny = el("button", "needs-btn danger", "Deny");
        deny.onclick = async (e) => { e.stopPropagation(); await decideApproval(item.id, "deny"); };
        actions.append(allow, deny);
        card.appendChild(actions);
      } else if (item.kind === "delivery-failed") {
        const stopped = item.error === "stopped";
        card = needsCardEl({
          cls: "blocked", tag: stopped ? "Stopped" : "Failed", tagCls: stopped ? "warn" : "err",
          who: item.botName || botName(item.botId), when: item.failedAt || item.at || item.updatedAt || item.createdAt,
          text: item.text || "", meta: stopped ? "Stopped before a reply was sent" : (item.error || "Delivery failed"), metaCls: stopped ? "warn" : "err",
        });
        const actions = el("div", "needs-actions");
        const retry = el("button", "needs-btn primary", "Retry");
        retry.onclick = async (e) => {
          e.stopPropagation();
          retry.disabled = true;
          try {
            const out = await api(`/api/deliveries/${encodeURIComponent(item.deliveryId || item.id)}/retry`, { method: "POST", body: { botId: item.botId } });
            const convId = (out?.delivery || out?.record)?.conversationId || item.conversationId || null;
            toast("Retrying — same delivery id");
            if (S.needsOpen) closeNeeds();
            try { await selectBot(item.botId, { conversationId: convId }); } catch {}
            loadNeeds();
          } catch (err) { retry.disabled = false; toast(String(err?.message || err), "err"); }
        };
        const dismiss = el("button", "needs-btn", "Dismiss");
        dismiss.onclick = async (e) => {
          e.stopPropagation();
          try {
            await api(`/api/deliveries/${encodeURIComponent(item.deliveryId || item.id)}/dismiss`, { method: "POST", body: { botId: item.botId } });
            loadNeeds();
          } catch (err) { toast(String(err?.message || err), "err"); }
        };
        actions.append(retry, dismiss);
        card.appendChild(actions);
      } else {
        card = needsCardEl({
          cls: "blocked", tag: item.kind === "routine-failed" ? "Routine failed" : "Blocked", tagCls: "err",
          who: item.botName || botName(item.botId), when: item.at || item.createdAt || item.lastRunAt,
          text: item.name || item.title || "Routine failed",
          meta: item.summary || item.error || item.lastResult || "", metaCls: "err",
        });
        const actions = el("div", "needs-actions");
        const open = el("button", "needs-btn", "Open chat");
        open.onclick = (e) => {
          e.stopPropagation();
          closeNeeds();
          selectBot(item.botId, { conversationId: item.conversationId || undefined });
        };
        actions.appendChild(open);
        card.appendChild(actions);
      }
      list.appendChild(card);
    }
    sec.appendChild(list);
    body.appendChild(sec);
  }

  // 2. Working now (live queue / busy bots).
  needsSection(body, "Working now", n.working || [], (item) => {
    const card = needsCardEl({
      cls: "working", tag: "Working", tagCls: "info", who: item.botName || botName(item.botId), when: item.startedAt || item.since,
      text: item.activity || item.text || "Working…",
      meta: item.queueDepth ? `${item.queueDepth} queued behind this turn` : "currently running", 
    });
    const actions = el("div", "needs-actions");
    const stop = el("button", "needs-btn danger", "Stop");
    stop.onclick = async (e) => {
      e.stopPropagation();
      stop.disabled = true;
      try {
        await api("/api/stop", { method: "POST", body: { botId: item.botId } });
        toast(`Stopped ${botName(item.botId)}`);
        loadNeeds();
      } catch (err) { stop.disabled = false; toast(String(err?.message || err), "err"); }
    };
    actions.appendChild(stop);
    card.appendChild(actions);
    return card;
  }, (n.working || []).length, "accent");

  // 3. Unread assistant replies.
  needsSection(body, "Unread", n.unread || [], (item) => {
    const card = needsCardEl({
      cls: "unread", tag: "Unread", tagCls: "info", who: item.botName || botName(item.botId), when: item.at,
      text: item.text || item.preview || "(reply)",
      clickable: true,
      onClick: async () => {
        const conv = item.conversationId || S.conversation;
        closeNeeds();
        try { await api("/api/needs/read", { method: "POST", body: { botId: item.botId, conversationId: conv, upTo: item.messageId || item.id } }); } catch {}
        selectBot(item.botId, { conversationId: conv, scrollMessageId: item.messageId || item.id });
        setTimeout(loadNeeds, 400);
      },
    });
    return card;
  }, (n.unread || []).length, "accent");

  // 4. Rooms: group chats / goal threads with bot statuses.
  if ((n.rooms || []).length) {
    const sec = el("section", "needs-section");
    const head = el("div", "needs-section-title");
    head.append(el("span", "", "Rooms & goals"), el("span", "n", String(n.rooms.length)));
    sec.appendChild(head);
    const list = el("div", "needs-list");
    for (const room of n.rooms) {
      const box = el("div", "needs-room");
      const title = el("b", "", room.name || "Group");
      box.appendChild(title);
      if (room.goal) box.appendChild(el("div", "needs-room-goal", room.goal));
      const tasks = room.tasks || room.bots || [];
      for (const t of tasks) {
        const row = el("div", "needs-task");
        row.append(el("span", "", botName(t.botId || t.id || t)), el("span", "", t.status || t.state || ""));
        box.appendChild(row);
      }
      if (room.lastText || room.lastReply) box.appendChild(el("div", "needs-meta", room.lastText || room.lastReply));
      list.appendChild(box);
    }
    sec.appendChild(list);
    body.appendChild(sec);
  }

  // 5. Artifacts gallery across chats.
  if ((n.artifacts || []).length) {
    const sec = el("section", "needs-section");
    const head = el("div", "needs-section-title");
    head.append(el("span", "", "Artifacts"), el("span", "n", String(n.artifacts.length)));
    sec.appendChild(head);
    const grid = el("div", "needs-artifacts");
    for (const a of n.artifacts) {
      const btn = el("button", "needs-artifact");
      btn.type = "button";
      const title = el("b", "");
      title.append(el("span", "art-pill", artifactGlyph(a)), el("span", "art-name", a.name || a.relPath || "file"));
      btn.append(title, el("span", "", `${botName(a.botId)} · ${a.size != null ? fmtSize(a.size) : ""}`));
      btn.onclick = () => openArtifactModal(a);
      grid.appendChild(btn);
    }
    sec.appendChild(grid);
    body.appendChild(sec);
  }

  if (!body.children.length) {
    body.appendChild(el("div", "needs-empty", "Nothing needs you. Failed sends, live work, unread replies and room work show up here."));
  }
}

async function decideApproval(id, decision) {
  try {
    await api(`/api/approvals/${encodeURIComponent(id)}`, { method: "POST", body: { decision } });
    toast(decision === "allow" ? "Approved" : "Denied");
  } catch (err) { toast(String(err?.message || err), "err"); }
  loadNeeds();
}

function artifactGlyph(a) {
  const ext = String(a?.name || a?.relPath || "").toLowerCase().split(".").pop();
  return ext && ext !== String(a?.name || a?.relPath || "").toLowerCase() ? ext.slice(0, 4).toUpperCase() : "FILE";
}

function openArtifactModal(a) {
  const url = a.url || `/api/artifacts/open?botId=${encodeURIComponent(a.botId)}&relPath=${encodeURIComponent(a.relPath)}`;
  const ext = String(a.relPath || a.name || "").toLowerCase().split(".").pop();
  const isImg = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"].includes(ext);
  const isText = ["txt", "md", "json", "csv", "log", "js", "mjs", "html", "css", "py", "sh", "yml", "yaml"].includes(ext);
  openModal({
    title: a.name || a.relPath || "Artifact",
    body: (root) => {
      const meta = el("div", "muted", `${botName(a.botId)} · ${a.relPath}${a.size != null ? ` · ${fmtSize(a.size)}` : ""}`);
      meta.style.cssText = "font-size:12px;margin-bottom:10px";
      root.appendChild(meta);
      const urlLine = el("div", "mobile-url", url);
      urlLine.style.marginBottom = "10px";
      root.appendChild(urlLine);
      if (isImg) {
        const img = document.createElement("img");
        img.src = url; img.alt = a.name || "artifact";
        img.style.cssText = "max-width:100%;border-radius:10px;border:1px solid var(--line);display:block";
        root.appendChild(img);
      } else if (isText) {
        const pre = el("pre", "", "Loading…");
        pre.style.cssText = "max-height:46vh;overflow:auto;background:var(--bg-1);border:1px solid var(--line);border-radius:10px;padding:10px;font-size:12px;white-space:pre-wrap";
        root.appendChild(pre);
        fetch(url).then((r) => r.text()).then((t) => { pre.textContent = t.slice(0, 20000); }).catch(() => { pre.textContent = "Could not load preview."; });
      } else {
        root.appendChild(el("div", "needs-empty", "Binary file — use Reveal in Files to open it from the workspace folder."));
      }
    },
    actions: [
      { label: "Reveal in Files", onClick: () => { closeModal(); revealArtifact(a); } },
    ],
  });
}

async function revealArtifact(a) {
  await selectBot(a.botId);
  switchPanel("files");
  const rel = String(a.relPath || "");
  const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ".";
  loadFiles(dir || ".");
}

// ── Routines dialog (Item D) ───────────────────────────────────────────
async function openRoutineDialog(existing = null) {
  const r = existing || {};
  const mode = r.schedule?.type === "every" ? "every" : "cron";
  const draft = {
    botId: r.botId || S.active || S.bots[0]?.id || "",
    name: r.name || "",
    scheduleType: mode,
    cron: r.schedule?.type === "cron" ? r.schedule.expr : "*/15 * * * *",
    everyMinutes: r.schedule?.type === "every" ? r.schedule.minutes : 15,
    prompt: r.prompt || "",
    enabled: r.enabled !== false,
    overlap: r.overlap || "skip",
    missed: r.missed || "run_once",
    maxRuntimeSec: r.maxRuntimeSec || 300,
  };
  let history = [];
  if (r.id) {
    try { history = (await api(`/api/routines/${encodeURIComponent(r.id)}`)).history || []; } catch {}
  }
  openModal({
    title: r.id ? "Edit routine" : "Create routine",
    body: (root) => {
      const form = el("div", "routine-form");
      const botSel = document.createElement("select");
      for (const b of S.bots) { const o = document.createElement("option"); o.value = b.id; o.textContent = b.name || b.id; botSel.appendChild(o); }
      botSel.value = draft.botId;
      botSel.onchange = () => { draft.botId = botSel.value; };
      const botLabel = el("label"); botLabel.append("Bot", botSel); form.appendChild(botLabel);

      const nameIn = document.createElement("input");
      nameIn.type = "text"; nameIn.placeholder = "Morning summary"; nameIn.value = draft.name;
      nameIn.oninput = () => { draft.name = nameIn.value; };
      const nameLabel = el("label"); nameLabel.append("Name", nameIn); form.appendChild(nameLabel);

      const row = el("div", "rf-row");
      const typeSel = document.createElement("select");
      for (const [v, t] of [["cron", "Cron (5 fields, local time)"], ["every", "Every N minutes"]]) { const o = document.createElement("option"); o.value = v; o.textContent = t; typeSel.appendChild(o); }
      typeSel.value = draft.scheduleType;
      const typeLabel = el("label"); typeLabel.append("Schedule type", typeSel);
      const schedLabel = el("label");
      const cronIn = document.createElement("input");
      cronIn.type = "text"; cronIn.placeholder = "*/15 * * * *"; cronIn.value = draft.cron;
      cronIn.oninput = () => { draft.cron = cronIn.value; };
      const everyIn = document.createElement("input");
      everyIn.type = "number"; everyIn.min = "1"; everyIn.value = String(draft.everyMinutes);
      everyIn.oninput = () => { draft.everyMinutes = Number(everyIn.value) || 1; };
      const hint = el("span", "rf-hint");
      const schedHead = el("span", "rf-head", "Cron expression");
      const paintSched = () => {
        if (draft.scheduleType === "cron") {
          schedHead.textContent = "Cron expression";
          schedLabel.replaceChildren(schedHead, cronIn, hint);
          hint.textContent = "minute hour day month weekday — e.g. 0 9 * * 1-5 (weekdays 09:00)";
        } else {
          schedHead.textContent = "Interval (minutes)";
          schedLabel.replaceChildren(schedHead, everyIn, hint);
          hint.textContent = "Minimum once per minute.";
        }
      };
      typeSel.onchange = () => { draft.scheduleType = typeSel.value; paintSched(); };
      paintSched();
      row.append(typeLabel, schedLabel);
      form.appendChild(row);

      const promptArea = document.createElement("textarea");
      promptArea.placeholder = "Prompt the bot runs in its chat…"; promptArea.value = draft.prompt;
      promptArea.oninput = () => { draft.prompt = promptArea.value; };
      const promptLabel = el("label"); promptLabel.append("Prompt", promptArea); form.appendChild(promptLabel);

      const row2 = el("div", "rf-row");
      const overlapSel = document.createElement("select");
      for (const [v, t] of [["skip", "Skip if still running"], ["queue", "Queue behind current run"]]) { const o = document.createElement("option"); o.value = v; o.textContent = t; overlapSel.appendChild(o); }
      overlapSel.value = draft.overlap; overlapSel.onchange = () => { draft.overlap = overlapSel.value; };
      const overlapLabel = el("label"); overlapLabel.append("Overlap policy", overlapSel);
      const missedSel = document.createElement("select");
      for (const [v, t] of [["run_once", "Run once on wake"], ["skip", "Skip missed runs"]]) { const o = document.createElement("option"); o.value = v; o.textContent = t; missedSel.appendChild(o); }
      missedSel.value = draft.missed; missedSel.onchange = () => { draft.missed = missedSel.value; };
      const missedLabel = el("label"); missedLabel.append("Missed runs", missedSel);
      row2.append(overlapLabel, missedLabel);
      form.appendChild(row2);

      const row3 = el("div", "rf-row");
      const maxIn = document.createElement("input");
      maxIn.type = "number"; maxIn.min = "5"; maxIn.value = String(draft.maxRuntimeSec);
      maxIn.oninput = () => { draft.maxRuntimeSec = Number(maxIn.value) || 300; };
      const maxLabel = el("label"); maxLabel.append("Max runtime (seconds)", maxIn);
      const statusLabel = el("label"); statusLabel.append("Status");
      const checkLabel = el("span"); checkLabel.className = "rf-check";
      const enabledText = el("span", "", "Enabled");
      const enabledBtn = el("button", "set-switch" + (draft.enabled ? " on" : ""));
      enabledBtn.type = "button"; enabledBtn.setAttribute("aria-label", "Routine enabled"); enabledBtn.innerHTML = "<span></span>";
      enabledBtn.onclick = () => { draft.enabled = !draft.enabled; enabledBtn.classList.toggle("on", draft.enabled); };
      checkLabel.append(enabledText, enabledBtn);
      statusLabel.append(checkLabel);
      row3.append(maxLabel, statusLabel);
      form.appendChild(row3);
      root.appendChild(form);

      if (r.id) {
        const meta = el("div", "needs-meta");
        meta.style.marginTop = "12px";
        meta.textContent = `Last run: ${r.lastRunAt ? new Date(r.lastRunAt).toLocaleString() : "never"} · ${r.lastStatus || "—"}${r.lastResult ? ` · ${r.lastResult}` : ""}`;
        root.appendChild(meta);
        if (history.length) {
          const hist = el("div", "routine-history");
          for (const h of history.slice(-5).reverse()) {
            const line = el("div", "", `${new Date(h.at || h.startedAt || Date.now()).toLocaleString()} · ${h.event || h.status || ""} ${h.status && h.event !== h.status ? h.status : ""}${h.summary ? ` · ${h.summary}` : ""}`);
            hist.appendChild(line);
          }
          root.appendChild(hist);
        }
      }
    },
    actions: [
      ...(r.id ? [
        {
          label: "Run now", ghost: true, onClick: async () => {
            try { await api(`/api/routines/${encodeURIComponent(r.id)}/run`, { method: "POST", body: {} }); toast("Routine started"); }
            catch (e) { toast(String(e?.message || e), "err"); }
            return false;
          },
        },
        {
          label: "Delete", danger: true, onClick: async () => {
            try { await api(`/api/routines/${encodeURIComponent(r.id)}`, { method: "DELETE" }); toast("Routine deleted"); loadCronRoutines(); loadNeeds(); return true; }
            catch (e) { toast(String(e?.message || e), "err"); return false; }
          },
        },
      ] : []),
      { label: "Cancel", ghost: true, onClick: () => true },
      {
        label: r.id ? "Save" : "Create routine", primary: true, onClick: async () => {
          if (!draft.botId) { toast("Pick a bot.", "err"); return false; }
          if (!draft.name.trim()) { toast("Name is required.", "err"); return false; }
          if (!draft.prompt.trim()) { toast("Prompt is required.", "err"); return false; }
          const payload = {
            botId: draft.botId, name: draft.name.trim(), prompt: draft.prompt.trim(), enabled: draft.enabled,
            schedule: draft.scheduleType === "every" ? { type: "every", minutes: Number(draft.everyMinutes) || 1 } : { type: "cron", expr: draft.cron.trim() },
            overlap: draft.overlap, missed: draft.missed, maxRuntimeSec: Number(draft.maxRuntimeSec) || 300,
          };
          try {
            if (r.id) await api(`/api/routines/${encodeURIComponent(r.id)}`, { method: "PATCH", body: payload });
            else await api("/api/routines", { method: "POST", body: payload });
            toast(r.id ? "Routine saved" : "Routine created");
            loadCronRoutines(); loadNeeds();
            return true;
          } catch (e) { toast(String(e?.message || e), "err"); return false; }
        },
      },
    ],
  });
}

// ── Vault settings pane (Item C) ───────────────────────────────────────
async function renderVaultPane(r) {
  r.innerHTML = `<div class="set-title">Vault</div><div class="set-card set-pad"><b>Encrypted secrets</b><p>Loading vault…</p></div>`;
  let status;
  try { status = await api("/api/vault"); }
  catch (e) { r.innerHTML = `<div class="set-title">Vault</div><div class="set-card set-pad"><b>Vault unavailable</b><p>${escapeHtml(String(e?.message || e))}</p></div>`; return; }
  const secrets = status.secrets || [];
  const bots = S.bots || [];
  const fmt = (ts) => (ts ? new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "never");
  const allowedFor = (name) => {
    const names = bots.filter((b) => {
      const list = Array.isArray(b.vault) ? b.vault : Array.isArray(b.secrets) ? b.secrets : [];
      return list.includes("*") || list.includes(name);
    }).map((b) => b.name || b.id);
    return names.length ? names.join(", ") : "not allowed for any bot";
  };
  let h = `<div class="set-title">Vault</div>`;
  if (status.keySource === "file" || status.warning) {
    h += `<div class="set-card set-pad vault-warning"><b>Master key is a local file</b><p>${escapeHtml(status.warning || "Master key stored in data/vault/key (mode 0600). Install libsecret / secret-tool or age for OS-backed protection.")}</p></div>`;
  } else {
    h += `<div class="set-card set-pad"><b>Master key</b><p>Backed by ${escapeHtml(status.keySource || "system keychain")}. Values are encrypted with AES-256-GCM and never shown again after saving.</p></div>`;
  }
  h += `<div class="set-sec vault-sec">Add or replace a secret</div>
    <div class="set-card vault-form">
      <label class="vault-field vault-field-name"><span>Secret name</span><input name="name" type="text" placeholder="MY_API_KEY" autocomplete="off" spellcheck="false" aria-label="Secret name" /></label>
      <label class="vault-field vault-field-value"><span>Value (write-only)</span><input name="value" type="password" placeholder="Paste a value" autocomplete="new-password" aria-label="Secret value" /></label>
      <button class="set-btn" data-vault-add>Save secret</button>
    </div>`;
  h += `<div class="set-sec vault-sec">Secrets (${secrets.length}) — names only</div><div class="set-card" id="vault-secret-list">`;
  if (!secrets.length) h += `<div class="set-pad"><p>No secrets stored yet.</p></div>`;
  for (const s of secrets) {
    h += `<div class="vault-row" data-name="${escapeHtml(s.name)}">
      <div class="v-main"><div class="v-name">${escapeHtml(s.name)}</div>
        <div class="v-meta">updated ${fmt(s.updatedAt)} · last used ${fmt(s.lastUsedAt)}</div>
        <div class="v-allow">allowlist: <b>${escapeHtml(allowedFor(s.name))}</b></div></div>
      <button class="set-btn vault-del" data-vault-del="${escapeHtml(s.name)}">Delete</button>
    </div>`;
  }
  h += `</div>`;
  h += `<div class="set-sec vault-sec">Per-bot allowlist</div><div class="set-card" id="vault-allowlist">`;
  if (!bots.length) h += `<div class="set-pad"><p>No bots yet.</p></div>`;
  for (const b of bots) {
    const list = Array.isArray(b.vault) ? b.vault : Array.isArray(b.secrets) ? b.secrets : [];
    h += `<div class="vault-row allow-row" data-bot="${escapeHtml(b.id)}">
      <div class="v-main"><div class="v-name" style="font-family:inherit">${escapeHtml(b.name || b.id)}</div>
        <div class="v-meta">Secret names this bot may use via vault_use, comma separated, or * for all.</div></div>
      <div class="vault-allow-edit">
        <input class="mobile-input vault-allow-input" type="text" value="${escapeHtml(list.join(", "))}" placeholder="e.g. GROQ_API_KEY" aria-label="Allowlist for ${escapeHtml(b.name || b.id)}" />
        <button class="set-btn" data-allow-save="${escapeHtml(b.id)}">Save allowlist</button>
      </div>
    </div>`;
  }
  h += `</div><div class="set-tail"></div>`;
  r.innerHTML = h;

  const nameIn = r.querySelector('.vault-form input[name="name"]');
  const valIn = r.querySelector('.vault-form input[name="value"]');
  r.querySelector("[data-vault-add]").onclick = async () => {
    const name = nameIn.value.trim().toUpperCase();
    const value = valIn.value;
    if (!name || !value) { toast("Enter a name and a value.", "err"); return; }
    try {
      await api("/api/vault", { method: "POST", body: { name, value } });
      nameIn.value = ""; valIn.value = "";
      toast(`Saved ${name}`);
      renderVaultPane(r);
    } catch (e) { valIn.value = ""; toast(String(e?.message || e), "err"); }
  };
  r.querySelectorAll("[data-vault-del]").forEach((btn) => {
    btn.onclick = async () => {
      const name = btn.dataset.vaultDel;
      try {
        await api(`/api/vault/${encodeURIComponent(name)}`, { method: "DELETE" });
        toast(`Deleted ${name}`);
        renderVaultPane(r);
      } catch (e) { toast(String(e?.message || e), "err"); }
    };
  });
  r.querySelectorAll("[data-allow-save]").forEach((btn) => {
    btn.onclick = async () => {
      const botId = btn.dataset.allowSave;
      const input = r.querySelector(`.vault-row[data-bot="${CSS.escape(botId)}"] .vault-allow-input`);
      const raw = (input?.value || "").trim();
      const vault = raw ? raw.split(",").map((x) => x.trim().toUpperCase()).filter(Boolean) : [];
      try {
        const { bot } = await api(`/api/bots/${encodeURIComponent(botId)}`, { method: "PATCH", body: { vault } });
        const idx = S.bots.findIndex((b) => b.id === botId);
        if (idx >= 0 && bot) S.bots[idx] = { ...S.bots[idx], ...bot };
        toast("Allowlist saved");
        renderVaultPane(r);
      } catch (e) { toast(String(e?.message || e), "err"); }
    };
  });
}

// ── Mobile access settings pane (Item E) ───────────────────────────────
async function renderMobilePane(r) {
  r.innerHTML = `<div class="set-title">Mobile access</div><div class="set-card set-pad"><b>Phone access</b><p>Checking tailnet listener…</p></div>`;
  let st;
  try { st = await api("/api/mobile"); }
  catch (e) { r.innerHTML = `<div class="set-title">Mobile access</div><div class="set-card set-pad"><b>Unavailable</b><p>${escapeHtml(String(e?.message || e))}</p></div>`; return; }
  const ip = st.tailscaleIp || "100.x.y.z";
  const port = location.port || "7787";
  const base = st.urls?.[0] || `http://${ip}:${port}/m/`;
  let h = `<div class="set-title">Mobile access</div>`;
  h += `<div class="set-card set-pad mobile-card">
      <div class="set-trow mobile-long"><div><b>Phone access (Tailscale only)</b>
        <p>Off by default. Binds a second listener on your tailnet IP only — never the public internet. Token required on every request.</p></div>
        <button class="set-switch mobile-switch ${st.enabled ? "on" : ""}" id="mobile-toggle" aria-label="Enable phone access"><span></span></button></div>
      <div class="mobile-status"><span class="mobile-live ${st.enabled ? "" : "off"}"><i></i>${st.enabled ? (st.listening ? "Live" : "Enabled") : "Off"}</span><span>${st.enabled ? (st.listening ? "listening on the tailnet" : "enabled (tailnet interface not bound)") : "tailnet listener not bound"} · Tailscale IP ${escapeHtml(ip)}</span></div>
    </div>`;
  if (st.enabled) {
    h += `<div class="mobile-sec-row"><div class="set-sec mobile-sec">Pair a phone</div><button class="set-btn mobile-pair-btn" id="mobile-pair">Pair new device</button></div><div class="set-card set-pad mobile-card">
      <div class="set-trow mobile-long"><div><b>One-time pairing code</b><p>Open the link on your phone (same tailnet) or scan the QR. Codes are single-use and expire in 5 minutes.</p></div></div>
      <div id="mobile-pair-out"></div>
      <div class="mobile-ssh"><code>ssh -L ${port}:127.0.0.1:${port} jett@${escapeHtml(ip)}</code><div class="mobile-ssh-note">SSH fallback — then open <code>http://127.0.0.1:${port}/m/</code></div></div>
    </div>`;
    h += `<div class="set-sec mobile-sec">Sessions (${(st.sessions || []).length})</div><div class="set-card" id="mobile-sessions">`;
    if (!(st.sessions || []).length) h += `<div class="set-pad"><p>No paired devices yet.</p></div>`;
    for (const s of st.sessions || []) {
      h += `<div class="mobile-row"><div class="v-main"><div class="v-name" style="font-family:inherit">${escapeHtml(s.label || "Device")}</div>
        <div class="v-meta">paired ${new Date(s.createdAt || Date.now()).toLocaleString()} · last used ${s.lastUsedAt ? new Date(s.lastUsedAt).toLocaleString() : "never"}</div></div>
        <button class="set-btn vault-del" data-revoke="${escapeHtml(s.id)}">Revoke</button></div>`;
    }
    h += `</div>`;
    if ((st.sessions || []).length) h += `<div style="padding:10px 0"><button class="set-btn vault-del" id="mobile-revoke-all">Revoke all devices</button></div>`;
  }
  h += `<div class="set-tail"></div>`;
  r.innerHTML = h;
  const toggle = r.querySelector("#mobile-toggle");
  if (toggle) toggle.onclick = async () => {
    const next = !toggle.classList.contains("on");
    toggle.classList.toggle("on", next);
    try {
      await api("/api/mobile/enable", { method: "POST", body: { enabled: next } });
      toast(next ? "Phone access enabled on tailnet" : "Phone access disabled");
      renderMobilePane(r);
    } catch (e) { toggle.classList.toggle("on", !next); toast(String(e?.message || e), "err"); }
  };
  const pairBtn = r.querySelector("#mobile-pair");
  if (pairBtn) pairBtn.onclick = async () => {
    pairBtn.disabled = true;
    try {
      const out = await api("/api/mobile/pair", { method: "POST", body: { baseUrl: `http://${ip}:${port}` } });
      const box = r.querySelector("#mobile-pair-out");
      box.innerHTML = "";
      const row = el("div", "mobile-pair-row");
      if (out.qrSvg) {
        const qr = el("div", "mobile-qr");
        qr.innerHTML = out.qrSvg;
        row.appendChild(qr);
      }
      const info = el("div", "mobile-pair-info");
      info.append(el("div", "mobile-pair-label", "Scan QR or open link"));
      info.append(el("div", "mobile-pair-code", escapeHtml(out.code || "")));
      const urlRow = el("div", "mobile-pair-urlrow");
      urlRow.append(el("div", "mobile-url", escapeHtml(out.url || "")));
      const copy = el("button", "set-btn mobile-copy", "Copy link");
      copy.onclick = async () => { try { await navigator.clipboard.writeText(out.url || ""); toast("Pairing link copied"); } catch { toast("Copy failed — select the link above", "err"); } };
      urlRow.appendChild(copy);
      info.appendChild(urlRow);
      row.appendChild(info);
      box.appendChild(row);
    } catch (e) { toast(String(e?.message || e), "err"); }
    pairBtn.disabled = false;
  };
  r.querySelectorAll("[data-revoke]").forEach((btn) => {
    btn.onclick = async () => {
      try { await api("/api/mobile/revoke", { method: "POST", body: { id: btn.dataset.revoke } }); toast("Device revoked"); renderMobilePane(r); }
      catch (e) { toast(String(e?.message || e), "err"); }
    };
  });
  const revokeAll = r.querySelector("#mobile-revoke-all");
  if (revokeAll) revokeAll.onclick = async () => {
    try { await api("/api/mobile/revoke", { method: "POST", body: { all: true } }); toast("All devices revoked"); renderMobilePane(r); }
    catch (e) { toast(String(e?.message || e), "err"); }
  };
}

// ── modals (shared) ───────────────────────────────────────────────────
function openModal({ title, body, actions = [], nav = null, wide = false }) {
  closeModal();
  const scrim = el("div", "scrim");
  const modal = el("div", "modal" + (wide ? " wide" : ""));
  let navEl = null;
  if (nav) {
    navEl = el("div", "modal-nav");
    nav.items.forEach((item, i) => {
      const b = el("button", i === 0 ? "active" : "", item.label);
      b.onclick = () => {
        $$(".modal-nav button", navEl).forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        items[i].render();
      };
      navEl.appendChild(b);
    });
    modal.appendChild(navEl);
  }
  const main = el("div", "modal-main");
  const head = el("div", "modal-head");
  head.append(el("div", "modal-title", title));
  const x = el("button", "icon-btn", "✕");
  x.onclick = closeModal;
  head.appendChild(x);
  const bodyEl = el("div", "modal-body");
  const foot = el("div", "modal-foot");
  const items = nav?.items || [];
  for (const a of actions) {
    const b = el("button", "btn" + (a.primary ? " primary" : "") + (a.danger ? " danger" : "") + (a.ghost ? " ghost" : ""), a.label);
    b.onclick = async () => {
      try {
        const done = a.onClick ? await a.onClick() : true;
        if (done !== false) closeModal();
      } catch (e) {
        toast(e.message || "Action failed", "err");
      }
    };
    foot.appendChild(b);
  }
  main.append(head, bodyEl, foot);
  modal.appendChild(main);
  scrim.appendChild(modal);
  scrim.onclick = (e) => e.target === scrim && closeModal();
  $("#modal-root").appendChild(scrim);
  if (nav) {
    items[0].render();
    // nav item renderers get the same body element
  } else {
    body(bodyEl);
  }
  return { bodyEl, close: closeModal };
}
function closeModal() {
  $("#modal-root").innerHTML = "";
}

// ── static UI bits that live in JS (kept out of core) ─────────────────
boot();


// ── create-first-bot onboarding (AB- surface, REF-11) ────────────────
const OB_COLORS = [
  "#8c663f", "#eb4142", "#ee702f", "#f09e3a", "#57c779",
  "#54b9a7", "#3b82f4", "#8a5bf4", "#e74898", "#777777",
];
const OB_SHAPES = ["blob", "pebble", "squircle", "tablet", "wedge", "hex", "cloud", "teardrop"];
const OB = { color: 6, shape: "blob", name: "" };

function flatAvatar(shapeKey, color, size) {
  const body = SHAPE_PATHS[shapeKey] || SHAPE_PATHS.blob;
  const e = SHAPE_EYES;
  const rect = (cx) => {
    const x = cx - e.width / 2, y = e.cy - e.height / 2;
    return `<rect x="${x}" y="${y}" width="${e.width}" height="${e.height}" rx="${e.width / 2}"/>`;
  };
  return `<svg viewBox="${SHAPE_VIEWBOX}" width="${size}" height="${size}" aria-hidden="true">
    <path d="${body}" fill="${color}"/>
    <g fill="#fff" opacity=".96" transform="rotate(-7 ${e.leftCx} ${e.cy})">${rect(e.leftCx)}${rect(e.rightCx)}</g>
  </svg>`;
}

function openOnboard() {
  const root = document.getElementById("onboard");
  if (!root) return;
  root.hidden = false;
  document.body.classList.add("onboarding");
  renderOnboard();
}
function closeOnboard() {
  const root = document.getElementById("onboard");
  if (!root) return;
  root.hidden = true;
  document.body.classList.remove("onboarding");
}
window.__demoOnboard = () => openOnboard();

function renderOnboard() {
  const root = document.getElementById("onboard");
  if (!root || root.hidden) return;
  const color = OB_COLORS[OB.color];
  const sw = OB_COLORS.map((c, i) =>
    `<button class="ob-sw${i === OB.color ? " on" : ""}" data-i="${i}" style="background:${c}" title="Colour ${i + 1}"></button>`
  ).join("");
  const sh = OB_SHAPES.map((k) =>
    `<button class="ob-sh${k === OB.shape ? " on" : ""}" data-shape="${k}" title="${SHAPE_NAMES[k] || k}">${flatAvatar(k, color, 34)}</button>`
  ).join("");
  root.innerHTML = `
  <aside class="ob-side">
    <div class="ob-traffic" aria-hidden="true"><i></i><i></i><i></i></div>
    <button class="ob-create" id="ob-create">
      <span class="ob-create-av">${flatAvatar(OB.shape, color, 52)}</span>
      <span>Create your first Bot</span>
    </button>
    <div class="ob-empty">No chats yet</div>
    <div class="ob-me">
      <span class="ob-me-av">${flatAvatar("blob", "#f2c230", 37)}</span>
      <b>${escapeHtml(S.settings.account || "You")}</b>
    </div>
  </aside>
  <main class="ob-main">
    <header class="ob-head">
      <span class="ob-head-av">${flatAvatar(OB.shape, color, 29)}</span>
      <b>New Bot</b>
    </header>
    <div class="ob-form">
      <div class="ob-preview">${flatAvatar(OB.shape, color, 93)}</div>
      <div class="ob-swatches">${sw}</div>
      <div class="ob-shapes">${sh}</div>
      <label class="ob-name-label" for="ob-name">Name</label>
      <input id="ob-name" class="ob-name" type="text" placeholder="New Bot" autocomplete="off" value="${escapeHtml(OB.name)}" />
      <button class="ob-start" id="ob-start" ${OB.name.trim() ? "" : "disabled"}>Get started</button>
    </div>
    <section class="ob-suggest">
      <div class="ob-suggest-title">Suggestions</div>
      <div class="ob-cards">
        <button class="ob-card" data-name="Night Shift" data-color="2" data-shape="hex">
          <span class="ob-card-ico">${flatAvatar("hex", "#ee702f", 54)}</span>
          <span class="ob-card-txt"><b>Night Shift</b><span>Works overnight and preps your morning digest</span></span>
        </button>
        <button class="ob-card" data-name="Inbox Triage" data-color="8" data-shape="cloud">
          <span class="ob-card-ico">${flatAvatar("cloud", "#e74898", 54)}</span>
          <span class="ob-card-txt"><b>Inbox Triage</b><span>Sorts your email and drafts replies for you</span></span>
        </button>
      </div>
    </section>
  </main>`;
  root.querySelectorAll(".ob-sw").forEach((b) => (b.onclick = () => { OB.color = +b.dataset.i; renderOnboard(); }));
  root.querySelectorAll(".ob-sh").forEach((b) => (b.onclick = () => { OB.shape = b.dataset.shape; renderOnboard(); }));
  const input = root.querySelector("#ob-name");
  input.oninput = () => {
    OB.name = input.value;
    root.querySelector("#ob-start").disabled = !OB.name.trim();
  };
  input.onkeydown = (e) => { if (e.key === "Enter") root.querySelector("#ob-start").click(); };
  root.querySelector("#ob-create").onclick = () => { OB.name = ""; OB.color = 6; OB.shape = "blob"; renderOnboard(); input?.focus(); };
  root.querySelectorAll(".ob-card").forEach((b) => (b.onclick = () => {
    OB.name = b.dataset.name;
    OB.color = +b.dataset.color;
    OB.shape = b.dataset.shape;
    renderOnboard();
    root.querySelector("#ob-name")?.focus();
  }));
  root.querySelector("#ob-start").onclick = async () => {
    const name = OB.name.trim();
    if (!name) return;
    const lane = "tokenrouter";
    const model = "deepseek/deepseek-v4.1-flash-1214-free";
    try {
      const { bot } = await api("/api/bots", { body: {
        name, type: "api-pi", lane, model: `${lane}/${model}`,
        avatarShape: OB.shape, avatarColor: OB_COLORS[OB.color],
      }});
      closeOnboard();
      await reloadBots();
      await selectBot(bot.id);
    } catch (e) {
      toast("Could not create bot: " + (e?.message || e));
    }
  };
}

// ── add-bot wizard ────────────────────────────────────────────────────
let WIZ = null;

function openAddBot() {
  WIZ = { type: "api-pi", name: "", lane: "tokenrouter", model: "deepseek/deepseek-v4.1-flash-1214-free", url: "https://muse.ai", hermesHome: null, adapter: "capy", command: "", preset: "antigravity" };
  const { bodyEl } = openModal({
    title: "Add a bot",
    wide: true,
    body: (root) => renderWizard(root),
    actions: [
      { label: "Cancel", ghost: true },
      {
        label: "Create bot",
        primary: true,
        onClick: async () => {
          const created = await createFromWizard();
          if (!created) return false;
          await reloadBots();
          await selectBot(created.id);
          return true;
        },
      },
    ],
  });
  renderWizard(bodyEl);
}

function renderWizard(root) {
  root.innerHTML = "";
  const types = [
    ["api-pi", "π", "API bot", "Your own API lane, private Pi process. Own models.json, keys, MCPs, sessions."],
    ["hermes", "✳", "Hermes bot", "Live link to an existing Hermes profile. No copy, no memory drift."],
    ["codex", "◍", "Codex", "Drives the local codex app-server, same as T3 Code."],
    ["cli-acp", "▮", "CLI harness", "Antigravity / OpenCode / generic ACP, or a real terminal."],
    ["t3-adapter", "◈", "Adapter app", "DeepAI, Capy, Freebuff (FreeAI off by default)."],
    ["web", "◉", "Web bot", "An embedded page with its own persistent login (Muse, any site)."],
  ];
  const grid = el("div", "type-grid");
  for (const [id, icon, label, desc] of types) {
    const c = el("div", "type-card" + (WIZ.type === id ? " on" : ""));
    c.innerHTML = `<span class="type-ico">${icon}</span><div><b>${label}</b><span>${desc}</span></div>`;
    c.onclick = () => {
      WIZ.type = id;
      renderWizard(root);
    };
    grid.appendChild(c);
  }
  root.appendChild(field("Bot type", grid));

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.placeholder = "e.g. Scout, Hugo, Haley";
  nameInput.value = WIZ.name;
  nameInput.oninput = () => (WIZ.name = nameInput.value);
  root.appendChild(field("Name", nameInput));

  if (WIZ.type === "api-pi") {
    const laneSel = document.createElement("select");
    for (const l of S.lanes) {
      const o = document.createElement("option");
      o.value = l.id;
      o.textContent = `${l.name}${l.ready ? "" : " · dormant (no key)"}`;
      o.disabled = false;
      if (l.id === WIZ.lane) o.selected = true;
      laneSel.appendChild(o);
    }
    laneSel.onchange = () => {
      WIZ.lane = laneSel.value;
      const lane = S.lanes.find((l) => l.id === WIZ.lane);
      WIZ.model = lane?.models?.[0]?.id || "";
      renderWizard(root);
    };
    const lane = S.lanes.find((l) => l.id === WIZ.lane);
    const modelSel = document.createElement("select");
    for (const m of lane?.models || []) {
      const o = document.createElement("option");
      o.value = m.id;
      o.textContent = m.name || m.id;
      if (m.id === WIZ.model) o.selected = true;
      modelSel.appendChild(o);
    }
    modelSel.onchange = () => (WIZ.model = modelSel.value);
    root.appendChild(field("API lane", laneSel));
    root.appendChild(field("Model", modelSel));
    const note = el("div", "status-line", lane?.ready ? "key found for this lane" : "no key in env — bot will start dormant");
    note.classList.toggle("err", !lane?.ready);
    root.appendChild(note);
  }

  if (WIZ.type === "hermes") {
    const sel = document.createElement("select");
    sel.innerHTML = `<option value="">scanning…</option>`;
    api("/api/hermes/profiles").then(({ profiles }) => {
      sel.innerHTML = "";
      for (const p of profiles) {
        const o = document.createElement("option");
        o.value = p.home;
        o.textContent = `${p.name}${p.gateway ? " · gateway running" : ""}`;
        if (WIZ.hermesHome === p.home) o.selected = true;
        sel.appendChild(o);
      }
      if (!WIZ.hermesHome && profiles[0]) WIZ.hermesHome = profiles[0].home;
      if (profiles[0] && !WIZ.name) WIZ.name = profiles[0].name;
    });
    sel.onchange = () => (WIZ.hermesHome = sel.value);
    root.appendChild(field("Hermes profile", sel));
    root.appendChild(el("div", "status-line", "Links in place via `hermes acp`. If its gateway is running you'll get a double-writer warning."));
  }

  if (WIZ.type === "t3-adapter") {
    const sel = document.createElement("select");
    for (const [id, a] of Object.entries({
      deepai: "DeepAI — native local RPC",
      capy: "Capy — native API (Particle-1 only)",
      freebuff: "Freebuff — native PTY CLI",
      freeai: "FreeAI — disabled (poor models)",
    })) {
      const o = document.createElement("option");
      o.value = id;
      o.textContent = a;
      if (id === WIZ.adapter) o.selected = true;
      sel.appendChild(o);
    }
    sel.onchange = () => (WIZ.adapter = sel.value);
    root.appendChild(field("Adapter", sel));
    const hint = el(
      "div",
      "status-line",
      WIZ.adapter === "freeai"
        ? "FreeAI is exposed but disabled by default; sends are refused unless explicitly enabled."
        : "Native driver: same quirks as the T3 adapter, no Python subprocess."
    );
    root.appendChild(hint);
  }

  if (WIZ.type === "cli-acp") {
    const sel = document.createElement("select");
    for (const [id, p] of Object.entries({ antigravity: "Antigravity (ACP)", "antigravity-agy": "Antigravity (terminal)", opencode: "OpenCode (ACP)", "generic-acp": "Generic ACP command", "generic-terminal": "Generic terminal", "claude-code": "Claude Code (T3 stream-json)" })) {
      const o = document.createElement("option");
      o.value = id;
      o.textContent = p;
      if (id === WIZ.preset) o.selected = true;
      sel.appendChild(o);
    }
    sel.onchange = () => (WIZ.preset = sel.value);
    root.appendChild(field("Harness", sel));
    if (WIZ.preset.startsWith("generic")) {
      const cmd = document.createElement("input");
      cmd.type = "text";
      cmd.placeholder = "/path/to/harness --acp";
      cmd.value = WIZ.command;
      cmd.oninput = () => (WIZ.command = cmd.value);
      root.appendChild(field("Command", cmd));
    }
  }

  if (WIZ.type === "web") {
    const url = document.createElement("input");
    url.type = "url";
    url.value = WIZ.url;
    url.oninput = () => (WIZ.url = url.value);
    root.appendChild(field("Page URL", url));
    root.appendChild(el("div", "status-line", "A web bot is a window, not an agent the app can message. You log in; the app never reads the page."));
  }
}

async function createFromWizard() {
  const name = (WIZ.name || "").trim() || "New bot";
  const body = { name, type: WIZ.type };
  if (WIZ.type === "api-pi") {
    body.lane = WIZ.lane;
    body.model = `${WIZ.lane}/${WIZ.model}`;
  }
  if (WIZ.type === "hermes") body.driver = { hermesHome: WIZ.hermesHome };
  if (WIZ.type === "hermes") body.model = "hermes profile";
  if (WIZ.type === "codex") body.model = "gpt-6-luna";
  if (WIZ.type === "t3-adapter") {
    body.type = WIZ.adapter;
    body.driver = {};
    body.model =
      WIZ.adapter === "capy"
        ? "particle/particle-1"
        : WIZ.adapter === "deepai"
          ? "deepai/glm-5.3-flash"
          : WIZ.adapter === "freebuff"
            ? "deepseek-v4.1-flash-fast"
            : "auto/coding:free";
  }
  if (WIZ.type === "cli-acp" && WIZ.preset === "claude-code") {
    // Claude Code has its own T3 stream-json driver; keep the 6-card grid intact.
    body.type = "claude-code";
    body.driver = {};
    body.model = "claude-opus-5-5";
  } else if (WIZ.type === "cli-acp") {
    body.driver = { preset: WIZ.preset, command: WIZ.command };
    if (WIZ.preset.startsWith("antigravity")) body.model = "gemini-4-hydrogen";
  }
  if (WIZ.type === "web") body.driver = { url: WIZ.url };
  const { bot } = await api("/api/bots", { body });
  return bot;
}

function field(label, node) {
  const f = el("div", "field");
  f.appendChild(el("label", "", label));
  f.appendChild(node);
  return f;
}

// ── bot editor ────────────────────────────────────────────────────────
async function openBotEditor(botId) {
  const data = await api(`/api/bots/${botId}`);
  const bot = data.bot;
  const draft = { ...bot, soul: data.soul, memory: data.memory };

  const bodyEl = () => document.createElement("div");
  const tabs = [
    {
      label: "Identity",
      render: (r) => {
        r.innerHTML = "";
        const name = document.createElement("input");
        name.type = "text";
        name.value = draft.name;
        name.oninput = () => (draft.name = name.value);
        r.appendChild(field("Name", name));

        const av = document.createElement("input");
        av.type = "text";
        av.placeholder = "image path or https URL (blank = provider icon)";
        av.value = draft.avatar || "";
        av.oninput = () => (draft.avatar = av.value || null);
        r.appendChild(field("Avatar", av));

        const desc = document.createElement("textarea");
        desc.style.minHeight = "70px";
        desc.value = draft.description || "";
        desc.oninput = () => (draft.description = desc.value);
        r.appendChild(field("Description", desc));

        const meta = el("div", "status-line", `type ${bot.type} · id ${bot.id} · workspace data/bots/${bot.id}/workspace`);
        r.appendChild(meta);
      },
    },
    {
      label: "Soul",
      render: (r) => {
        r.innerHTML = "";
        const ta = document.createElement("textarea");
        ta.value = draft.soul;
        ta.style.minHeight = "340px";
        ta.oninput = () => (draft.soul = ta.value);
        r.appendChild(field("SOUL.md — written into the bot's SYSTEM.md, editable by hand", ta));
      },
    },
    {
      label: "Memory",
      render: (r) => {
        r.innerHTML = "";
        const ta = document.createElement("textarea");
        ta.value = draft.memory;
        ta.style.minHeight = "340px";
        ta.oninput = () => (draft.memory = ta.value);
        r.appendChild(field("MEMORY.md — the bot appends here; nothing else writes it", ta));
      },
    },
    {
      label: "Model / API",
      render: (r) => {
        r.innerHTML = "";
        if (bot.type !== "api-pi") {
          r.appendChild(el("div", "status-line", `This bot type uses its harness's own model selection (${bot.type}). Change it in the chat header or the harness.`));
          return;
        }
        const laneSel = document.createElement("select");
        for (const l of S.lanes) {
          const o = document.createElement("option");
          o.value = l.id;
          o.textContent = `${l.name}${l.ready ? "" : " · dormant"}`;
          if (l.id === draft.lane) o.selected = true;
          laneSel.appendChild(o);
        }
        const modelSel = document.createElement("select");
        const fillModels = () => {
          modelSel.innerHTML = "";
          const lane = S.lanes.find((l) => l.id === laneSel.value);
          for (const m of lane?.models || []) {
            const o = document.createElement("option");
            o.value = m.id;
            o.textContent = m.name || m.id;
            if (draft.model?.endsWith(m.id)) o.selected = true;
            modelSel.appendChild(o);
          }
        };
        fillModels();
        laneSel.onchange = () => {
          draft.lane = laneSel.value;
          fillModels();
          draft.model = `${laneSel.value}/${modelSel.value}`;
        };
        modelSel.onchange = () => (draft.model = `${laneSel.value}/${modelSel.value}`);
        const think = document.createElement("select");
        for (const lvl of ["off", "minimal", "low", "medium", "high", "xhigh"]) {
          const o = document.createElement("option");
          o.value = lvl;
          o.textContent = lvl;
          if (lvl === draft.thinking) o.selected = true;
          think.appendChild(o);
        }
        think.onchange = () => (draft.thinking = think.value);
        r.append(field("Lane", laneSel), field("Model", modelSel), field("Thinking", think));

        const t = el("button", "btn", "Test connection");
        const out = el("div", "status-line", "");
        t.onclick = async () => {
          out.textContent = "testing…";
          out.className = "status-line";
          await api(`/api/bots/${botId}`, { method: "PATCH", body: { lane: draft.lane, model: draft.model, thinking: draft.thinking } });
          const res = await api(`/api/bots/${botId}/test`, { body: { prompt: "Reply with exactly: ready" } });
          out.textContent = res.ok ? `ok in ${(res.ms / 1000).toFixed(1)}s — "${(res.reply || "").slice(0, 60)}"` : `failed: ${res.error}`;
          out.className = "status-line " + (res.ok ? "ok" : "err");
        };
        r.append(t, out);
      },
    },
    {
      label: "Tools & MCPs",
      render: (r) => {
        r.innerHTML = "";
        r.appendChild(el("div", "muted", "Computer-use lanes are app-native. Toggling one off keeps it out of the bot's context."));
        const row = el("div", "chips");
        const lanes = [
          ["hypruse", "Computer (hypruse)"],
          ["obscura", "Browser (Obscura)"],
          ["chrome", "Chrome (backup)"],
        ];
        for (const [k, label] of lanes) {
          const c = el("button", "chip" + (draft.computer?.[k] !== false ? " on" : ""), label);
          c.onclick = () => {
            draft.computer = { ...(draft.computer || {}), [k]: !(draft.computer?.[k] !== false) };
            c.classList.toggle("on");
          };
          row.appendChild(c);
        }
        r.appendChild(field("Lanes", row));

        const mcpRow = el("div", "chips");
        api("/api/mcps").then(({ available }) => {
          for (const m of available) {
            const on = (draft.mcps || []).includes(m.name);
            const c = el("button", "chip" + (on ? " on" : ""), m.name);
            c.onclick = () => {
              const set = new Set(draft.mcps || []);
              set.has(m.name) ? set.delete(m.name) : set.add(m.name);
              draft.mcps = [...set];
              c.classList.toggle("on");
            };
            mcpRow.appendChild(c);
          }
          if (!available.length) mcpRow.appendChild(el("span", "muted", "no extra MCP servers configured (data/mcps.json)"));
        });
        r.appendChild(field("Extra MCP servers", mcpRow));
      },
    },
    {
      label: "Computer",
      render: (r) => {
        r.innerHTML = "";
        r.appendChild(el("div", "muted", "Bots drive this laptop. Input is serialized behind a visible lock, and only windows the bot launched are touchable."));
        const b = el("button", "btn", "Test all three lanes");
        const out = el("div", "status-line", "");
        b.onclick = async () => {
          out.textContent = "testing…";
          const res = await api("/api/computer/test", { body: {} });
          out.className = "status-line";
          out.textContent = Object.entries(res).map(([k, v]) => `${k}: ${v.ok ? "ok" : "fail"} — ${v.detail || ""}`).join("\n");
        };
        r.append(b, out);
      },
    },
    {
      label: "Composio",
      render: (r) => {
        r.innerHTML = "";
        const out = el("div", "status-line", "loading…");
        r.appendChild(out);
        api("/api/composio").then((cs) => {
          r.innerHTML = "";
          if (!cs.hasKey) {
            r.appendChild(el("div", "status-line err", cs.error || "no Composio key"));
            return;
          }
          r.appendChild(el("div", "muted", `Each bot gets its own Composio entity, so accounts are never shared. Entity: botws-${bot.id}`));
          const mine = cs.bots?.[bot.id];
          if (mine) {
            r.appendChild(el("div", "status-line ok", `enabled toolkits: ${mine.toolkits.join(", ") || "none"}`));
          }
          const tk = document.createElement("input");
          tk.type = "text";
          tk.placeholder = "toolkit slug, e.g. gmail";
          const row = el("div", "chips");
          const connect = el("button", "btn", "Connect account");
          const st = el("div", "status-line", "");
          connect.onclick = async () => {
            st.textContent = "starting Composio auth flow…";
            const res = await api("/api/composio/connect", { body: { botId: bot.id, toolkit: tk.value.trim() } });
            if (res.ok) {
              st.className = "status-line ok";
              st.innerHTML = res.redirectUrl ? `Authorize here: <a href="${res.redirectUrl}" target="_blank">${res.redirectUrl.slice(0, 60)}…</a>` : "flow started";
            } else {
              st.className = "status-line err";
              st.textContent = res.error;
            }
          };
          r.append(field("Toolkit", tk), row, connect, st);
        });
      },
    },
  ];

  const scrim = document.createElement("div");
  scrim.className = "scrim";
  const modal = el("div", "modal wide");
  const nav = el("div", "modal-nav");
  const main = el("div", "modal-main");
  const head = el("div", "modal-head");
  head.appendChild(el("div", "modal-title", `Edit ${bot.name}`));
  const x = el("button", "icon-btn", "✕");
  x.onclick = closeModal;
  head.appendChild(x);
  const bodyRoot = el("div", "modal-body");
  const foot = el("div", "modal-foot");
  const save = el("button", "btn primary", "Save");
  const cancel = el("button", "btn ghost", "Cancel");
  cancel.onclick = closeModal;
  save.onclick = async () => {
    await api(`/api/bots/${botId}`, {
      method: "PATCH",
      body: {
        name: draft.name,
        avatar: draft.avatar,
        description: draft.description,
        lane: draft.lane,
        model: draft.model,
        thinking: draft.thinking,
        computer: draft.computer,
        mcps: draft.mcps,
        soul: draft.soul,
        memory: draft.memory,
        orchestrator: draft.orchestrator,
        driver: draft.driver,
      },
    });
    closeModal();
    await reloadBots();
    if (S.active === botId) {
      renderHead();
      renderBots();
    }
    toast("Bot saved");
  };
  foot.append(cancel, save);

  tabs.forEach((t, i) => {
    const b = el("button", i === 0 ? "active" : "", t.label);
    b.onclick = () => {
      [...nav.children].forEach((c) => c.classList.remove("active"));
      b.classList.add("active");
      bodyRoot.innerHTML = "";
      t.render(bodyRoot);
    };
    nav.appendChild(b);
  });
  main.append(head, bodyRoot, foot);
  modal.append(nav, main);
  scrim.appendChild(modal);
  scrim.onclick = (e) => e.target === scrim && closeModal();
  document.getElementById("modal-root").appendChild(scrim);
  tabs[0].render(bodyRoot);
}

// ── settings ──────────────────────────────────────────────────────────
function openSettings(initialTab = "Computer") {
  const ic = (d) => `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const icons = {
    general: ic('<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>'),
    texting: ic('<path d="M20.5 11.4a8 8 0 0 1-11.8 7L3.8 20l1.6-4.7a8 8 0 1 1 15.1-3.9z"/>'),
    apps: ic('<path d="M9 7V3M15 7V3M8.5 7h7v4.5a3.5 3.5 0 0 1-7 0zM12 15v6M9.8 18.2h4.4"/>'),
    computer: ic('<rect x="2.6" y="4" width="18.8" height="12.4" rx="1.8"/><path d="M8 20.4h8M12 16.4v4"/>'),
    permissions: ic('<path d="M12 2.5 20 5.6v6.1c0 4.5-3.2 7.8-8 9.8-4.8-2-8-5.3-8-9.8V5.6z"/>'),
    vault: ic('<rect x="3.2" y="3.2" width="17.6" height="17.6" rx="2.2"/><rect x="7.4" y="7.4" width="9.2" height="9.2" rx="1"/><path d="M10.2 12h3.6M12 10.2v3.6"/>'),
    usage: ic('<path d="M4.2 19.5V14.5M9.4 19.5V8.6M14.6 19.5V11.2M19.8 19.5V4.5"/>'),
    updates: ic('<path d="M12 13v8M9 17l3 3 3-3"/><path d="M4 14.9A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.24"/>'),
    voice: ic('<rect x="5" y="2" width="6" height="12" rx="3"/><path d="M3 9a5 5 0 0 0 10 0M8 14v3m-3 0h6"/>'),
    mobile: ic('<rect x="7" y="2" width="10" height="20" rx="2.2"/><path d="M11 18.4h2"/>'),
  };
  const navItems = [
    ["General", "general"], ["Texting", "texting"], ["Connected apps", "apps"],
    ["Computer", "computer"], ["Voice", "voice"], ["Permissions", "permissions"], ["Vault", "vault"],
    ["Mobile access", "mobile"], ["Usage & billing", "usage"], ["Updates", "updates"],
  ];
  const card = (inner, cls = "") => `<div class="set-card ${cls}">${inner}</div>`;
  const pulse = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.8M13.2 2.2v2.9h-2.9"/></svg>';

  const renderers = {
    General: (r) => {
      r.innerHTML = `<div class="set-title">General</div>` +
        card(`<div class="set-pad"><b>Appearance</b><p>Follows the app shell. Dark matches the reference look.</p></div><div class="set-chips"><button class="set-pill on">dark</button><button class="set-pill">light</button></div>`) +
        card(`<div class="set-pad"><b>Font family</b><p>A CSS font stack, applied instantly.</p></div>`) +
        card(`<div class="set-pad"><b>Keep conversations</b><p>Chats are stored as JSONL per bot under data/bots/&lt;id&gt;/conversations.</p></div>`);
    },
    Texting: (r) => {
      r.innerHTML = `<div class="set-title">Texting</div>` +
        card(`<div class="set-pad"><b>Messages</b><p>Send and receive texts through this Mac.</p></div>`) +
        card(`<div class="set-pad"><b>Read texts</b><p>Lets your Bot read conversations and attachments in Messages on this Mac</p></div><div class="set-pad"><b>Send texts</b><p>Lets your Bot send texts from Messages on this Mac, as you</p></div>`);
    },
    "Connected apps": (r) => {
      r.innerHTML = `<div class="set-title">Connected apps</div><div class="set-pad set-card"><b>Composio</b><p>One isolated entity per bot, so accounts are never shared. Connect per bot in Edit → Composio.</p></div>`;
      api("/api/composio").then((cs) => {
        if (!cs.hasKey) { r.innerHTML += card(`<div class="set-pad"><p>${escapeHtml(cs.error || "No Composio key found.")}</p></div>`); return; }
        let h = card(`<div class="set-pad"><b>Composio</b><p>One isolated entity per bot, so accounts are never shared. Connect per bot in Edit → Composio.</p></div>`);
        for (const acc of cs.connected || []) h += card(`<div class="set-pad"><b>${escapeHtml(acc.toolkit)}</b><p>${escapeHtml(acc.status)} · ${escapeHtml(acc.entity || "")}</p></div>`);
        r.innerHTML = `<div class="set-title">Connected apps</div>` + h;
      }).catch(() => {});
      r.innerHTML = `<div class="set-title">Connected apps</div>` + card(`<div class="set-pad"><b>Composio</b><p>checking Composio…</p></div>`);
    },
    Computer: (r) => {
      r.innerHTML = `<div class="set-title">Computer</div>
        <div class="set-card set-device">
          <span class="set-dev-ico">${ic('<rect x="4" y="1.6" width="8" height="12.8" rx="1.8"/><path d="M7 12.2h2"/>')}</span>
          <div class="set-dev-txt"><b>iPhone 15 Pro Max (2)</b><span>• iOS · Last opened 14 hours ago</span></div>
        </div>
        <div class="set-sec">Messages</div>
        <div class="set-card set-messages">
          <div class="set-trow"><div><b>Read texts</b><p>Lets your Bot read conversations and attachments in Messages on this Mac</p></div><button class="set-switch" aria-label="Read texts"><span></span></button></div>
          <div class="set-trow"><div><b>Send texts</b><p>Lets your Bot send texts from Messages on this Mac, as you</p></div><button class="set-switch" aria-label="Send texts"><span></span></button></div>
        </div>
        <div class="set-sec">Bot Computer Use</div>
        <div class="set-card set-unavail"><span>Not available on this computer</span></div>
        <div class="set-sec">Bot's computer</div>
        <div class="set-card set-updates">
          <div class="set-urow">
            <div><b>Update Bot's computer</b>
              <p>Updates the computer your Bots share. Your files and logins stay, but installed apps and packages are removed. All Bots update together.</p>
              <div class="set-schedule">Couldn't load the update schedule <span class="set-refresh">${pulse}</span></div>
            </div>
            <button class="set-btn" disabled>Update</button>
          </div>
          <div class="set-urow set-resetrow">
            <div><b>Reset Bot's computer</b>
              <p>Start fresh if the computer gets stuck. It's rebuilt from your last saved snapshot, so very recent changes may be lost.</p>
            </div>
            <button class="set-btn set-danger">Reset</button>
          </div>
        </div><div class="set-tail"></div>`;
      r.querySelectorAll(".set-switch").forEach((sw) => {
        sw.onclick = () => sw.classList.toggle("on");
      });
    },
    Voice: async (r) => {
      r.innerHTML = `<div class="set-title">Voice</div><div class="set-card set-pad"><b>Speech to text</b><p>Model: whisper-large-v3-turbo · Groq free tier</p><p class="voice-key-status">Checking Groq API key…</p><div class="voice-key-row"><input class="voice-key-input" type="password" autocomplete="new-password" placeholder="gsk_…" aria-label="Groq API key"><button class="set-btn voice-save-key">Save key</button><button class="set-btn voice-clear-key">Clear key</button></div></div><div class="set-card set-pad voice-output"><b>Voice output</b><p>Provider: Microsoft Edge TTS</p><label class="voice-field"><span>Voice</span><select class="voice-select voice-choice" aria-label="Voice"></select></label><label class="voice-field"><span>Rate</span><select class="voice-select voice-rate" aria-label="Rate"></select></label><div class="voice-test-row"><button class="set-btn voice-test">Test voice</button><span class="voice-test-status" aria-live="polite"></span></div><div class="set-trow voice-toggle"><div><b>Read replies aloud</b></div><button class="set-switch voice-autospeak" aria-label="Read replies aloud"><span></span></button></div><div class="set-trow voice-toggle"><div><b>Send after dictation</b></div><button class="set-switch voice-autosend" aria-label="Send after dictation"><span></span></button></div></div>`;
      let cfg = S.voice;
      try { cfg = { ...S.voice, ...await api("/api/voice/config") }; S.voice = cfg; } catch {}
      const status = r.querySelector(".voice-key-status");
      const keyInput = r.querySelector(".voice-key-input");
      const clear = r.querySelector(".voice-clear-key");
      const paintKey = () => { status.textContent = S.voice.hasGroqKey ? `Groq API key configured · source: ${S.voice.keySource || "unknown"}` : "No Groq API key configured. Add a free key from console.groq.com to enable dictation."; status.classList.toggle("warning", !S.voice.hasGroqKey); clear.hidden = !(S.voice.hasGroqKey && S.voice.keySource === "config"); };
      const apply = async (patch) => {
        const previous = S.voice;
        S.voice = { ...S.voice, ...patch, ...(patch.clearGroqKey ? { hasGroqKey: false, keySource: null } : {}) };
        try { const next = await api("/api/voice/config", { method: "POST", body: patch }); S.voice = { ...S.voice, ...next }; return next; }
        catch (err) { S.voice = previous; throw err; }
      };
      paintKey();
      r.querySelector(".voice-save-key").onclick = async () => {
        const key = keyInput.value.trim(); if (!key) { toast("Enter a Groq API key first.", "err"); return; }
        try { await apply({ groqApiKey: key }); keyInput.value = ""; paintKey(); toast("Groq API key saved."); }
        catch (e) { toast(`Could not save key: ${safeVoiceError(e)}`, "err"); }
      };
      clear.onclick = async () => { try { await apply({ clearGroqKey: true }); paintKey(); toast("Groq API key cleared."); } catch (e) { toast(`Could not clear key: ${safeVoiceError(e)}`, "err"); } };
      const voices = r.querySelector(".voice-choice");
      voices.innerHTML = (cfg.voices || []).map((v) => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.label || v.id)}</option>`).join("");
      voices.value = cfg.voice || voices.options[0]?.value || "";
      const rates = r.querySelector(".voice-rate");
      rates.innerHTML = (cfg.rates || S.voice.rates).map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join(""); rates.value = cfg.rate || "+0%";
      for (const [selector, key] of [[".voice-autospeak", "autoSpeak"], [".voice-autosend", "autoSend"]]) {
        const sw = r.querySelector(selector); sw.classList.toggle("on", !!cfg[key]);
        sw.onclick = async () => { const value = !sw.classList.contains("on"); sw.classList.toggle("on", value); try { await apply({ [key]: value }); } catch (e) { sw.classList.toggle("on", !value); toast(`Could not update voice settings: ${safeVoiceError(e)}`, "err"); } };
      }
      for (const [select, key] of [[voices, "voice"], [rates, "rate"]]) select.onchange = async () => { try { await apply({ [key]: select.value }); } catch (e) { toast(`Could not update voice settings: ${safeVoiceError(e)}`, "err"); } };
      r.querySelector(".voice-test").onclick = async (e) => {
        const btn = e.currentTarget, label = r.querySelector(".voice-test-status"); btn.disabled = true; btn.textContent = "Generating…";
        try {
          const res = await fetch("/api/voice/tts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Hello — this is how I will read replies.", voice: S.voice.voice, rate: S.voice.rate }) });
          if (!res.ok) { const data = await res.json().catch(() => ({})); throw new Error(data.error || `${res.status}`); }
          stopSpeech(); const url = URL.createObjectURL(await res.blob()), audio = new Audio(url); label.textContent = "Playing sample…";
          audio.onended = () => { URL.revokeObjectURL(url); label.textContent = "Sample played."; btn.disabled = false; btn.textContent = "Test voice"; };
          audio.onerror = () => { URL.revokeObjectURL(url); label.textContent = ""; btn.disabled = false; btn.textContent = "Test voice"; toast("Could not play audio.", "err"); };
          await audio.play();
        } catch (err) { label.textContent = ""; btn.disabled = false; btn.textContent = "Test voice"; toast(`Voice test failed: ${safeVoiceError(err)}`, "err"); }
      };
    },
    Permissions: (r) => {
      r.innerHTML = `<div class="set-title">Permissions</div>`;
      if (!S.active) { r.innerHTML += card(`<div class="set-pad"><p>Select a bot to see its computer-use permissions.</p></div>`); return; }
      const b = currentBot();
      const c = b.computer || {};
      let h = "";
      for (const [key, label, desc] of [
        ["hypruse", "Computer use (hypruse)", "Screenshot, click, type and window control on this laptop. Only windows the bot launched."],
        ["obscura", "Agent browser (Obscura)", "Its own browser profile, primary web lane."],
        ["chrome", "Chrome fallback", "Your real Chromium for pages Obscura cannot render. One bot at a time."],
      ]) {
        h += card(`<div class="set-pad set-perm"><div><b>${label}</b><p>${desc}</p></div><button class="set-switch ${c[key] !== false ? "on" : ""}" data-k="${key}"><span></span></button></div>`);
      }
      r.innerHTML += h;
      r.querySelectorAll(".set-perm .set-switch").forEach((sw) => {
        sw.onclick = async () => {
          const next = !sw.classList.contains("on");
          sw.classList.toggle("on", next);
          const bot = currentBot();
          await api(`/api/bots/${bot.id}`, { method: "PATCH", body: { computer: { ...(bot.computer || {}), [sw.dataset.k]: next } } });
        };
      });
    },
    Vault: (r) => { renderVaultPane(r); },
    "Mobile access": (r) => { renderMobilePane(r); },
    "Usage & billing": (r) => {
      r.innerHTML = `<div class="set-title">Usage &amp; billing</div>` + card(`<div class="set-pad"><b>Free lanes</b><p>Local lanes and free providers are used first; no paid keys are configured here.</p></div>`);
    },
    Updates: (r) => {
      r.innerHTML = `<div class="set-title">Updates</div>` + card(`<div class="set-pad"><b>Bot Workstation</b><p>Version 0.1.0 · core runs from the local checkout.</p></div>`) + card(`<div class="set-pad"><b>Core</b><p>Node process that owns the registry and bot lifecycle.</p></div>`);
    },
  };

  const scrim = el("div", "scrim set-scrim");
  const modal = el("div", "set-modal");
  const nav = el("div", "set-nav");
  const main = el("div", "set-main");
  const close = el("button", "set-close");
  close.innerHTML = `<svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 3l8 8M11 3l-8 8"/></svg>`;
  close.setAttribute("aria-label", "Close settings");
  close.onclick = closeModal;
  main.appendChild(close);
  let cur = initialTab;
  const select = (label) => {
    cur = label;
    [...nav.children].forEach((b) => b.classList.toggle("active", b.dataset.label === label));
    main.querySelectorAll(":scope > :not(.set-close)").forEach((n) => n.remove());
    const body = el("div", "set-body");
    main.appendChild(body);
    (renderers[label] || renderers.General)(body);
  };
  for (const [label, icon] of navItems) {
    const btn = el("button");
    btn.innerHTML = `<span class="set-ico">${icons[icon]}</span><span>${label}</span>`;
    btn.dataset.label = label;
    btn.onclick = () => select(label);
    nav.appendChild(btn);
  }
  modal.append(nav, main);
  scrim.appendChild(modal);
  scrim.onclick = (e) => e.target === scrim && closeModal();
  document.getElementById("modal-root").appendChild(scrim);
  select(cur);
}

// A settings row: label + description on the left, control on the right.
function settingRow(label, desc, control, stack = false) {
  const row = el("div", "setting-row" + (stack ? " stack" : ""));
  const box = el("div");
  box.appendChild(el("b", "", label));
  if (desc) box.appendChild(el("div", "muted small", desc));
  row.appendChild(box);
  if (control) row.appendChild(control);
  return row;
}

// ── plugins marketplace (PL- surface, REF-10) ─────────────────────────
function closePlugins() {
  document.querySelectorAll(".pl-screen").forEach((n) => n.remove());
  window.__closePlugins = null;
}
function openPlugins() {
  closePlugins();
  const screen = el("div", "pl-screen scrim");
  screen.innerHTML = `
    <div class="pl-dialog" role="dialog" aria-label="Plugins">
      <button class="pl-close" aria-label="Close"><svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 3l10 10M13 3L3 13"/></svg></button>
      <h2 class="pl-title">Plugins</h2>
      <div class="pl-installed" id="pl-installed">
        <span class="pl-inst i1"><svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor"><path d="M6.2 15h8.1a3.2 3.2 0 0 0 .5-6.36 4.6 4.6 0 0 0-8.9-1.2A3.8 3.8 0 0 0 6.2 15z"/></svg></span>
        <span class="pl-inst i2"><i></i></span>
        <span class="pl-inst i3"><svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 3a7 7 0 1 0 7 7h-7V3z"/></svg></span>
        <span class="pl-inst i4"><svg viewBox="0 0 20 20" width="14" height="14" fill="currentColor"><path d="M11 2 4 11h5l-1 7 8-10h-5l0-6z"/></svg></span>
        <span class="pl-inst-label" id="pl-inst-count">6 installed</span>
        <svg class="pl-chev" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4.2 2.4 7.8 6l-3.6 3.6"/></svg>
      </div>
      <label class="pl-search">
        <svg viewBox="0 0 16 16" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="7" cy="7" r="4.4"/><path d="M10.4 10.4 14 14" stroke-linecap="round"/></svg>
        <input type="text" placeholder="Search plugins" aria-label="Search plugins" />
      </label>
      <div class="pl-chips">
        ${["All","Featured","Team plugins","Agent Orchestration","Canvas","Customer Support","Data Analytics","Design",
           "Finance And Legal","Inbox And Collaboration","Infrastructure","MCP","Payments","Productivity","Research",
           "Sales","Scheduling"].map((c,i)=>`<button class="pl-chip${i===0?" on":""}">${c}</button>`).join("")}
      </div>
      <div class="pl-feat-head"><span>Featured</span><button class="pl-viewall">View all</button></div>
      <div class="pl-grid pl-feat-grid" id="pl-feat"></div>
      <div class="pl-team-head">Team plugins</div>
      <div class="pl-grid pl-team-grid" id="pl-team"></div>
    </div>`;
  document.body.appendChild(screen);
  const featured = [
    { name:"Gmail", desc:"Search, read, draft, and manage email.", tags:"featured inbox collaboration productivity email", icon:'<svg viewBox="0 0 48 36" width="46" height="35"><path d="M3 8 24 24 45 8v22a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4z" fill="#fff"/><path d="M3 8 24 24 45 8" fill="none" stroke="#ea4335" stroke-width="6" stroke-linejoin="round"/><path d="M3 8v22M45 8v22" stroke="#4285f4" stroke-width="6"/><path d="M3 8l21 16L45 8" fill="none" stroke="#ea4335" stroke-width="3"/></svg>', cls:"gmail" },
    { name:"Google Calendar", desc:"Search events and schedule meetings.", tags:"featured productivity scheduling calendar", icon:'<span class="pl-cal">31</span>' },
    { name:"Google Drive", desc:"Search, read, create, and share files.", tags:"featured productivity infrastructure files", icon:'<svg viewBox="0 0 44 42" width="43" height="41"><path d="M14 2h16l13 23H27z" fill="#fbbc04"/><path d="M14 2 0 25l8 14 13-23z" fill="#34a853"/><path d="M8 39h28l8-14H13z" fill="#4285f4"/></svg>' },
    { name:"Granola", desc:"Your meetings in your workflow. Granola keeps every call and notes linked.", tags:"featured inbox collaboration productivity meetings", icon:'<span class="pl-granola"><svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="#2e581f" stroke-width="2"><path d="M12 3a9 9 0 1 0 9 9h-9V3z"/><path d="M12 8a4 4 0 1 0 4 4h-4V8z"/></svg></span>' },
  ];
  const team = [
    { name:"claude-opus-4-5-migration", desc:"Migrate your code and prompts from Sonnet and earlier Opus models.", tags:"team agent orchestration developer", tile:"C", team:true },
    { name:"frontend-design", desc:"Create distinctive, production-grade frontend interfaces.", tags:"team design canvas developer", tile:"F", team:true },
  ];
  const featEl = screen.querySelector("#pl-feat");
  const teamEl = screen.querySelector("#pl-team");
  const makeItem = (it) => {
    const row = el("div", "pl-item");
    row.dataset.tags = it.tags;
    row.dataset.name = (it.name + " " + it.desc).toLowerCase();
    const ico = el("span", "pl-ico" + (it.team ? " tile" : ""));
    ico.innerHTML = it.team ? `<span class="pl-team-tile">${it.tile}</span>` : it.icon;
    const txt = el("div", "pl-txt");
    const title = el("div", "pl-item-title");
    title.innerHTML = `<b>${it.name}</b>${it.team ? '<span class="pl-team-badge"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="6" cy="5.5" r="2.2"/><path d="M2 12.5c.5-2 2-3 4-3s3.5 1 4 3"/><circle cx="11" cy="6" r="1.7"/><path d="M10.3 9.7c1.7.2 3 1.1 3.5 2.8"/></svg>Team</span>' : ""}`;
    txt.append(title, el("p", "", it.desc));
    const btn = el("button", "pl-add", "Add");
    btn.onclick = () => {
      const added = btn.classList.toggle("added");
      btn.textContent = added ? "Added" : "Add";
    };
    row.append(ico, txt, btn);
    return row;
  };
  featured.forEach((it) => featEl.appendChild(makeItem(it)));
  team.forEach((it) => teamEl.appendChild(makeItem(it)));
  const search = screen.querySelector(".pl-search input");
  const chips = [...screen.querySelectorAll(".pl-chip")];
  let activeCat = "All";
  const apply = () => {
    const q = search.value.trim().toLowerCase();
    const catKey = activeCat.toLowerCase();
    screen.querySelectorAll(".pl-item").forEach((row) => {
      const matchQ = !q || row.dataset.name.includes(q);
      const matchC = activeCat === "All" || catKey === "featured" ? true : row.dataset.tags.includes(catKey);
      row.style.display = matchQ && matchC ? "" : "none";
    });
  };
  search.oninput = apply;
  chips.forEach((b) => {
    b.onclick = () => {
      chips.forEach((x) => x.classList.toggle("on", x === b));
      activeCat = b.textContent;
      apply();
    };
  });
  screen.addEventListener("click", (e) => { if (e.target === screen) closePlugins(); });
  screen.querySelector(".pl-close").onclick = closePlugins;
  window.__closePlugins = closePlugins;
}
// ── groups (GC- surface: dark modal matching REF-12 design system) ────
function gcIcon(kind) {
  const d = kind === "new"
    ? '<path d="M12 5v14M5 12h14"/>'
    : kind === "group"
    ? '<path d="M4.6 7.2h14.8v9.2a1.8 1.8 0 0 1-1.8 1.8H6.4a1.8 1.8 0 0 1-1.8-1.8z"/><path d="M8.2 7.2V5.6A1.6 1.6 0 0 1 9.8 4h4.4a1.6 1.6 0 0 1 1.6 1.6v1.6M8.6 11.2h6.8M8.6 14.2h4.4"/>'
    : '<circle cx="12" cy="8" r="3.2"/><path d="M5.4 19.4c.6-3.1 3.2-5.1 6.6-5.1s6 2 6.6 5.1"/>';
  return `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
}

async function openGroups(opts = {}) {
  let groups = [];
  if (S._gcDemo) groups = S._gcDemo;
  else {
    try { const r = await api("/api/groups"); groups = r.groups || []; S.groups = groups; }
    catch { groups = []; }
  }
  const scrim = el("div", "scrim set-scrim");
  const modal = el("div", "set-modal gc-modal");
  const nav = el("div", "set-nav gc-nav");
  const main = el("div", "set-main gc-main");
  const close = el("button", "set-close");
  close.innerHTML = `<svg viewBox="0 0 14 14" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 3l8 8M11 3l-8 8"/></svg>`;
  close.setAttribute("aria-label", "Close group chats");
  close.onclick = closeModal;
  main.appendChild(close);

  let selected = opts.addBot ? "__new" : (opts.select || groups[0]?.id || "__new");
  let picked = new Set(opts.addBot ? [opts.addBot] : []);

  const addNav = (id, label, icon) => {
    const btn = el("button");
    btn.dataset.id = id;
    btn.innerHTML = `<span class="set-ico">${icon}</span><span class="gc-nav-label">${escapeHtml(label)}</span>`;
    btn.onclick = () => { selected = id; renderView(); };
    nav.appendChild(btn);
  };
  addNav("__new", "New group", gcIcon("new"));
  for (const g of groups) addNav(g.id, g.name, gcIcon("group"));

  const groupName = (g) => {
    const bs = (g.bots || []).map((id) => S.bots.find((b) => b.id === id)).filter(Boolean);
    if (bs.length) return bs.map((b) => b.name).join(", ");
    return (g.bots || []).join(", ") || "No bots";
  };

  const renderView = () => {
    [...nav.children].forEach((b) => b.classList.toggle("active", b.dataset.id === selected));
    main.querySelectorAll(":scope > :not(.set-close)").forEach((n) => n.remove());
    const body = el("div", "set-body gc-body");
    main.appendChild(body);
    const g = selected !== "__new" ? groups.find((x) => x.id === selected) : null;

    if (!g) {
      body.innerHTML = `<div class="set-title">New group</div>
        <div class="set-card set-device">
          <span class="set-dev-ico">${gcIcon("group")}</span>
          <div class="set-dev-txt"><b>New group</b><span>• One shared thread · every bot keeps its own memory</span></div>
        </div>
        <div class="set-sec">Name and bots</div>
        <div class="set-card gc-form">
          <div class="gc-frow">
            <div><b>Name</b><p>Shown in the chat header and group list</p></div>
            <input class="gc-input" id="gc-name" type="text" placeholder="Group name" autocomplete="off" />
          </div>
          <div class="gc-frow gc-botsrow">
            <div><b>Bots</b><p>Pick at least two bots to coordinate in this group</p></div>
            <div class="gc-chips" id="gc-chips"></div>
          </div>
        </div>
        <div class="set-sec">Bot-only turn cap</div>
        <div class="set-card gc-capcard">
          <div class="set-urow">
            <div><b>Bot-only turn cap</b><p>Stops bot-to-bot replies after this many turns so a loop can't burn quota.</p></div>
            <input class="gc-input gc-num" id="gc-cap" type="number" min="1" value="10" aria-label="Bot-only turn cap" />
          </div>
        </div>
        <div class="set-sec">Create</div>
        <div class="set-card gc-createcard">
          <div class="set-urow">
            <div><b>Create group</b><p>A group message goes to every bot; they coordinate and can @ each other. Isolation is unchanged — memory only moves by asking.</p></div>
            <button class="set-btn gc-on" id="gc-create">Create</button>
          </div>
        </div>`;
      const chips = body.querySelector("#gc-chips");
      for (const b of S.bots) {
        const c = el("button", "set-pill" + (picked.has(b.id) ? " on" : ""), escapeHtml(b.name));
        c.type = "button";
        c.onclick = () => { picked.has(b.id) ? picked.delete(b.id) : picked.add(b.id); c.classList.toggle("on"); };
        chips.appendChild(c);
      }
      body.querySelector("#gc-create").onclick = async () => {
        const nameEl = body.querySelector("#gc-name");
        const capEl = body.querySelector("#gc-cap");
        if (!nameEl.value.trim() || picked.size < 1) return toast("Name and at least two bots", "err");
        if (S._gcDemo) return toast("Demo group — not saved");
        try {
          await api("/api/groups", { body: { name: nameEl.value.trim(), bots: [...picked], botTurnCap: Number(capEl.value) || 10 } });
          toast("Group created");
          closeModal();
          openGroups();
        } catch (e) { toast(e.message || "Could not create group", "err"); }
      };
      return;
    }

    const members = (g.bots || []).map((id) => S.bots.find((b) => b.id === id)).filter(Boolean);
    const memberRows = members.length
      ? members.slice(0, 2).map((b) => `<div class="set-trow">
          <div><b>${escapeHtml(b.name)}</b><p>Own memory · own MCP · own session</p></div>
          <span class="gc-av">${avatarSvg(b, { size: 24, interactive: false })}</span>
        </div>`).join("")
      : `<div class="set-trow"><div><b>No bots yet</b><p>Edit this group to add bots.</p></div></div>`;
    const more = members.length > 2 ? `<span class="gc-more">+${members.length - 2} more</span>` : "";
    body.innerHTML = `<div class="set-title">${escapeHtml(g.name)}</div>
      <div class="set-card set-device">
        <span class="set-dev-ico">${gcIcon("group")}</span>
        <div class="set-dev-txt"><b>${escapeHtml(g.name)}</b><span>• ${members.length || g.bots.length} bots · shared thread${more ? " · " + more : ""}</span></div>
      </div>
      <div class="set-sec">Members</div>
      <div class="set-card set-messages gc-members">${memberRows}</div>
      <div class="set-sec">Bot-only turn cap</div>
      <div class="set-card set-unavail"><span>Up to ${Number(g.botTurnCap) || 10} bot replies per human message</span></div>
      <div class="set-sec">Group</div>
      <div class="set-card set-updates gc-actions">
        <div class="set-urow">
          <div><b>Open group chat</b>
            <p>Send one message to every bot in this group. They coordinate, can @ each other, and stop at the turn cap.</p>
            <div class="set-schedule">${escapeHtml(groupName(g))}</div>
          </div>
          <button class="set-btn gc-on" id="gc-open">Open</button>
        </div>
        <div class="set-urow set-resetrow">
          <div><b>Delete this group</b>
            <p>Removes the group and its shared thread. Every bot keeps its own memory and settings.</p>
          </div>
          <button class="set-btn set-danger" id="gc-delete">Delete</button>
        </div>
      </div><div class="set-tail"></div>`;
    body.querySelector("#gc-open").onclick = () => {
      if (S._gcDemo) return toast("Demo group — not active");
      S.activeGroup = g.id;
      closeModal();
      toast(`Group "${g.name}" active — send a message to all ${g.bots.length} bots`);
      $("#input").focus();
    };
    body.querySelector("#gc-delete").onclick = async () => {
      if (S._gcDemo) return toast("Demo group — not saved");
      try {
        await api(`/api/groups/${g.id}`, { method: "DELETE" });
        toast("Group deleted");
        closeModal();
        openGroups();
      } catch (e) { toast(e.message || "Could not delete group", "err"); }
    };
  };

  modal.append(nav, main);
  scrim.appendChild(modal);
  scrim.onclick = (e) => e.target === scrim && closeModal();
  document.getElementById("modal-root").appendChild(scrim);
  renderView();
}

window.__demoGc = () => {
  const ids = S.bots.slice(0, 4).map((b) => b.id);
  const pair = [ids[0], ids[1]].filter(Boolean);
  S._gcDemo = [
    { id: "demo-g1", name: "Launch squad", bots: [ids[0], ids[2] || ids[1]].filter(Boolean), botTurnCap: 6 },
    { id: "demo-g2", name: "Ops desk", bots: [ids[1], ids[3] || ids[2] || ids[0]].filter(Boolean), botTurnCap: 8 },
    { id: "demo-g3", name: "Research crew", bots: pair, botTurnCap: 10 },
    { id: "demo-g4", name: "Design review", bots: pair, botTurnCap: 10 },
    { id: "demo-g5", name: "Growth huddle", bots: pair, botTurnCap: 10 },
    { id: "demo-g6", name: "Support triage", bots: pair, botTurnCap: 10 },
    { id: "demo-g7", name: "Data room", bots: pair, botTurnCap: 10 },
  ];
  return openGroups({ select: "demo-g3" });
};
window.__resetGc = () => { S._gcDemo = null; closeModal(); };
