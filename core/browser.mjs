// Dedicated browser profile per web bot: the fallback when a site refuses the
// embedded webview (muse.ai does today — see docs/spike-webkit-muse.md).
// Same login, separate Chromium profile, nothing scraped or injected.
// live view: CDP screencast + CDP input events only; no DOM reads and no Runtime.evaluate.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DATA, ensure, readJson, writeJson } from "./util.mjs";

const STATE = path.join(DATA, "browser-profiles.json");

// Sites we have measured as non-embeddable, with the reason, so the UI is honest.
const KNOWN = {
  "muse.ai": {
    embeddable: false,
    reason: "muse.ai is an authenticated Meta app requiring its Accounts Center flow; WebKitGTK gets bounced by its redirect cycle.",
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Bump when launch flags change so an older dedicated window is replaced.
const VIEW_FLAGS_VERSION = 2;

export function knownSite(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    for (const [k, v] of Object.entries(KNOWN)) if (host === k || host.endsWith(`.${k}`)) return v;
  } catch {}
  return { embeddable: true };
}

// Resolve a real executable: prefer the system Chromium, and verify command -v's
// exit status and output instead of trusting the first candidate blindly.
export function chromiumBin() {
  const candidates = ["/usr/bin/chromium", "/usr/bin/google-chrome-stable", "chromium", "google-chrome", "chrome", "chromium-browser"];
  const seen = new Set();
  for (const c of candidates) {
    if (seen.has(c)) continue;
    seen.add(c);
    if (c.includes("/")) {
      try {
        fs.accessSync(c, fs.constants.X_OK);
        return c;
      } catch {}
      continue;
    }
    const r = spawnSync("sh", ["-c", 'command -v "$1"', "sh", c], { encoding: "utf8", timeout: 3000 });
    if (r.status !== 0) continue;
    const p = String(r.stdout || "").trim().split(/\r?\n/)[0];
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function terminatePid(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try { process.kill(pid, "SIGTERM"); } catch {}
  }
  for (let i = 0; i < 15 && pidAlive(pid); i++) await sleep(80);
  if (pidAlive(pid)) {
    try { process.kill(-pid, "SIGKILL"); } catch {}
    try { process.kill(pid, "SIGKILL"); } catch {}
    await sleep(150);
  }
}

export function profileDirFor(botId) {
  const dir = path.join(DATA, "browser-profiles", botId);
  ensure(dir);
  return dir;
}

// Per-bot Obscura profile (storage-dir): isolated cookies/storage per bot, parallel.
export function obscuraProfileDirFor(botId) {
  const dir = path.join(DATA, "bots", botId, "obscura");
  ensure(dir);
  return dir;
}

export function obscuraProfileState(botId) {
  const dir = obscuraProfileDirFor(botId);
  let entries = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {}
  return { dir, exists: true, entries: entries.length };
}

function focusWindow(pid) {
  try {
    const list = spawnSync("hyprctl", ["clients", "-j"], { encoding: "utf8", timeout: 2500 });
    if (list.status === 0) {
      const arr = JSON.parse(list.stdout || "[]");
      // Chromium app windows get a site-derived Hyprland class, so match by the
      // spawned main-process pid first, then by our marker class.
      const hit =
        arr.find((c) => pid && c.pid === pid) ||
        arr.find((c) => String(c.class || "").includes("botws-web-bot")) ||
        arr.find((c) => /muse/i.test(String(c.title || "")) && /chrom/i.test(String(c.class || "")));
      if (hit?.address) {
        spawnSync("hyprctl", ["dispatch", "focuswindow", `address:${hit.address}`], { timeout: 2500 });
        return true;
      }
    }
  } catch {}
  try {
    const r = spawnSync("hyprctl", ["dispatch", "focuswindow", "class:botws-web-bot"], { timeout: 2500 });
    return r.status === 0;
  } catch {
    return false;
  }
}

async function cdpReachable(port) {
  if (!port) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(700) });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitForDevToolsPort(dir, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const lines = fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8").trim().split(/\r?\n/);
      const port = Number(lines[0]);
      if (port > 0 && (await cdpReachable(port))) return port;
    } catch {}
    await sleep(120);
  }
  return null;
}

export async function openDedicated(bot, url, { devtoolsPort } = {}) {
  const bin = chromiumBin();
  if (!bin) {
    return { ok: false, error: "no Chromium binary found (looked for /usr/bin/chromium, chromium, google-chrome)" };
  }
  const dir = profileDirFor(bot.id);
  const p = path.join(STATE);
  const st = readJson(p, {}) || {};
  const existing = st[bot.id];
  if (
    existing?.pid && pidAlive(existing.pid) && existing.flags === VIEW_FLAGS_VERSION &&
    existing.port && (await cdpReachable(existing.port))
  ) {
    const focused = focusWindow(existing.pid);
    return {
      ok: true, alreadyRunning: true, focused, dir: existing.dir || dir,
      pid: existing.pid, port: existing.port, bin, url,
    };
  }
  // Old window without a CDP port (or a dead CDP endpoint): replace it with a
  // remote-debugging-enabled one on the same profile so the login is preserved.
  if (existing?.pid && pidAlive(existing.pid)) {
    await terminatePid(existing.pid);
  }
  try { fs.rmSync(path.join(dir, "DevToolsActivePort"), { force: true }); } catch {}

  const explicitPort = Number.isInteger(devtoolsPort) && devtoolsPort > 0 ? devtoolsPort : 0;
  const args = [
    `--remote-debugging-port=${explicitPort}`,
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--class=botws-web-bot",
    // The dedicated window is usually behind the app window: keep painting and
    // running timers so the CDP screencast stays live instead of freezing until
    // someone focuses the external window.
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
    `--app=${url}`,
  ];

  let spawnErr = null;
  const child = spawn(bin, args, { detached: true, stdio: "ignore" });
  child.on("error", (e) => {
    spawnErr = e;
  });
  child.unref();

  let port = null;
  const start = Date.now();
  while (Date.now() - start < 8500 && !spawnErr && child.exitCode === null) {
    if (explicitPort > 0) {
      if (await cdpReachable(explicitPort)) { port = explicitPort; break; }
    } else {
      try {
        const lines = fs.readFileSync(path.join(dir, "DevToolsActivePort"), "utf8").trim().split(/\r?\n/);
        const candidate = Number(lines[0]);
        if (candidate > 0 && (await cdpReachable(candidate))) { port = candidate; break; }
      } catch {}
    }
    await sleep(150);
  }
  if (spawnErr || child.exitCode !== null || !port) {
    try { await terminatePid(child.pid); } catch {}
    return {
      ok: false,
      error: spawnErr?.message || `Chromium did not expose a DevTools port (exit ${child.exitCode})`,
      dir,
      pid: child.pid || null,
      bin,
    };
  }

  st[bot.id] = { url, dir, port, at: new Date().toISOString(), pid: child.pid, bin, flags: VIEW_FLAGS_VERSION };
  ensure(DATA);
  writeJson(p, st);
  return {
    ok: true, alreadyRunning: false, running: true, dir,
    pid: child.pid, pidAlive: pidAlive(child.pid), port, bin, url,
  };
}

export function profileState(botId) {
  const st = readJson(STATE, {}) || {};
  const s = st[botId];
  return s ? { ...s, running: pidAlive(s.pid) } : null;
}

// ── live browser view over CDP (screencast out, input in; no DOM reads) ──
const MODIFIER_KEYS = new Set(["key", "code", "text", "unmodifiedText", "windowsVirtualKeyCode", "nativeVirtualKeyCode", "modifiers", "autoRepeat", "isKeypad", "location", "commands"]);

export async function attachBrowserView(bot, client, { width = 420, height = 640 } = {}) {
  const url = bot.web?.url || bot.driver?.url || "https://muse.ai";
  const r = await openDedicated(bot, url);
  if (!r.ok) {
    client.send({ kind: "browser-view", state: "error", error: r.error || "Could not start Chromium" });
    client.close();
    return;
  }

  let target = null;
  for (let i = 0; i < 40 && !target; i++) {
    try {
      const arr = await (await fetch(`http://127.0.0.1:${r.port}/json/list`, { signal: AbortSignal.timeout(900) })).json();
      const pages = arr.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
      let wantHost = "";
      try { wantHost = new URL(url).hostname.replace(/^www\./, ""); } catch {}
      target = pages.find((t) => {
        try { return new URL(t.url).hostname.replace(/^www\./, "") === wantHost; } catch { return false; }
      }) || pages.find((t) => /^https?:/.test(t.url || "")) || pages[0] || null;
    } catch {}
    if (!target) await sleep(150);
  }
  if (!target) {
    client.send({ kind: "browser-view", state: "error", error: "No page target in the Muse window" });
    client.close();
    return;
  }

  let cdp;
  try {
    cdp = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP connect timeout")), 5000);
      cdp.onopen = () => { clearTimeout(timer); resolve(); };
      cdp.onerror = (e) => { clearTimeout(timer); reject(new Error("CDP connect failed")); };
    });
  } catch (e) {
    client.send({ kind: "browser-view", state: "error", error: String(e?.message || e) });
    client.close();
    return;
  }

  let cid = 0;
  const pending = new Map();
  const cdpSend = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++cid;
      const timer = setTimeout(() => { pending.delete(id); resolve({ error: { message: "CDP timeout" } }); }, 8000);
      pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      try {
        cdp.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ error: { message: String(e?.message || e) } });
      }
    });

  const viewW = Math.max(200, Math.min(1400, Math.round(Number(width) || 420)));
  const viewH = Math.max(200, Math.min(1600, Math.round(Number(height) || 640)));
  let lastFrameSent = 0;
  let framesSeen = 0;
  let latestFrame = null;
  let frameTimer = null;
  let pendingAckSid = null;
  const ackFrame = () => {
    if (pendingAckSid === null) return;
    const sid = pendingAckSid;
    pendingAckSid = null;
    cdpSend("Page.screencastFrameAck", { sessionId: sid });
  };
  const flushFrame = () => {
    frameTimer = null;
    if (!alive || !client.alive) return;
    if (!latestFrame) { ackFrame(); return; }
    const now = Date.now();
    // Backpressure upstream too: if the UI socket is backlogged, keep the
    // frame and withhold the CDP ack so Chromium pauses encoding instead of
    // burning CPU on JPEG frames the UI cannot consume yet.
    if (client.buffered && client.buffered >= 600000) {
      frameTimer = setTimeout(flushFrame, 80);
      return;
    }
    const wait = 100 - (now - lastFrameSent);
    if (wait > 0) {
      frameTimer = setTimeout(flushFrame, wait);
      return;
    }
    const f = latestFrame;
    latestFrame = null;
    lastFrameSent = now;
    client.send({ kind: "browser-frame", data: f.data, w: f.w, h: f.h, ts: f.ts });
    ackFrame();
  };
  cdp.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const fn = pending.get(m.id);
      pending.delete(m.id);
      fn(m);
      return;
    }
    if (m.method === "Page.screencastFrame") {
      const p = m.params || {};
      framesSeen++;
      // Coalesce to the newest frame at ~10 fps; never drop the final frame of
      // a burst (a skipped keystroke frame would hide typed text until the
      // next repaint). The CDP ack is withheld until the frame is forwarded,
      // which also caps Chromium's capture/encode rate at ~10 fps instead of
      // saturating CPU with frames the UI throws away.
      const fw = p.metadata?.deviceWidth || 0;
      const fh = p.metadata?.deviceHeight || 0;
      // Ignore any stale frame captured at a different viewport size; the app
      // maps input against viewW/viewH and expects one stable frame size.
      if (!fw || !fh || (fw === viewW && fh === viewH)) {
        latestFrame = {
          data: p.data,
          w: viewW,
          h: viewH,
          ts: p.metadata?.timestamp || Date.now(),
        };
        pendingAckSid = p.sessionId ?? 0;
        if (!frameTimer) flushFrame();
      } else if (p.sessionId != null) {
        cdpSend("Page.screencastFrameAck", { sessionId: p.sessionId });
      }
    }
  };

  let alive = true;
  let closingTimer = null;
  const cleanup = () => {
    if (!alive) return;
    alive = false;
    clearInterval(watch);
    clearTimeout(closingTimer);
    clearTimeout(frameTimer);
    frameTimer = null;
    latestFrame = null;
    pendingAckSid = null;
    // Stop the screencast explicitly. Leaving a session attached can make
    // Chromium deliver stale frames (or none) to the next viewer.
    try {
      const id = ++cid;
      cdp.send(JSON.stringify({ id, method: "Page.stopScreencast", params: {} }));
    } catch {}
    closingTimer = setTimeout(() => { try { cdp.close(); } catch {} }, 120);
  };
  const watch = setInterval(() => {
    if (!client.alive) cleanup();
  }, 400);
  cdp.onclose = () => {
    if (!alive) return;
    alive = false;
    clearInterval(watch);
    clearTimeout(closingTimer);
    clearTimeout(frameTimer);
    latestFrame = null;
    pendingAckSid = null;
    try { client.send({ kind: "browser-view", state: "closed" }); } catch {}
    try { client.close(); } catch {}
  };
  client.onclose = cleanup;

  await cdpSend("Page.enable");
  await cdpSend("Page.bringToFront");
  await cdpSend("Emulation.setFocusEmulationEnabled", { enabled: true });
  let atSite = false;
  try {
    const t = new URL(target.url);
    const w = new URL(url);
    atSite = t.hostname.replace(/^www\./, "") === w.hostname.replace(/^www\./, "");
  } catch {}
  if (!atSite) await cdpSend("Page.navigate", { url });
  // Apply the viewport size BEFORE starting the cast so every screencast frame
  // has the final 447x696 dimensions (mixing old-size frames made input
  // mapping and the harness's pixel snapshot inconsistent).
  await cdpSend("Emulation.setDeviceMetricsOverride", {
    width: viewW, height: viewH, deviceScaleFactor: 1, mobile: false,
  });
  // Clear any stale screencast from a previous viewer before starting ours.
  await cdpSend("Page.stopScreencast", {});
  await sleep(60);
  const startCast = () => cdpSend("Page.startScreencast", { format: "jpeg", quality: 60, everyNthFrame: 1 });
  let startRes = await startCast();
  if (startRes?.error) {
    await sleep(150);
    await cdpSend("Page.stopScreencast", {});
    await sleep(60);
    startRes = await startCast();
  }
  // Kick the compositor after the cast starts so an idle page still emits a
  // first frame (no viewport resize here, so frame dimensions stay stable).
  await cdpSend("Page.bringToFront");
  await cdpSend("Emulation.setFocusEmulationEnabled", { enabled: true });
  // Watchdog: if an idle page still produced no frame, force a one-pixel
  // viewport repaint and restart the cast.
  setTimeout(async () => {
    if (!alive || !client.alive || framesSeen > 0) return;
    await cdpSend("Page.stopScreencast", {});
    await sleep(60);
    await cdpSend("Emulation.setDeviceMetricsOverride", { width: viewW, height: viewH + 1, deviceScaleFactor: 1, mobile: false });
    await sleep(80);
    await cdpSend("Emulation.setDeviceMetricsOverride", { width: viewW, height: viewH, deviceScaleFactor: 1, mobile: false });
    await cdpSend("Page.bringToFront");
    const rr = await startCast();
    if (rr?.error && client.alive) {
      client.send({ kind: "browser-view", state: "error", error: rr.error.message || "Could not start live view" });
    }
  }, 1200);
  if (client.alive) {
    if (startRes?.error) {
      client.send({ kind: "browser-view", state: "error", error: startRes.error.message || "Could not start live view" });
    } else {
      client.send({
        kind: "browser-view", state: "live", port: r.port, width: viewW, height: viewH, url,
      });
    }
  }

  client.onmessage = async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || !alive) return;
    if (msg.kind === "mouse") {
      const type = ["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"].includes(msg.type) ? msg.type : null;
      if (!type) return;
      const params = {
        type,
        x: Number(msg.x) || 0,
        y: Number(msg.y) || 0,
        button: ["none", "left", "middle", "right", "back", "forward"].includes(msg.button) ? msg.button : "none",
        buttons: Number(msg.buttons) || 0,
        modifiers: Number(msg.modifiers) || 0,
      };
      if (type === "mousePressed" || type === "mouseReleased") params.clickCount = Number(msg.clickCount) || 1;
      if (type === "mouseWheel") {
        params.deltaX = Number(msg.deltaX) || 0;
        params.deltaY = Number(msg.deltaY) || 0;
      }
      await cdpSend("Input.dispatchMouseEvent", params);
      return;
    }
    if (msg.kind === "key") {
      const type = msg.type === "keyUp" ? "keyUp" : "keyDown";
      const params = { type };
      for (const [k, v] of Object.entries(msg)) {
        if (k === "kind" || k === "type" || v === undefined || v === null) continue;
        if (MODIFIER_KEYS.has(k)) params[k] = v;
      }
      if (!params.key) params.key = "";
      if (!params.code) params.code = "";
      await cdpSend("Input.dispatchKeyEvent", params);
      return;
    }
    if (msg.kind === "insertText") {
      const text = String(msg.text ?? "");
      if (text) await cdpSend("Input.insertText", { text });
      return;
    }
    if (msg.kind === "resize") {
      const w = Math.max(200, Math.min(1400, Math.round(Number(msg.width) || viewW)));
      const h = Math.max(200, Math.min(1600, Math.round(Number(msg.height) || viewH)));
      await cdpSend("Emulation.setDeviceMetricsOverride", {
        width: w, height: h, deviceScaleFactor: 1, mobile: false,
      });
      return;
    }
  };
}
