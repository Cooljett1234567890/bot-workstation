// Dedicated browser profile per web bot: the fallback when a site refuses the
// embedded webview (muse.ai does today — see docs/spike-webkit-muse.md).
// Same login, separate Chromium profile, nothing scraped or injected.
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

export function profileDirFor(botId) {
  const dir = path.join(DATA, "browser-profiles", botId);
  ensure(dir);
  return dir;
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

export async function openDedicated(bot, url, { devtoolsPort } = {}) {
  const bin = chromiumBin();
  if (!bin) {
    return { ok: false, error: "no Chromium binary found (looked for /usr/bin/chromium, chromium, google-chrome)" };
  }
  const dir = profileDirFor(bot.id);
  const p = path.join(STATE);
  const st = readJson(p, {}) || {};
  const existing = st[bot.id];
  if (existing?.pid && pidAlive(existing.pid)) {
    const focused = focusWindow(existing.pid);
    return { ok: true, alreadyRunning: true, focused, dir: existing.dir || dir, pid: existing.pid, bin, url };
  }

  const args = [
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--class=botws-web-bot",
    `--app=${url}`,
  ];
  if (devtoolsPort) args.unshift(`--remote-debugging-port=${devtoolsPort}`);

  let spawnErr = null;
  const child = spawn(bin, args, { detached: true, stdio: "ignore" });
  child.on("error", (e) => {
    spawnErr = e;
  });
  child.unref();
  // Confirm the child did not die immediately before reporting success.
  await new Promise((r) => setTimeout(r, 900));
  if (spawnErr || child.exitCode !== null) {
    return {
      ok: false,
      error: spawnErr?.message || `Chromium exited immediately (code ${child.exitCode})`,
      dir,
      pid: child.pid || null,
      bin,
    };
  }
  st[bot.id] = { url, dir, port: devtoolsPort || null, at: new Date().toISOString(), pid: child.pid, bin };
  ensure(DATA);
  writeJson(p, st);
  return { ok: true, alreadyRunning: false, running: true, dir, pid: child.pid, pidAlive: pidAlive(child.pid), bin, url };
}

export function profileState(botId) {
  const st = readJson(STATE, {}) || {};
  const s = st[botId];
  return s ? { ...s, running: pidAlive(s.pid) } : null;
}
