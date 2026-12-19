// Computer-use state: the shared desktop lock, Chrome lock, and per-lane health tests.
// One real computer (Jett's laptop), three lanes, one shared UI.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure, readJson } from "./util.mjs";

export const LANES = {
  hypruse: { label: "Computer", tool: "hypruse", color: "#7aa2f7" },
  obscura: { label: "Obscura", tool: "obscura", color: "#9ece6a" },
  chrome: { label: "Chrome", tool: "chrome-devtools-mcp", color: "#e0af68" },
};

const ROOT = path.resolve(new URL("..", import.meta.url).pathname);
const CHROME_MCP_BIN = path.join(ROOT, "node_modules/.bin/chrome-devtools-mcp");
const LOCKS_FILE = path.join(DATA, "locks.json");
export const DESKTOP_LOCK_FILE = path.join(DATA, "computer.lock");
const DESKTOP_HEALTH_FILE = path.join(DATA, "computer-health.json");
const STALE_MS = 180000;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function writeDesktopLock(obj) {
  ensure(DATA);
  const tmp = `${DESKTOP_LOCK_FILE}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, DESKTOP_LOCK_FILE);
  try {
    fs.writeFileSync(DESKTOP_HEALTH_FILE, JSON.stringify({ lock: obj, at: Date.now() }, null, 2));
  } catch {}
}

// Read the shared desktop lock (null when nobody holds it or it is stale).
export function desktopLock() {
  const cur = readJson(DESKTOP_LOCK_FILE, null);
  if (!cur) return null;
  if (cur.botId && Date.now() - (cur.at || 0) > STALE_MS) {
    return { ...cur, botId: null, stale: true };
  }
  // A released lock with no queued waiters is idle; health mirror is ignored too.
  if (!cur.botId && !(cur.queue || []).some((q) => q?.botId)) return null;
  return cur;
}

// Acquire the single shared desktop lock. FIFO queue: waiters are recorded in
// lock.queue (visible via /api/computer and the Computer pane) and only the queue
// head may take the lock when it frees up. Bounded by timeoutMs; stale locks >3 min
// are reaped so a crashed bot cannot wedge the desktop.
export function acquireDesktopLock(botId, reason = "desktop", timeoutMs = 120000, onWait = null) {
  const start = Date.now();
  let announced = false;
  while (Date.now() - start < timeoutMs) {
    let cur = readJson(DESKTOP_LOCK_FILE, null);
    if (cur && cur.botId && Date.now() - (cur.at || 0) > STALE_MS) cur = null;
    const q = (cur?.queue || []).filter((x) => x.botId);
    if (!cur || !cur.botId) {
      const head = q[0];
      if (!head || head.botId === botId) {
        const waiters = q.filter((x) => x.botId !== botId);
        writeDesktopLock({ botId, at: Date.now(), reason, queue: waiters });
        return { ok: true, waitedMs: Date.now() - start };
      }
    } else if (cur.botId === botId) {
      const queue = q.filter((x) => x.botId !== botId);
      writeDesktopLock({ botId, at: Date.now(), reason, queue });
      return { ok: true, waitedMs: Date.now() - start };
    }
    // Record/refresh this waiter in place (never rotate the FIFO order) so status is
    // honest while blocked.
    const cur2 = readJson(DESKTOP_LOCK_FILE, null) || {};
    const queue = (cur2.queue || []).filter((x) => x.botId);
    const existing = queue.find((x) => x.botId === botId);
    if (!existing) queue.push({ botId, reason, at: Date.now() });
    else existing.reason = reason;
    writeDesktopLock({ ...cur2, queue });
    if (!announced) {
      announced = true;
      try { onWait?.(queue); } catch {}
    }
    sleepSync(150);
  }
  // Timed out: drop ourselves from the queue before returning.
  try {
    const cur = readJson(DESKTOP_LOCK_FILE, null) || {};
    writeDesktopLock({ ...cur, queue: (cur.queue || []).filter((q) => q.botId !== botId) });
  } catch {}
  return { ok: false, waitedMs: Date.now() - start, error: "desktop lock timeout" };
}

export function releaseDesktopLock(botId) {
  const cur = readJson(DESKTOP_LOCK_FILE, null);
  const queue = (cur?.queue || []).filter((q) => q.botId && q.botId !== botId);
  if (cur && (!cur.botId || cur.botId === botId)) {
    writeDesktopLock({ botId: null, at: Date.now(), reason: "released", queue });
    return true;
  }
  if (cur) writeDesktopLock({ ...cur, queue });
  return false;
}

export function setComputerLocks({ chromeParallel = false } = {}) {
  const cur = readJson(LOCKS_FILE, {}) || {};
  const next = { ...cur, chromeParallel: !!chromeParallel };
  ensure(DATA);
  fs.writeFileSync(LOCKS_FILE, JSON.stringify(next, null, 2));
  return next;
}

export async function computerStatus() {
  const locks = readJson(LOCKS_FILE, {}) || {};
  const health = readJson(path.join(DATA, "computer-health.json"), {}) || {};
  const dl = desktopLock() || (health.lock?.botId ? health.lock : null);
  const lanes = {};
  await Promise.all(
    Object.entries(LANES).map(async ([id, l]) => {
      lanes[id] = { ...l, ok: await hasTool(id), version: await toolVersion(id) };
    })
  );
  return {
    lanes,
    preview: fs.existsSync(path.join(DATA, "lane-tests", "obscura-test.png")),
    locks: { ...locks, desktop: dl, queue: dl?.queue || [] },
    rules: {
      desktop: "hypruse input is serialized: one bot drives the desktop at a time; others queue on a visible lock.",
      chrome: locks.chromeParallel ? "Chrome lane parallel (not recommended: it is your real browser)." : "Chrome lane: one bot at a time (it is your real Chromium).",
      obscura: "Obscura: per-bot isolated profile, bots browse in parallel.",
    },
  };
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 15000 }, (err, stdout, stderr) => resolve({ ok: !err, out: (stdout || stderr || "").trim() }));
  });
}

export async function hasTool(id) {
  if (id === "hypruse") return true; // runs via uvx
  if (id === "chrome") return fs.existsSync(CHROME_MCP_BIN) && (await run("sh", ["-c", "command -v chromium || command -v google-chrome || command -v chrome"])).ok;
  const r = await run("sh", ["-c", `command -v ${id}`]);
  return r.ok;
}
export async function toolVersion(id) {
  try {
    if (id === "hypruse") return (await run("uvx", ["hypruse", "--version"])).out.split("\n")[0];
    if (id === "obscura") return (await run("obscura", ["--version"])).out;
    if (id === "chrome") {
      const mcp = await run(CHROME_MCP_BIN, ["--version"]);
      const browser = await run("sh", ["-c", "chromium --version || google-chrome --version"]);
      return [mcp.ok ? `chrome-devtools-mcp ${mcp.out}` : null, browser.ok ? browser.out : null].filter(Boolean).join(" · ");
    }
  } catch {}
  return null;
}

// One real call per lane, so "installed" is not confused with "works".
export async function laneTests(only, opts = {}) {
  const out = {};
  const want = only ? [only] : Object.keys(LANES);
  const { testHypruse, testObscura, testChrome } = await import("./computer-tests.mjs");
  for (const lane of want) {
    if (lane === "hypruse") out.hypruse = await testHypruse(opts);
    if (lane === "obscura") out.obscura = await testObscura(opts);
    if (lane === "chrome") out.chrome = await testChrome(opts);
  }
  ensure(DATA);
  fs.writeFileSync(path.join(DATA, "lane-tests.json"), JSON.stringify({ at: new Date().toISOString(), out }, null, 2));
  return out;
}
